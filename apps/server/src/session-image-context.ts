import { formatContextTime } from './scheduled-tasks.js'
import { sessionEvents } from './session-event-history.js'
import { parseDshImageAttachmentRef } from './dsh-interop/unsafe.js'
import type { DshHostRuntimeOptions } from './index.js'
import type { Context } from '@deepseek-ai/cordis'
import { type Agent } from '@deepseek-ai/dsh-agent'
import AttachmentStore, {
  AttachmentError,
  AttachmentId,
  ImageVariantId,
  type ImageAttachmentRef,
  type ImageRequestTarget,
  type RequestImageAttachment,
  type SaveImageAttachment,
  type StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import { readRequestImageFile } from '@deepseek-ai/dsh-attachment-local'
import { BasicCompactionEngine, type ResolvedConfig } from '@deepseek-ai/dsh-compaction-basic'
import {
  BlockAssembler,
  contentHasImage,
  freezeMessage,
  LlmError,
  MessageId,
  ReasoningEffortId,
  type ContentBlock,
  type TextBlock,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { isAdminConsoleOutbound, isConsoleInput, type ChannelHistoryEntry } from '@nekro-nxt/channel-runtime'
import {
  AssetIdSchema,
  messagePartAssetIds,
  messagePartImageAssetIds,
  richPartContextText,
  type AssetId,
  type ChannelId,
  type ChannelMemberId,
  type ChannelRuntimeUsage,
  type MessagePart,
} from '@nekro-nxt/contracts'
import type {
  AgentRevisionRecord,
  AssetChannelGrant,
  AssetRecord,
  AssetService,
  ChannelEventRecord,
} from '@nekro-nxt/core'
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import sharp, { type Metadata as SharpMetadata } from 'sharp'
import { z } from 'zod'
import type { SessionRegistry } from './session-registry.js'
import {
  CompactionStall,
  compactionBudget,
  FALLBACK_IMAGE_TOKENS,
  imageTokenEstimate,
  relievePressure,
  roomyTarget,
  visibleImageCount,
  type CompactionBudget,
  type OffloadableSession,
  type ImageOffloadTarget,
} from './compaction-pressure.js'
import { projectTokenUsage } from './token-usage.js'
import {
  incomingImages,
  observedRequestImages,
  requestImageTransport,
  restoredImageCap,
  trimRequestImages,
  type RequestImageLimits,
  type RequestImageTransport,
} from './request-image-limit.js'
export interface AssetAccessRepository {
  getAssetById(id: AssetRecord['id']): AssetRecord | undefined
  canAccessAsset(assetId: AssetRecord['id'], channelId: ChannelId): boolean
  grantAssetAccess(grant: AssetChannelGrant): AssetChannelGrant
  /** Absent in hosts without durable storage; then the agent cannot delete Assets. */
  revokeUnusedAgentAsset?(assetId: AssetRecord['id'], channelId: ChannelId): 'revoked' | 'in-use' | 'not-granted'
}

export interface AgentImageDiagnostics {
  readonly route: {
    readonly mode: 'direct' | 'delegated' | 'unavailable'
    readonly provider?: string
    readonly model?: string
  }
  readonly activeSessions: number
  readonly residentImages: number
  readonly duplicateImagesSkipped: number
  readonly lastInspection?: {
    readonly mode: 'direct' | 'delegated'
    readonly imageCount: number
    readonly provider?: string
    readonly model?: string
    readonly cacheHit: boolean
    readonly usage?: ChannelRuntimeUsage
    readonly errorCode?: string
  }
  readonly lastRestoration?: {
    readonly compactionId: string
    readonly candidateCount: number
    readonly restoredCount: number
    readonly skippedCount: number
    readonly error?: string
  }
  readonly blockers: readonly string[]
  /** How the main model's route sends the images already in a conversation. */
  readonly requestImages?: RequestImageTransport
}

/**
 * Small pictures reach the request unchanged, and some routes (Grok) reject GIF outright. Every route takes PNG and
 * WebP, so a GIF goes as its first frame; in chat that is nearly always a sticker, which reads fine as a still.
 */
export const stillRequestImage = async (
  version: RequestImageAttachment,
  policy: ImageRequestTarget,
  forceStill = false,
): Promise<RequestImageAttachment> => {
  if (!forceStill && version.mediaType !== 'image/gif') return version
  const frame = sharp(version.data, { pages: 1 })
  let encoded = await frame.clone().png().toBuffer({ resolveWithObject: true })
  let mediaType: 'image/png' | 'image/webp' = 'image/png'
  if (encoded.data.byteLength > policy.maxBytes) {
    encoded = await frame.clone().webp({ quality: 80 }).toBuffer({ resolveWithObject: true })
    mediaType = 'image/webp'
  }
  // DSH's DeepSeek upload index rejects any variant id that is not `sha256:<hex>`, and one bad record voids the whole
  // index, so every request would upload every image again. Hash the derivation instead of suffixing it.
  const still = `${version.variantId}:still-${mediaType === 'image/png' ? 'png' : 'webp'}`
  return {
    ...version,
    variantId: ImageVariantId(`sha256:${createHash('sha256').update(still).digest('hex')}`),
    data: new Uint8Array(encoded.data),
    mediaType,
    bytes: encoded.data.byteLength,
    width: encoded.info.width,
    height: encoded.info.height,
    hasAlpha: encoded.info.channels === 4,
  }
}

export const DSH_IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

const SUPPORTED_SHARP_IMAGE_FORMATS: Readonly<Record<string, (typeof DSH_IMAGE_MEDIA_TYPES)[number]>> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
}

export const DshImageMediaTypeSchema = z.enum(DSH_IMAGE_MEDIA_TYPES)

/** Long side of a picture an extension tool returns at high detail. */
export const TOOL_IMAGE_HIGH_DETAIL_MAX_SIDE = 2048

/**
 * Long side of a picture sent at auto detail. A provider's own target is its single-image limit, but providers
 * refuse larger pictures once one request carries many of them (Anthropic: 2000 px past 20 images), and one such
 * picture in a long channel history then fails every later request.
 */
export const REQUEST_IMAGE_MAX_SIDE = 2000

/** `high`: an extension tool picture at high detail, at most {@link TOOL_IMAGE_HIGH_DETAIL_MAX_SIDE} on the long side. */
export type AttachmentImageDetail = EffectiveImageDetail | 'high'

export const nekroImageAttachmentId = (
  assetId: AssetId,
  detail: AttachmentImageDetail,
): ReturnType<typeof AttachmentId> => AttachmentId(`nxt-asset:${assetId}:${detail}`)

export const parseNekroImageAttachmentId = (
  attachmentId: unknown,
): { readonly assetId: AssetId; readonly detail?: AttachmentImageDetail } | undefined => {
  if (typeof attachmentId !== 'string') return undefined
  if (!attachmentId.startsWith('nxt-asset:')) {
    const legacy = AssetIdSchema.safeParse(attachmentId)
    return legacy.success ? { assetId: legacy.data } : undefined
  }
  const separator = attachmentId.lastIndexOf(':')
  const detail = attachmentId.slice(separator + 1)
  const assetId = AssetIdSchema.safeParse(attachmentId.slice('nxt-asset:'.length, separator))
  if (!assetId.success || (detail !== 'low' && detail !== 'auto' && detail !== 'high')) return undefined
  return { assetId: assetId.data, detail }
}

const requireNekroImageReference = (input: unknown) => {
  try {
    const ref = parseDshImageAttachmentRef(input)
    const decoded = parseNekroImageAttachmentId(ref.attachmentId)
    if (decoded) return { ref, decoded }
  } catch {
    // Historical or extension-provided references can violate the current TypeScript contract.
  }
  throw new AttachmentError('Image attachment reference is missing or invalid.', 'INVALID_ATTACHMENT_REF')
}

export class NekroAssetAttachmentStore extends AttachmentStore {
  readonly imageLimits = {
    maxImageBytes: 128 * 1024 * 1024,
    maxImagesPerMessage: 20,
    maxMessageImageBytes: 256 * 1024 * 1024,
    maxImagePixels: 100_000_000,
    maxImageDimension: 32_768,
    mediaTypes: DSH_IMAGE_MEDIA_TYPES,
  }
  readonly assets: AssetAccessRepository
  readonly assetService: AssetService
  readonly requestImageRoot: string
  /** Image size by content digest. History projection asks for the same pictures on every step. */
  private readonly dimensionCache = new Map<string, { readonly width: number; readonly height: number }>()

  constructor(
    context: Context,
    config: { assets: AssetAccessRepository; assetService: AssetService; requestImageRoot: string },
  ) {
    super(context)
    this.assets = config.assets
    this.assetService = config.assetService
    this.requestImageRoot = config.requestImageRoot
  }

  async validateImage(input: SaveImageAttachment): Promise<void> {
    this.validateImageBatch([input])
    if (input.data.byteLength === 0) {
      throw new AttachmentError('图片内容为空。', 'INVALID_IMAGE')
    }
    if (input.data.byteLength > this.imageLimits.maxImageBytes) {
      throw new AttachmentError(
        `图片超过 ${this.imageLimits.maxImageBytes / 1024 / 1024} MB，无法读取。`,
        'IMAGE_TOO_LARGE',
      )
    }
    const image = sharp(input.data, { failOn: 'error', limitInputPixels: false })
    let metadata: SharpMetadata
    try {
      metadata = await image.metadata()
    } catch (cause) {
      throw new AttachmentError('图片内容损坏或不是支持的 PNG、JPEG、WebP、GIF 格式。', 'INVALID_IMAGE', { cause })
    }
    const actualMediaType = metadata.format === undefined ? undefined : SUPPORTED_SHARP_IMAGE_FORMATS[metadata.format]
    if (actualMediaType !== input.mediaType) {
      throw new AttachmentError('图片格式与声明的类型不一致。', 'IMAGE_TYPE_MISMATCH')
    }
    if (!metadata.width || !metadata.height) {
      throw new AttachmentError('无法读取图片尺寸。', 'INVALID_IMAGE')
    }
    if (metadata.width > this.imageLimits.maxImageDimension || metadata.height > this.imageLimits.maxImageDimension) {
      throw new AttachmentError(
        `图片尺寸超过 ${this.imageLimits.maxImageDimension}px 上限。`,
        'IMAGE_DIMENSION_TOO_LARGE',
      )
    }
    if (metadata.width * metadata.height > this.imageLimits.maxImagePixels) {
      throw new AttachmentError('图片像素数超过上限。', 'IMAGE_TOO_MANY_PIXELS')
    }
    try {
      await image.raw().toBuffer()
    } catch (cause) {
      throw new AttachmentError('图片内容已截断或损坏，无法解码。', 'INVALID_IMAGE', { cause })
    }
  }

  // Plain private members: Cordis hands out a Proxy of this service, which cannot reach `#` fields.
  private async dimensions(asset: AssetRecord, verifiedData?: Uint8Array) {
    const cached = this.dimensionCache.get(asset.contentDigest)
    if (cached) return cached
    if (!Number.isSafeInteger(asset.byteSize) || asset.byteSize <= 0) throw new Error('图片资源大小无效。')
    if (asset.byteSize > this.imageLimits.maxImageBytes) {
      throw new Error(`图片超过 ${this.imageLimits.maxImageBytes / 1024 / 1024} MB，无法读取。`)
    }
    // sharp given a file path keeps the blob open on Windows after it finishes; a buffer leaves no handle behind.
    const data = verifiedData ?? (await readFile(this.assetService.blobPath(asset)))
    if (data.byteLength !== asset.byteSize) throw new Error('图片文件大小与资源记录不一致。')
    if (!verifiedData && 'sha256:' + createHash('sha256').update(data).digest('hex') !== asset.contentDigest)
      throw new Error('图片内容与资源记录不一致。')
    const { width, height } = await sharp(data).metadata()
    if (!width || !height) throw new Error(`Asset image dimensions are unavailable: ${asset.id}`)
    const dimensions = { width, height }
    const oldest = this.dimensionCache.keys().next()
    if (this.dimensionCache.size >= 4096 && !oldest.done) this.dimensionCache.delete(oldest.value)
    this.dimensionCache.set(asset.contentDigest, dimensions)
    return dimensions
  }

  async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    await this.validateImage(input)
    // read_image creates a session reference only. Sending still requires a separate channel grant.
    const { asset } = await this.assetService.prepare({ bytes: input.data })
    return this.refForAsset(asset, input.name)
  }

  async refForAsset(
    asset: AssetRecord,
    name?: string,
    detail: 'low' | 'auto' | 'high' = 'auto',
  ): Promise<ImageAttachmentRef> {
    // APNG has a PNG header. Encode its first frame for the model, retaining the original asset.
    const parsed = DshImageMediaTypeSchema.safeParse(asset.mediaType === 'image/apng' ? 'image/png' : asset.mediaType)
    if (!parsed.success) throw new Error(`图片 ${asset.id} 的格式暂不支持（${asset.mediaType}）。`)
    const mediaType = parsed.data
    const metadata = await this.dimensions(asset)
    return {
      attachmentId: nekroImageAttachmentId(asset.id, effectiveImageDetail(detail)),
      mediaType,
      bytes: asset.byteSize,
      width: metadata.width,
      height: metadata.height,
      ...(name === undefined ? {} : { name: path.basename(name) }),
    }
  }

  /** A cached size does not prove the blob is still present. Only omit the affected picture. */
  async projectImage(asset: AssetRecord, name?: string, detail: AttachmentImageDetail = 'auto') {
    try {
      if (this.dimensionCache.has(asset.contentDigest)) {
        const file = await stat(this.assetService.blobPath(asset))
        if (!file.isFile() || file.size !== asset.byteSize) throw new Error('图片大小不一致。')
      }
      return await this.refForAsset(asset, name, detail)
    } catch (error) {
      const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
      const reason = missing ? '文件已丢失' : '暂时无法读取'
      console.warn(`[nekro-nxt] 图片 ${asset.id}（${asset.mediaType}）${reason}`)
      return { type: 'text' as const, text: `[图片 ${asset.id}，${reason}]` }
    }
  }

  /** On resume, drop unavailable images from the model context without changing the channel history. */
  async offloadUnavailable(session: OffloadableSession, refusedSize = false) {
    const targets: ImageOffloadTarget[] = []
    const checked = new Map<AssetId, boolean>()
    const pictures: ImageOffloadTarget[] = []
    for (const seq of session.surface.nodes) {
      const event = session.eventAt(seq)
      if (event?.type !== 'user/message' && event?.type !== 'tool/result') continue
      const message = session.deriveEventMessage(event)
      if (!message) continue
      const imageIndexes: number[] = []
      let index = -1
      for (const block of message.content) {
        if (block.type !== 'image') continue
        index++
        if (block.offloaded) continue
        const id = parseNekroImageAttachmentId(block.attachment?.attachmentId)?.assetId
        if (!id) continue
        if (refusedSize) pictures.push({ seq, imageIndexes: [index] })
        if (!checked.has(id)) {
          const asset = this.assets.getAssetById(id)
          checked.set(id, !!asset && !('type' in (await this.projectImage(asset))))
        }
        if (!checked.get(id)) imageIndexes.push(index)
      }
      if (imageIndexes.length) targets.push({ seq, imageIndexes })
    }
    // A provider's content indices are not session indices. Never guess among several good pictures.
    if (!targets.length && pictures.length === 1) targets.push(...pictures)
    if (targets.length) session.append('image/offload', { targets })
    return targets.length > 0
  }

  /** A tool result picture at high detail: the original, at most 2048 px on the long side. */
  async refForHighDetail(asset: AssetRecord): Promise<ImageAttachmentRef> {
    const ref = await this.refForAsset(asset)
    return { ...ref, attachmentId: nekroImageAttachmentId(asset.id, 'high') }
  }

  async readImage(input: unknown, signal?: AbortSignal): Promise<StoredImageAttachment> {
    signal?.throwIfAborted()
    const { ref, decoded } = requireNekroImageReference(input)
    const asset = this.assets.getAssetById(decoded.assetId)
    if (!asset) throw new Error(`Attachment Asset is unavailable: ${ref.attachmentId}`)
    const data = new Uint8Array(await readFile(this.assetService.blobPath(asset), { signal }))
    const digest = `sha256:${createHash('sha256').update(data).digest('hex')}`
    if (digest !== asset.contentDigest || data.byteLength !== ref.bytes) {
      throw new Error(`Attachment Asset failed integrity verification: ${asset.id}`)
    }
    return { ref, data }
  }

  override async readImageRequest(
    input: unknown,
    policy: ImageRequestTarget,
    signal?: AbortSignal,
  ): Promise<RequestImageAttachment> {
    signal?.throwIfAborted()
    const { ref, decoded } = requireNekroImageReference(input)
    const side =
      decoded.detail === 'low'
        ? 512
        : decoded.detail === 'high'
          ? TOOL_IMAGE_HIGH_DETAIL_MAX_SIDE
          : REQUEST_IMAGE_MAX_SIDE
    const effectivePolicy = { ...policy, width: Math.min(policy.width, side), height: Math.min(policy.height, side) }
    let stored = await this.readImage(ref, signal)
    const asset = this.assets.getAssetById(decoded.assetId)
    if (!asset) throw new Error(`Attachment Asset is unavailable: ${ref.attachmentId}`)
    const { width, height } = await this.dimensions(asset, stored.data)
    if (width !== ref.width || height !== ref.height) {
      // DSH trusts the saved dimensions for passthrough and resizes by the source's long edge alone.
      // Fit the real aspect ratio inside both route bounds, without rewriting history.
      const scale = Math.min(effectivePolicy.width / width, effectivePolicy.height / height)
      if (scale > 0 && scale < 1) {
        effectivePolicy.width = Math.max(1, Math.round(width * scale))
        effectivePolicy.height = Math.max(1, Math.round(height * scale))
      }
      // DSH's variant key omits source dimensions. Avoid reusing a previous oversized upload.
      stored = { ...stored, ref: { ...ref, width, height, attachmentId: AttachmentId(asset.contentDigest) } }
    }
    const version = await stillRequestImage(
      await readRequestImageFile(this.requestImageRoot, stored, effectivePolicy, signal),
      effectivePolicy,
      asset.mediaType === 'image/apng',
    )
    // The DeepSeek upload index requires sha256: attachment IDs. Preserve the variant key for valid references.
    return { ...version, attachment: { ...version.attachment, attachmentId: AttachmentId(asset.contentDigest) } }
  }
}

export const requireNekroAssetAttachmentStore = (store: AttachmentStore): NekroAssetAttachmentStore => {
  if (!(store instanceof NekroAssetAttachmentStore)) {
    throw new TypeError('NekroNxt image projection requires the Host Asset attachment store.')
  }
  return store
}

export type ProductChannelHistoryRepository = DshHostRuntimeOptions['history']

/** Who a channel member is for the agent answering that channel. */
export type ChannelMemberRelation =
  | { readonly kind: 'self' }
  | { readonly kind: 'local-agent'; readonly agentName?: string }
  /** A platform account listed as a NekroNXT administrator; a host fact, never inferred from what members say. */
  | { readonly kind: 'administrator' }
  | { readonly kind: 'member' }

/** Host knowledge of the channel's own account and other local agents' accounts; absent hosts show plain members. */
export interface ChannelMemberRelations {
  describe(memberId: ChannelMemberId): ChannelMemberRelation
  /** The member standing for the channel's own account; it always exists. */
  self(channelId: ChannelId): { readonly memberId: ChannelMemberId; readonly displayName?: string }
  /** Accounts of other agents on this host that answer the same platform channel. */
  localAgents(channelId: ChannelId): readonly {
    readonly memberId: ChannelMemberId
    readonly displayName?: string
    readonly agentName: string
  }[]
}

export type MemberSummary = {
  readonly memberId: string
  readonly displayName?: string
  /** Absent for an ordinary member. */
  readonly relation?: Exclude<ChannelMemberRelation, { kind: 'member' }>
}

export const memberSummary = (
  history: Pick<ProductChannelHistoryRepository, 'getChannelMember'>,
  memberId: NonNullable<ChannelEventRecord['senderMemberId']>,
  relations?: ChannelMemberRelations,
): MemberSummary => {
  const displayName = history.getChannelMember(memberId)?.displayName
  const relation = relations?.describe(memberId)
  return {
    memberId,
    ...(displayName === undefined ? {} : { displayName }),
    ...(relation === undefined || relation.kind === 'member' ? {} : { relation }),
  }
}

/** How a member is named to the agent: the stable member id always, and what the host knows about who it is. */
export const memberLabel = (member: MemberSummary): string => {
  const relation = member.relation
  if (relation?.kind === 'self') return `你（${member.memberId}）`
  const name = member.displayName ?? '未知成员'
  if (relation?.kind === 'local-agent') {
    const owner = relation.agentName === undefined ? '本机另一个账号' : `智能体「${relation.agentName}」的账号`
    return `${name}（${owner}，${member.memberId}）`
  }
  if (relation?.kind === 'administrator') return `${name}（NekroNXT 管理员，${member.memberId}）`
  return `${name}（${member.memberId}）`
}

export const CONSOLE_INPUT_HEADER = '〔管理员内部消息，频道成员看不到。请勿转述内部内容，可按需在频道回复。〕'

export const historyEntrySenderDescription = (
  history: ProductChannelHistoryRepository,
  entry: ChannelHistoryEntry,
  relations?: ChannelMemberRelations,
): string => {
  if (entry.source === 'outbound-intent') {
    return isAdminConsoleOutbound(entry.sourceTurnId) ? '，管理员用你的账号发的' : '，你发的'
  }
  if (isConsoleInput(entry)) return '，管理员内部消息，未发到频道'
  if (entry.senderMemberId === undefined) return ''
  return `，${memberLabel(memberSummary(history, entry.senderMemberId, relations))}`
}

const HISTORY_LINE_MAX_CHARS = 2000

/** Message parts as one plain-text line for history tools; images stay as references the agent can inspect. */
export const historyPartsText = (
  history: Pick<ProductChannelHistoryRepository, 'getChannelMember'>,
  parts: readonly MessagePart[],
  relations?: ChannelMemberRelations,
): string =>
  parts
    .map((part) => {
      switch (part.type) {
        case 'text':
          return part.text
        case 'mention':
          return `@${memberLabel(memberSummary(history, part.memberId, relations))}`
        case 'image':
          return `[${part.sticker ? '表情包' : '图片'} ${part.assetId}${part.alt ? `：${part.alt}` : ''}]`
        case 'file':
          return `[文件 ${part.assetId}${part.name ? `：${part.name}` : ''}]`
        case 'audio':
          return `[语音 ${part.assetId}]`
        case 'quote':
          return `[引用 ${part.messageId}]`
        case 'rich':
          return `[${part.kind === 'forward' ? '转发' : part.kind === 'quote-preview' ? '引用预览' : '卡片'}] ${richPartContextText(part)}`
      }
    })
    .join('')

/** One history entry as `[时间 · 消息编号] 发言人：正文`, the same header the agent sees for live messages. */
export const historyEntryLine = (
  history: Pick<ProductChannelHistoryRepository, 'getChannelMember'>,
  entry: ChannelHistoryEntry,
  relations?: ChannelMemberRelations,
  previousAt?: number,
): string => {
  const sender =
    entry.source === 'outbound-intent'
      ? isAdminConsoleOutbound(entry.sourceTurnId)
        ? ' 管理员用你的账号'
        : ' 你'
      : isConsoleInput(entry)
        ? ' 管理员内部消息（未发到频道）'
        : entry.senderMemberId === undefined
          ? ''
          : ` ${memberLabel(memberSummary(history, entry.senderMemberId, relations))}`
  const text = historyPartsText(history, entry.parts, relations).replace(/\s*\n\s*/gu, ' ⏎ ')
  const body =
    text.length > HISTORY_LINE_MAX_CHARS
      ? `${text.slice(0, HISTORY_LINE_MAX_CHARS)}……（后面还有 ${text.length - HISTORY_LINE_MAX_CHARS} 字）`
      : text
  return `[${formatContextTime(entry.occurredAt, previousAt)} · ${entry.logicalMessageId}]${sender}：${body}`
}

/** Header for a due scheduled job; it is a Host fact, not a member message, and does not oblige a reply. */
const extensionJobHeader = (event: ChannelEventRecord): string | undefined => {
  const job = event.facts?.['extensionJob']
  if (job === null || typeof job !== 'object' || Array.isArray(job)) return undefined
  const source = typeof job['extensionName'] === 'string' ? `扩展「${job['extensionName']}」` : '对话创建的定时任务'
  const task = typeof job['jobId'] === 'string' ? `，taskId ${job['jobId']}` : ''
  const scheduledAt = typeof job['scheduledAt'] === 'number' ? formatContextTime(job['scheduledAt']) : '未知'
  const delay =
    typeof job['delayMinutes'] === 'number' && job['delayMinutes'] > 0
      ? `；因为程序没在运行，晚了约 ${job['delayMinutes']} 分钟`
      : ''
  return `〔定时任务到时间了〕来源：${source}${task}；计划时间 ${scheduledAt}${delay}。要不要在群里说话由你决定：`
}

/** Header for a finished wait; the event's own text says how long the speaker has been quiet. */
const responseWaitHeader = (event: ChannelEventRecord): string | undefined => {
  const wait = event.facts?.['responseWait']
  if (wait === null || typeof wait !== 'object' || Array.isArray(wait)) return undefined
  return '〔等待结束〕你刚才在等对方说完。现在回复他，这一轮不能再选择等待：'
}

export const DirectImageInspectionValueSchema = z
  .object({
    mode: z.literal('direct'),
    question: z.string().optional(),
    detail: z.enum(['low', 'auto', 'high']),
    effectiveDetail: z.enum(['low', 'auto']),
    images: z.array(
      z
        .object({
          index: z.number().int().nonnegative(),
          assetId: AssetIdSchema,
          status: z.enum(['injected', 'resident', 'detail-upgraded', 'duplicate']),
          duplicateOf: z.number().int().nonnegative().optional(),
          attachment: z.json().optional(),
        })
        .strict(),
    ),
  })
  .strict()

export type EffectiveImageDetail = 'low' | 'auto'

export type ImageProjectionStats = {
  imageCount: number
  injectedCount: number
  duplicateCount: number
  skippedCount: number
  /** Over the backlog's picture budget: left as references the agent can open. */
  deferredCount?: number
}

export const effectiveImageDetail = (detail: 'low' | 'auto' | 'high'): EffectiveImageDetail =>
  detail === 'low' ? 'low' : 'auto'

export const imageDetailRank = (detail: EffectiveImageDetail): number => (detail === 'low' ? 0 : 1)

export const collectVisibleImageResidency = (
  agent: Pick<Agent, 'session'>,
  assets: Pick<AssetAccessRepository, 'getAssetById'>,
  baselineDetail: 'low' | 'auto' | 'high' = 'auto',
): Map<string, EffectiveImageDetail> => {
  const residency = new Map<string, EffectiveImageDetail>()
  const baseline = effectiveImageDetail(baselineDetail)
  const visit = (blocks: readonly ContentBlock[]): void => {
    for (const block of blocks) {
      // An offloaded image reaches the model as a placeholder, so the model no longer has it in view.
      if (block.type === 'image' && block.offloaded !== true) {
        const parsed = parseNekroImageAttachmentId(block.attachment?.attachmentId)
        if (!parsed) continue
        const asset = assets.getAssetById(parsed.assetId)
        const detail = parsed.detail === undefined ? baseline : effectiveImageDetail(parsed.detail)
        if (asset && !residency.has(asset.contentDigest)) residency.set(asset.contentDigest, detail)
      }
    }
  }
  for (const message of agent.session.deriveMessages()) visit(message.content)
  for (const event of sessionEvents(agent.session)) {
    if (
      event.type !== 'nekro-nxt/image-inspection' ||
      event.data.mode !== 'direct' ||
      event.data.result === undefined
    ) {
      continue
    }
    const result = DirectImageInspectionValueSchema.safeParse(event.data.result)
    if (!result.success) continue
    for (const image of result.data.images) {
      if (image.status !== 'injected' && image.status !== 'detail-upgraded') continue
      const digest = event.data.contentDigests[image.index]
      if (digest === undefined || !residency.has(digest)) continue
      const current = residency.get(digest)!
      if (imageDetailRank(result.data.effectiveDetail) > imageDetailRank(current)) {
        residency.set(digest, result.data.effectiveDetail)
      }
    }
  }
  return residency
}

export const collectVisibleImageDigests = (
  agent: Agent,
  assets: Pick<AssetAccessRepository, 'getAssetById'>,
): Set<string> => new Set(collectVisibleImageResidency(agent, assets).keys())

export type NekroCompactionResult = NonNullable<Awaited<ReturnType<BasicCompactionEngine['compactIfNeeded']>>>

/**
 * What the agent is asked to keep when older conversation is condensed. DSH's default is written for a coding
 * assistant; a channel needs people, running games, agreements and promises kept with their exact wording.
 */
export const CHANNEL_COMPACTION_INSTRUCTION = [
  '先停一下，把上面更早的对话整理成一份压缩记录，让之后的你接着聊时不丢重要的信息。',
  '',
  '按下面的结构输出，每节用简短的条目，不写成段落；没有内容的节写「（无）」，不要删节：',
  '',
  '## 参与者与称呼',
  '- 谁是谁、成员编号、希望怎么被称呼，和你的关系或常聊的话题',
  '',
  '## 正在进行的事',
  '- 正在聊或正在玩的事情和进展。跑团、游戏、剧本这类要保留设定、人物、掷骰结果、线索和已发生的事件，名字和数字照原文写',
  '',
  '## 约定与要求',
  '- 群规、管理员或成员提出的长期要求，注明是谁说的；被更正过的只写最新的说法',
  '',
  '## 承诺与待办',
  '- 你答应过的事、别人托你做的事、约好的时间地点，以及还没完成的',
  '',
  '## 关键结论',
  '- 大家确认过的结论或决定和依据；只是某人一面之词或玩笑的，注明出处',
  '',
  '## 有用的资料',
  '- 有人分享的链接、文件、图片编号、消息编号，以及它们是什么',
  '',
  '## 你正在做的事',
  '- 这段对话结束时你正在处理的事和下一步',
  '',
  '要求：',
  '- 名字、数字、时间、链接、编号照原文写，不要改写或概括掉。时间写成带日期的绝对时间。',
  '- 玩笑、反讽、没人确认的说法，不要写成事实。',
  '- 不要提这次整理本身，不要调用工具，只输出整理结果。',
  '- 上面如果已经有 <compacted-summary> 包着的旧记录，把仍然有效的内容合并进来、过时的删掉，输出一份完整的新记录。',
].join('\n')

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'nekro-nxt-compaction-instruction': { readonly kind: 'nekro-nxt-compaction-instruction' }
  }
}

/** The model and thinking level one agent's in-session compaction is written with. */
export interface InSessionCompactionModel {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

const SettingsObjectSchema = z.record(z.string(), z.unknown())

export class NekroNxtCompactionEngine extends BasicCompactionEngine {
  constructor(...args: ConstructorParameters<typeof BasicCompactionEngine>) {
    super(...args)
    this.ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      const decision = await next()
      if (decision.kind === 'enter' && !signal.aborted) this.limitRequestImages(agent, decision.messages)
      return decision
    })
  }

  private visualRestoreDepth = 0
  private modelChoice: ((agent: Agent) => InSessionCompactionModel | undefined) | undefined
  private thresholdChoice: ((agent: Agent, contextWindow: number) => number | undefined) | undefined
  private compactedListener: ((agent: Agent) => void) | undefined
  private requestImageChoice: ((agent: Agent) => RequestImageLimits) | undefined
  private readonly stall = new CompactionStall()
  /** Per conversation, the price of one image and how many were in view just before the latest compaction. */
  private readonly imagesBeforeCompaction = new WeakMap<
    object,
    { readonly perImage: number; readonly visible: number }
  >()

  /** What one image costs and how many were in view before this conversation's latest compaction, if known. */
  imagesBefore(session: object): { readonly perImage: number; readonly visible: number } | undefined {
    return this.imagesBeforeCompaction.get(session)
  }

  /**
   * The threshold and retained tail of a model window under this engine's policy for that model; `thresholdRatio`
   * replaces the policy's threshold when the conversation has its own.
   */
  budgetFor(provider: string, model: string, contextWindow: number, thresholdRatio?: number): CompactionBudget {
    const policy = this.config.modelPolicies.find(
      (candidate) => candidate.provider === provider && candidate.model === model,
    )
    const retention =
      policy?.retainTokens !== undefined
        ? { retainTokens: policy.retainTokens }
        : policy?.retainRatio !== undefined
          ? { retainRatio: policy.retainRatio }
          : this.config.retainTokens !== undefined
            ? { retainTokens: this.config.retainTokens }
            : { retainRatio: this.config.retainRatio }
    return compactionBudget(
      { thresholdRatio: thresholdRatio ?? policy?.thresholdRatio ?? this.config.thresholdRatio, ...retention },
      contextWindow,
    )
  }

  /**
   * Pressure compaction that stops paying for summaries it cannot use. When the old part of the conversation is
   * already shorter than any summary (images filling the retained tail), it waits until the conversation has grown
   * by a retained tail and omits the oldest images instead, so the conversation gets back under the threshold.
   */
  private async compactUnderPressure(
    agent: Agent,
    trigger: Parameters<BasicCompactionEngine['compactIfNeeded']>[1],
    signal: AbortSignal,
  ): ReturnType<BasicCompactionEngine['compactIfNeeded']> {
    const target = agent.session.requestHeader()?.config
    if (trigger !== 'pressure' || target === undefined || target.provider === '' || target.model === '') {
      return super.compactIfNeeded(agent, trigger, signal)
    }
    const contextWindow = (await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)).context
      ?.contextWindow
    if (contextWindow === undefined) return super.compactIfNeeded(agent, trigger, signal)
    const session = agent.session
    // Read at every step, so a changed setting or override applies without restarting the conversation.
    const thresholdRatio = this.thresholdFor(agent, contextWindow)
    return relievePressure({
      session,
      budget: this.budgetFor(target.provider, target.model, contextWindow, thresholdRatio),
      stall: this.stall,
      measure: () => this.ctx.tokenMeter.measure(session),
      compact: () =>
        thresholdRatio === undefined
          ? super.compactIfNeeded(agent, trigger, signal)
          : this.withThreshold(thresholdRatio, target, () => super.compactIfNeeded(agent, trigger, signal)),
      log: (message) => this.ctx.logger.info(message),
    })
  }

  /**
   * Runs `start` with the threshold replaced for this target. DSH resolves the routed policy from `config`
   * synchronously, before the first await of a pressure compaction, and has no per-conversation threshold of its own;
   * the original is back before `start` returns its promise, so nothing else ever reads the replaced one.
   */
  private withThreshold<T>(
    thresholdRatio: number,
    target: { readonly provider: string; readonly model: string },
    start: () => T,
  ): T {
    const base = this.config
    const replaced: ResolvedConfig = {
      ...base,
      thresholdRatio,
      modelPolicies: base.modelPolicies.map((policy) =>
        policy.provider === target.provider && policy.model === target.model ? { ...policy, thresholdRatio } : policy,
      ),
    }
    Object.assign(this, { config: replaced })
    try {
      return start()
    } finally {
      Object.assign(this, { config: base })
    }
  }

  /** The threshold this conversation compacts at, or undefined for this engine's own policy. */
  thresholdFor(agent: Agent, contextWindow: number): number | undefined {
    return this.thresholdChoice?.(agent, contextWindow)
  }

  /** Which threshold a conversation compacts at; undefined keeps this engine's own policy. */
  setThresholdChoice(choose: (agent: Agent, contextWindow: number) => number | undefined): void {
    this.thresholdChoice = choose
  }

  /** Called once a compaction of a conversation has committed. */
  setCompactedListener(listener: (agent: Agent) => void): void {
    this.compactedListener = listener
  }

  /** The image count and byte limits a conversation's requests are held to; without a choice there are none. */
  setRequestImageLimits(choose: (agent: Agent) => RequestImageLimits): void {
    this.requestImageChoice = choose
  }

  requestImageLimitsFor(agent: Agent): RequestImageLimits {
    return this.requestImageChoice?.(agent) ?? {}
  }

  /**
   * Checked before every step, apart from token pressure: the limits are about how much each request sends, not
   * about the context window. Runs once the rest of the step's preparation, compaction included, is done, so the
   * conversation is rewritten once, and counts the images of the messages the step is about to add.
   */
  private limitRequestImages(agent: Agent, adding: readonly UserMessage[]): void {
    try {
      trimRequestImages({
        session: agent.session,
        limits: this.requestImageLimitsFor(agent),
        incoming: incomingImages(adding),
        log: (message) => this.ctx.logger.info(message),
      })
    } catch (error) {
      this.ctx.logger.warn(`limiting request images failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Which model an agent's in-session compaction uses; without one the conversation's own model is used. */
  setModelChoice(choose: (agent: Agent) => InSessionCompactionModel | undefined): void {
    this.modelChoice = choose
  }

  /**
   * DSH's own summarizer with the channel instruction: the replayed conversation stays the request prefix, so the
   * provider's cache is reused, and only the final instruction differs.
   */
  protected override async summarize(
    input: Parameters<BasicCompactionEngine['summarize']>[0],
    agent: Parameters<BasicCompactionEngine['summarize']>[1],
    signal?: AbortSignal,
  ): ReturnType<BasicCompactionEngine['summarize']> {
    const routed = agent.session.requestHeader()?.config
    const conversation =
      routed !== undefined && routed.provider.length > 0 && routed.model.length > 0
        ? { provider: routed.provider, model: routed.model }
        : agent.options.provider && agent.options.model
          ? { provider: agent.options.provider, model: agent.options.model }
          : undefined
    const policy =
      conversation === undefined
        ? undefined
        : this.config.modelPolicies.find(
            (candidate) => candidate.provider === conversation.provider && candidate.model === conversation.model,
          )
    const summarizationProvider = policy?.summarizationProvider ?? this.config.summarizationProvider
    const maxTokens = policy?.maxTokens ?? this.config.maxTokens
    const chosen = this.modelChoice?.(agent)
    const target: InSessionCompactionModel | undefined =
      chosen ??
      (summarizationProvider.length > 0
        ? { provider: summarizationProvider, model: policy?.summarizationModel ?? this.config.summarizationModel }
        : conversation)
    if (target === undefined) throw new Error('No provider/model is available for compaction.')
    const assembler = new BlockAssembler()
    const options = {
      provider: target.provider,
      model: target.model,
      // The conversation's thinking level is part of what the provider caches; following it keeps the cache.
      ...(target.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(target.reasoningEffort) }),
      messages: [
        ...input.messages,
        // Request-only, like DSH's own instruction: it is never written to the session log.
        freezeMessage({
          id: MessageId('nxt-compaction-instruction'),
          role: 'user',
          content: [{ type: 'text', text: CHANNEL_COMPACTION_INSTRUCTION }],
          source: { kind: 'nekro-nxt-compaction-instruction' },
        }) satisfies UserMessage,
      ],
      toolHistory: agent.session.toolHistory(),
      ...(input.tools === undefined ? {} : { tools: [...input.tools] }),
      maxTokens,
      sessionId: agent.session.id,
      purpose: 'compaction' as const,
      ...(signal === undefined ? {} : { signal }),
    }
    for await (const chunk of this.ctx.llm.stream(options)) assembler.push(chunk)
    const finish = assembler.finish
    if (finish.kind === 'error' || finish.kind === 'aborted') {
      throw new LlmError(finish.failure.message, finish.failure.code, finish.failure)
    }
    if (finish.kind === 'max-tokens') throw new Error('Compaction summary was cut off at the token limit.')
    const rawOutput = assembler.blocks()
    if (contentHasImage(rawOutput))
      throw new LlmError('Compaction summary cannot contain images.', 'UNSUPPORTED_CONTENT')
    const summary = rawOutput.filter((block): block is TextBlock => block.type === 'text')
    if (!summary.some((block) => block.text.trim().length > 0)) throw new Error('Compaction produced no summary text.')
    return {
      summary,
      rawOutput,
      llmStreamCall: true,
      provider: options.provider,
      model: options.model,
      maxTokens,
      ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
    }
  }
  private visualRestoreHandler: ((result: NekroCompactionResult, agent: Agent) => Promise<void>) | undefined

  setVisualRestore(handler: (result: NekroCompactionResult, agent: Agent) => Promise<void>): void {
    this.visualRestoreHandler = handler
  }

  override async compactIfNeeded(
    agent: Parameters<BasicCompactionEngine['compactIfNeeded']>[0],
    trigger: Parameters<BasicCompactionEngine['compactIfNeeded']>[1],
    signal: Parameters<BasicCompactionEngine['compactIfNeeded']>[2],
  ): ReturnType<BasicCompactionEngine['compactIfNeeded']> {
    return this.runWithVisualRestore(() => this.compactUnderPressure(agent, trigger, signal), agent)
  }

  override async compactNow(
    agent: Parameters<BasicCompactionEngine['compactNow']>[0],
    signal: Parameters<BasicCompactionEngine['compactNow']>[1],
    sourceCommandId?: Parameters<BasicCompactionEngine['compactNow']>[2],
  ): ReturnType<BasicCompactionEngine['compactNow']> {
    return this.runWithVisualRestore(() => super.compactNow(agent, signal, sourceCommandId), agent)
  }

  override async compactRegion(
    start: Parameters<BasicCompactionEngine['compactRegion']>[0],
    end: Parameters<BasicCompactionEngine['compactRegion']>[1],
    agent: Parameters<BasicCompactionEngine['compactRegion']>[2],
    signal?: Parameters<BasicCompactionEngine['compactRegion']>[3],
  ): ReturnType<BasicCompactionEngine['compactRegion']> {
    const result = await this.runWithVisualRestore(() => super.compactRegion(start, end, agent, signal), agent)
    if (!result) throw new Error('DSH compactRegion unexpectedly returned no result.')
    return result
  }

  private async runWithVisualRestore<T extends NekroCompactionResult | null>(
    operation: () => Promise<T>,
    agent: Agent,
  ): Promise<T> {
    this.visualRestoreDepth += 1
    if (this.visualRestoreDepth === 1) {
      // Taken before compaction removes them: afterwards the meter still counts these images until the provider
      // answers again, and restoring needs both figures to price what it puts back.
      const visible = visibleImageCount(agent.session)
      this.imagesBeforeCompaction.set(agent.session, {
        perImage: imageTokenEstimate(this.ctx.tokenMeter.measure(agent.session), visible),
        visible,
      })
    }
    try {
      const result = await operation()
      if (this.visualRestoreDepth === 1 && result && this.visualRestoreHandler) {
        try {
          await this.visualRestoreHandler(result, agent)
        } catch {
          // The DSH compaction has already committed. Visual restoration is a
          // best-effort append and must never make that committed compaction
          // appear to have rolled back.
        }
      }
      if (this.visualRestoreDepth === 1 && result) this.compactedListener?.(agent)
      return result
    } finally {
      this.visualRestoreDepth -= 1
    }
  }
}
export class SessionImageContext {
  readonly #context: Context
  readonly #sessions: SessionRegistry<unknown>
  readonly #history: ProductChannelHistoryRepository
  readonly #members: ChannelMemberRelations | undefined
  readonly #assets: AssetAccessRepository
  constructor(
    context: Context,
    sessions: SessionRegistry<unknown>,
    history: ProductChannelHistoryRepository,
    assets: AssetAccessRepository,
    members?: ChannelMemberRelations,
  ) {
    this.#context = context
    this.#sessions = sessions
    this.#history = history
    this.#assets = assets
    this.#members = members
  }
  /**
   * How `provider` sends the images already in a conversation, judged from its kind of route and from what the
   * latest image-carrying request of each of `sessions` actually did.
   */
  requestImageTransport(provider: string, sessions: readonly Agent['session'][]): RequestImageTransport {
    try {
      const entry = this.#context.llm.listConfigurableProviders().find((candidate) => candidate.provider === provider)
      if (entry === undefined) return 'unknown'
      let baseURL: string | undefined
      if (entry.settingsNs === 'llm-deepseek') {
        const field = (value: unknown, key: string): unknown => {
          const object = SettingsObjectSchema.safeParse(value)
          return object.success ? object.data[key] : undefined
        }
        let profile: unknown = this.#context.settings
          .describe({ redactSecrets: true })
          .find((descriptor) => descriptor.ns === entry.settingsNs)?.value
        for (const segment of entry.settingsPath) profile = field(profile, segment)
        const configured = field(profile, 'baseURL')
        baseURL = typeof configured === 'string' ? configured : process.env['DEEPSEEK_BASE_URL']
      }
      return requestImageTransport({
        settingsNs: entry.settingsNs,
        baseURL,
        observed: sessions.map((session) => observedRequestImages(sessionEvents(session))),
      })
    } catch {
      return 'unknown'
    }
  }

  async getAgentImageDiagnostics(revision: AgentRevisionRecord): Promise<AgentImageDiagnostics> {
    const blockers: string[] = []
    let route: AgentImageDiagnostics['route']
    try {
      const primary = await this.#context.llm.resolveModelInfo(revision.model.provider, revision.model.model)
      if (primary.inputModalities?.includes('image')) {
        route = { mode: 'direct', provider: revision.model.provider, model: revision.model.model }
      } else if (revision.imagePolicy.textModel.mode === 'auxiliary') {
        const selection = revision.imagePolicy.textModel.model
        try {
          const auxiliary = await this.#context.llm.resolveModelInfo(selection.provider, selection.model)
          if (auxiliary.inputModalities?.includes('image')) {
            route = { mode: 'delegated', provider: selection.provider, model: selection.model }
          } else {
            route = { mode: 'unavailable' }
            blockers.push('视觉模型没有声明支持图片。')
          }
        } catch {
          route = { mode: 'unavailable' }
          blockers.push('视觉模型现在不可用。')
        }
      } else {
        route = { mode: 'unavailable' }
        blockers.push(
          primary.inputModalities === undefined
            ? '主模型不支持图片，也没有设置视觉模型。'
            : '主模型不支持图片，也没有设置视觉模型。',
        )
      }
    } catch {
      route = { mode: 'unavailable' }
      blockers.push('主模型现在不可用，看不了图片。')
    }

    const sessions = [...this.#sessions.records()]
      .map((record) => [record.sessionId, record.revision.agentId] as const)
      .filter(([, agentId]) => agentId === revision.agentId)
      .flatMap(([sessionId]) => {
        const agent = this.#context.agents.get(SessionId(sessionId))
        return agent === undefined ? [] : [agent]
      })
    let residentImages = 0
    let duplicateImagesSkipped = 0
    let latestInspection:
      { readonly time: number; readonly data: SessionEvent<'nekro-nxt/image-inspection'>['data'] } | undefined
    let latestRestoration:
      { readonly time: number; readonly data: SessionEvent<'nekro-nxt/image-restoration'>['data'] } | undefined
    for (const agent of sessions) {
      residentImages += collectVisibleImageResidency(agent, this.#assets, revision.imagePolicy.history.detail).size
      for (const event of sessionEvents(agent.session)) {
        if (event.type === 'nekro-nxt/image-admission') {
          duplicateImagesSkipped += event.data.duplicateCount
        } else if (event.type === 'nekro-nxt/image-inspection') {
          if (latestInspection === undefined || event.time > latestInspection.time) {
            latestInspection = { time: event.time, data: event.data }
          }
        } else if (event.type === 'nekro-nxt/image-restoration') {
          if (latestRestoration === undefined || event.time > latestRestoration.time) {
            latestRestoration = { time: event.time, data: event.data }
          }
        }
      }
    }
    return {
      route,
      activeSessions: sessions.length,
      residentImages,
      duplicateImagesSkipped,
      ...(latestInspection === undefined
        ? {}
        : {
            lastInspection: {
              mode: latestInspection.data.mode,
              imageCount: latestInspection.data.assetIds.length,
              ...(latestInspection.data.provider === undefined ? {} : { provider: latestInspection.data.provider }),
              ...(latestInspection.data.model === undefined ? {} : { model: latestInspection.data.model }),
              cacheHit: latestInspection.data.cacheHit,
              ...(latestInspection.data.usage === undefined
                ? {}
                : { usage: projectTokenUsage(latestInspection.data.usage) }),
              ...(latestInspection.data.errorCode === undefined ? {} : { errorCode: latestInspection.data.errorCode }),
            },
          }),
      ...(latestRestoration === undefined
        ? {}
        : {
            lastRestoration: {
              compactionId: latestRestoration.data.compactionId,
              candidateCount: latestRestoration.data.candidateCount,
              restoredCount: latestRestoration.data.restoredAssetIds.length,
              skippedCount: latestRestoration.data.skippedAssetIds.length,
              ...(latestRestoration.data.error === undefined ? {} : { error: latestRestoration.data.error }),
            },
          }),
      blockers,
      requestImages: this.requestImageTransport(
        revision.model.provider,
        sessions.map((agent) => agent.session),
      ),
    }
  }

  async restoreLatestPendingVisualContext(agent: Agent): Promise<void> {
    const latest = [...sessionEvents(agent.session)]
      .reverse()
      .find((event) => event.type === 'compaction/end' && event.data.error === undefined)
    if (latest?.type !== 'compaction/end') return
    const compactionId = String(latest.data.compactionId)
    const settled = sessionEvents(agent.session).some(
      (event) =>
        (event.type === 'nekro-nxt/image-restoration' && event.data.compactionId === compactionId) ||
        (event.type === 'user/message' &&
          event.data.source.kind === 'nekro-nxt-visual-restore' &&
          event.data.source.compactionId === compactionId),
    )
    if (!settled) await this.restoreVisualContext(agent, compactionId)
  }

  async restoreVisualContext(agent: Agent, compactionId: string): Promise<void> {
    const sessionId = String(agent.session.id)
    if (!this.#sessions.get(sessionId)?.imageInput) return
    const channelId = this.#sessions.get(sessionId)?.channelId
    const episodeId = this.#sessions.get(sessionId)?.episodeId
    const revision = this.#sessions.get(sessionId)?.revision
    if (!channelId || !episodeId || !revision) return
    if (
      sessionEvents(agent.session).some(
        (event) =>
          (event.type === 'nekro-nxt/image-restoration' && event.data.compactionId === compactionId) ||
          (event.type === 'user/message' &&
            event.data.source.kind === 'nekro-nxt-visual-restore' &&
            event.data.source.compactionId === compactionId),
      )
    ) {
      return
    }
    const skippedAssetIds: string[] = []
    try {
      const restorePolicy = revision.imagePolicy.history.restoreAfterCompaction
      const compactionEngine = this.#context.compaction
      const maxRequestImages =
        compactionEngine instanceof NekroNxtCompactionEngine
          ? compactionEngine.requestImageLimitsFor(agent).maxImages
          : revision.imagePolicy.history.maxRequestImages
      // Restored images join the ones compaction kept; together they stay a trimming step under the request limit,
      // so the next step does not omit them again.
      const policy = {
        recentMessages: restorePolicy.recentMessages,
        maxImages:
          maxRequestImages === undefined
            ? restorePolicy.maxImages
            : Math.max(
                0,
                restoredImageCap(restorePolicy.maxImages, maxRequestImages) - visibleImageCount(agent.session),
              ),
      }
      if (policy.maxImages === 0) return
      const entries = [...this.#history.listEpisodeHistory(episodeId, { limit: policy.recentMessages })].reverse()
      const byDigest = new Map<
        string,
        {
          readonly asset: AssetRecord
          readonly occurredAt: number
          readonly ordinal: number
          readonly sourceMessageIds: string[]
        }
      >()
      let ordinal = 0
      for (const entry of entries) {
        for (const part of entry.parts) {
          for (const assetId of messagePartAssetIds(part)) {
            ordinal += 1
            if (!this.#assets.canAccessAsset(assetId, channelId)) {
              skippedAssetIds.push(assetId)
              continue
            }
            const asset = this.#assets.getAssetById(assetId)
            if (!asset?.mediaType.startsWith('image/')) {
              skippedAssetIds.push(assetId)
              continue
            }
            const previous = byDigest.get(asset.contentDigest)
            byDigest.set(asset.contentDigest, {
              asset,
              occurredAt: entry.occurredAt,
              ordinal,
              sourceMessageIds: [...(previous?.sourceMessageIds ?? []), String(entry.sourceId)],
            })
          }
        }
      }
      const visible = collectVisibleImageDigests(agent, this.#assets)
      const candidates = [...byDigest.entries()]
        .filter(([digest]) => !visible.has(digest))
        .sort((left, right) => right[1].occurredAt - left[1].occurredAt || right[1].ordinal - left[1].ordinal)
      const selected = candidates
        .slice(0, policy.maxImages)
        .sort((left, right) => left[1].occurredAt - right[1].occurredAt || left[1].ordinal - right[1].ordinal)
      const prepared: Array<{
        readonly assetId: string
        readonly contentDigest: string
        readonly sourceMessageIds: readonly string[]
        readonly attachment: ImageAttachmentRef
      }> = []
      for (const [contentDigest, candidate] of selected) {
        try {
          const attachment = await requireNekroAssetAttachmentStore(this.#context.attachments).refForAsset(
            candidate.asset,
            undefined,
            revision.imagePolicy.history.detail,
          )
          await this.#context.attachments.readImage(attachment)
          prepared.push({
            assetId: candidate.asset.id,
            contentDigest,
            sourceMessageIds: candidate.sourceMessageIds,
            attachment,
          })
        } catch {
          skippedAssetIds.push(candidate.asset.id)
        }
      }
      const makeRestoreMessage = (assetsToRestore: typeof prepared): UserMessage => {
        const sourceMessageIds = [...new Set(assetsToRestore.flatMap((asset) => asset.sourceMessageIds))]
        const blocks: ContentBlock[] = [
          {
            type: 'text',
            text: '〔之前聊天里的图片〕重新附上方便你回看，不是新消息。',
          },
        ]
        for (const asset of assetsToRestore) {
          blocks.push({
            type: 'text',
            text: `恢复图片 ${asset.assetId}；来源消息：${asset.sourceMessageIds.join('、')}。`,
          })
          blocks.push({ type: 'image', attachment: asset.attachment })
        }
        return freezeMessage({
          id: MessageId(`nxt-visual-${compactionId}`),
          role: 'user',
          content: blocks,
          source: {
            kind: 'nekro-nxt-visual-restore',
            compactionId,
            policyVersion: 1,
            sourceMessageIds,
            assets: assetsToRestore.map(({ assetId, contentDigest, sourceMessageIds }) => ({
              assetId,
              contentDigest,
              sourceMessageIds,
            })),
          },
        }) satisfies UserMessage
      }
      const restoredAssets = [...prepared]
      if (restoredAssets.length > 0) {
        const modelInfo = await this.#context.llm.resolveModelInfo(revision.model.provider, revision.model.model)
        const contextWindow = modelInfo.context?.contextWindow
        const compaction = this.#context.compaction
        if (contextWindow !== undefined && compaction instanceof NekroNxtCompactionEngine) {
          // Restored images stop a retained tail below the threshold; filling up to it would make the very next
          // turn compact again, with only images left to compact.
          const limitTokens = roomyTarget(
            compaction.budgetFor(
              revision.model.provider,
              revision.model.model,
              contextWindow,
              compaction.thresholdFor(agent, contextWindow),
            ),
          )
          // The meter prices an image as its small reference and keeps counting compacted images at their real size
          // until the provider answers again, so both are corrected with the price learned before compaction.
          const before = compaction.imagesBefore(agent.session) ?? { perImage: FALLBACK_IMAGE_TOKENS, visible: 0 }
          const removed = Math.max(0, before.visible - visibleImageCount(agent.session))
          const currentTokens = this.#context.tokenMeter.measure(agent.session).totalTokens - removed * before.perImage
          while (
            restoredAssets.length > 0 &&
            currentTokens +
              this.#context.tokenMeter.estimateMessage(makeRestoreMessage(restoredAssets)) +
              restoredAssets.length * before.perImage >
              limitTokens
          ) {
            const omitted = restoredAssets.shift()
            if (omitted) skippedAssetIds.push(omitted.assetId)
          }
        }
      }
      if (restoredAssets.length > 0) {
        const message = makeRestoreMessage(restoredAssets)
        agent.session.append('user/message', message, { surfaceOp: 'append' })
      }
      agent.session.append('nekro-nxt/image-restoration', {
        compactionId,
        candidateCount: candidates.length,
        restoredAssetIds: restoredAssets.map(({ assetId }) => assetId),
        skippedAssetIds,
      })
      await this.#context.sessions.flush(agent.session)
    } catch (error) {
      agent.session.append('nekro-nxt/image-restoration', {
        compactionId,
        candidateCount: 0,
        restoredAssetIds: [],
        skippedAssetIds,
        error: error instanceof Error ? error.message : String(error),
      })
      await this.#context.sessions.flush(agent.session)
    }
  }

  async projectMessageParts(
    sessionId: SessionId,
    channelId: ChannelId,
    parts: readonly MessagePart[],
    visibleDigests: Set<string>,
    imageStats?: ImageProjectionStats,
    expandQuotes = true,
    pictures?: ReadonlySet<AssetId>,
  ): Promise<ContentBlock[]> {
    const blocks: ContentBlock[] = []
    const attachImage = async (assetId: AssetId, alt?: string): Promise<void> => {
      if (!this.#assets.canAccessAsset(assetId, channelId)) {
        if (imageStats) imageStats.skippedCount += 1
        blocks.push({ type: 'text', text: `图片资源 ${assetId} 当前不可访问。` })
        return
      }
      const asset = this.#assets.getAssetById(assetId)
      if (!asset) {
        if (imageStats) imageStats.skippedCount += 1
        blocks.push({ type: 'text', text: `图片资源 ${assetId} 的元数据不可用。` })
        return
      }
      if (!asset.mediaType.startsWith('image/')) {
        if (imageStats) imageStats.skippedCount += 1
        blocks.push({ type: 'text', text: `资源 ${assetId} 不是可注入的图片。` })
        return
      }
      if (imageStats) imageStats.imageCount += 1
      if (this.#sessions.get(sessionId)?.imageInput) {
        if (pictures !== undefined && !pictures.has(assetId)) {
          if (imageStats) imageStats.deferredCount = (imageStats.deferredCount ?? 0) + 1
          blocks.push({ type: 'text', text: '（这张没直接给你看，要看用 asset_inspect_images）' })
          return
        }
        if (visibleDigests.has(asset.contentDigest)) {
          if (imageStats) imageStats.duplicateCount += 1
          blocks.push({
            type: 'text',
            text: `[图片 ${assetId}，和前面的一张相同]`,
          })
          return
        }
        const detail = this.#sessions.get(String(sessionId))?.revision?.imagePolicy.history.detail ?? 'auto'
        const attachment = await requireNekroAssetAttachmentStore(this.#context.attachments).projectImage(
          asset,
          alt,
          detail,
        )
        if ('type' in attachment) {
          if (imageStats) imageStats.skippedCount++
          blocks.push(attachment)
          return
        }
        blocks.push({ type: 'image', attachment })
        visibleDigests.add(asset.contentDigest)
        if (imageStats) imageStats.injectedCount += 1
        return
      }
      blocks.push({
        type: 'text',
        text: `[图片 ${asset.id}]（你看不到图片本身，需要时用 asset_inspect_images）`,
      })
    }
    for (const part of parts) {
      switch (part.type) {
        case 'text':
          blocks.push({ type: 'text', text: part.text })
          break
        case 'mention': {
          blocks.push({
            type: 'text',
            text: `@${memberLabel(memberSummary(this.#history, part.memberId, this.#members))}`,
          })
          break
        }
        case 'image':
          blocks.push({
            type: 'text',
            text: `[${part.sticker ? '表情包' : '图片'} ${part.assetId}${part.alt ? `：${part.alt}` : ''}]`,
          })
          await attachImage(part.assetId, part.alt)
          break
        case 'file':
          blocks.push({
            type: 'text',
            text: `[文件 ${part.assetId}${part.name ? `：${part.name}` : ''}]（小的文本文件可以用 asset_read_text 读）`,
          })
          break
        case 'audio':
          blocks.push({ type: 'text', text: `[语音 ${part.assetId}]` })
          break
        case 'quote': {
          if (!expandQuotes) {
            blocks.push({ type: 'text', text: `[引用 ${part.messageId}]` })
            break
          }
          const quoted = this.#history.getChannelHistoryEntryByLogicalMessageId(channelId, part.messageId)
          if (quoted === undefined) {
            blocks.push({
              type: 'text',
              text: `[引用 ${part.messageId}，原消息找不到了]`,
            })
            break
          }
          blocks.push({
            type: 'text',
            text: `[引用 ${part.messageId}（${formatContextTime(quoted.occurredAt)}${historyEntrySenderDescription(this.#history, quoted, this.#members)}）：`,
          })
          blocks.push(
            ...(await this.projectMessageParts(sessionId, channelId, quoted.parts, visibleDigests, imageStats, false)),
          )
          break
        }
        case 'rich': {
          const context = richPartContextText(part)
          const label =
            part.kind === 'forward'
              ? '收到转发'
              : part.kind === 'quote-preview'
                ? '收到引用预览（来自平台的引用内容）'
                : '收到卡片'
          blocks.push({ type: 'text', text: `${label}：${context.includes('\n') ? `\n${context}` : context}` })
          for (const assetId of messagePartImageAssetIds(part)) {
            blocks.push({ type: 'text', text: `卡片图片资源 ${assetId}` })
            await attachImage(assetId)
          }
          break
        }
      }
    }
    return blocks
  }

  /**
   * `previousAt` is the receive time of the event projected just before this one in the same batch; a message on the
   * same day then states only its clock time.
   */
  async projectEvent(
    sessionId: SessionId,
    event: ChannelEventRecord,
    visibleDigests?: Set<string>,
    imageStats?: ImageProjectionStats,
    previousAt?: number,
    pictures?: ReadonlySet<AssetId>,
  ): Promise<ContentBlock[]> {
    const sender =
      event.senderMemberId === undefined ? undefined : memberSummary(this.#history, event.senderMemberId, this.#members)
    const senderDescription = isConsoleInput(event)
      ? CONSOLE_INPUT_HEADER
      : sender === undefined
        ? ''
        : ` ${memberLabel(sender)}`
    // A mention of the account already reads 「@你」 in place; the note covers platforms that @ without a mention part.
    const mentionsSelf = event.parts.some(
      (part) => part.type === 'mention' && this.#members?.describe(part.memberId).kind === 'self',
    )
    const mentionDescription = event.facts?.['mentionedBot'] === true && !mentionsSelf ? '（提到了你）' : ''
    const job = extensionJobHeader(event) ?? responseWaitHeader(event)
    const time = formatContextTime(event.receivedAt, previousAt)
    const blocks: ContentBlock[] = [
      {
        type: 'text',
        text: job ?? `[${time} · ${event.logicalMessageId}]${senderDescription}${mentionDescription}：`,
      },
    ]
    const seen =
      visibleDigests ??
      (() => {
        const agent = this.#context.agents.get(sessionId)
        return agent === undefined ? new Set<string>() : collectVisibleImageDigests(agent, this.#assets)
      })()
    blocks.push(
      ...(await this.projectMessageParts(sessionId, event.channelId, event.parts, seen, imageStats, true, pictures)),
    )
    return blocks
  }
}

import type {
  AdapterConnectionContext,
  AdapterConnectionRuntime,
  AdapterDeliveryReceipt,
  AdapterPhysicalPlan,
  AdapterOutboundCapabilities,
  AdapterRuntimeCapabilities,
  InboundCommitResult,
  PhysicalDeliveryRequest,
} from '@nekro-nxt/adapter-sdk'
import { AdapterOutboundPlanError, configSchema, defineAdapterConnection } from '@nekro-nxt/adapter-sdk'
import type {
  AssetId,
  ChannelId,
  ChannelMemberId,
  ConnectionId,
  JsonValue,
  LogicalMessageId,
  MessagePart,
} from '@nekro-nxt/contracts'
import { LogicalMessageIdSchema } from '@nekro-nxt/contracts'
import { z } from 'zod'
import { splitQQContentAtoms } from './inbound.js'
import { isQQTransportError } from './transport-error.js'
import { QQGroupInfoSync, type QQGroupInfoResult } from './group-info.js'
import { QQQuoteIndex } from './quote-index.js'

export * from './gateway.js'
export * from './http.js'
export * from './inbound.js'
export * from './runtime.js'
export * from './transport-error.js'
export * from './websocket.js'

export const QQ_OPENCLAW_ADAPTER_KEY = 'qq-openclaw'

export const QQOpenClawConnectionConfigurationSchema = z
  .object({
    appId: z.string().trim().min(1),
    proactiveSend: z.boolean().default(false),
    markdown: z.boolean().default(true),
    maxTextLength: z.number().int().positive().default(1800),
    maxTextBytes: z.number().int().positive().default(7200),
  })
  .strict()

export const QQOpenClawCredentialsSchema = z
  .object({
    clientSecret: z.string().trim().min(1),
  })
  .strict()

export const QQOpenClawConnectionInputSchema = QQOpenClawConnectionConfigurationSchema.extend({
  clientSecret: z.string().trim().min(1),
}).strict()

export type QQOpenClawConnectionInput = z.input<typeof QQOpenClawConnectionInputSchema>

export const QQOpenClawConfigSchema = QQOpenClawConnectionConfigurationSchema.extend({
  clientSecretCredentialRef: z.string().trim().min(1),
  maxAssetBytes: z
    .number()
    .int()
    .positive()
    .default(20 * 1024 * 1024),
  passiveReplyTtlMs: z
    .number()
    .int()
    .positive()
    .default(5 * 60 * 1000),
  passiveReplyLimit: z.number().int().positive().default(5),
}).strict()

export type QQOpenClawConfig = z.input<typeof QQOpenClawConfigSchema>
type QQResolvedOpenClawConfig = z.output<typeof QQOpenClawConfigSchema>

export const QQ_OPENCLAW_CONNECTION_DEFINITION = defineAdapterConnection({
  key: QQ_OPENCLAW_ADAPTER_KEY,
  displayName: 'QQ 官方机器人',
  description: '连接 QQ 官方机器人账号，支持收发群聊消息',
  provisioning: 'user-created',
  aliasEditable: true,
  channelDiscovery: 'adapter-observed',
  channelKinds: ['direct', 'group'],
  activities: [],
  features: {},
  diagnostics: { receive: true, send: true },
  configurationSchema: QQOpenClawConnectionConfigurationSchema,
  credentialsSchema: QQOpenClawCredentialsSchema,
  configSchema: configSchema.object({
    appId: configSchema.string('App ID', { required: true }),
    clientSecret: configSchema.secret('Client Secret', { required: true }),
    proactiveSend: configSchema.boolean('允许主动发送', { default: false }),
    markdown: configSchema.boolean('使用 Markdown', { default: true }),
    maxTextLength: configSchema.number('单条字符上限', { default: 1800, integer: true, min: 1, advanced: true }),
    maxTextBytes: configSchema.number('单条 UTF-8 字节上限', { default: 7200, integer: true, min: 1, advanced: true }),
  }),
  create: (configuration, credentials) => ({
    ...configuration,
    clientSecret: credentials.clientSecret,
  }),
})

export const QQ_OPENCLAW_CONFIG_SCHEMA = QQ_OPENCLAW_CONNECTION_DEFINITION.descriptor.configSchema
export const QQ_OPENCLAW_CONNECTION_DESCRIPTOR = QQ_OPENCLAW_CONNECTION_DEFINITION.descriptor

export const QQ_OPENCLAW_CAPABILITIES: AdapterOutboundCapabilities = {
  text: true,
  mentions: true,
  images: true,
  // Groups accept ordinary files (file_type 4) as well as images, video and voice.
  files: true,
  audio: true,
  replies: true,
  mixedContent: false,
  proactiveSend: true,
  maxTextLength: 1800,
}

export interface QQTarget {
  readonly kind: 'c2c' | 'group'
  readonly openId: string
}

export interface QQIdentityDirectory {
  resolveTarget(connectionId: ConnectionId, channelId: ChannelId): Promise<QQTarget | undefined>
  resolveMemberOpenId(
    connectionId: ConnectionId,
    channelId: ChannelId,
    memberId: ChannelMemberId,
  ): Promise<string | undefined>
  resolvePlatformMessageId(
    connectionId: ConnectionId,
    channelId: ChannelId,
    logicalMessageId: LogicalMessageId,
  ): Promise<string | undefined>
}

export interface QQAssetSource {
  read(
    assetId: AssetId,
    channelId: ChannelId,
  ): Promise<{
    readonly bytes: Uint8Array
    readonly mediaType: string
    readonly fileName?: string
  }>
}

export interface QQInboundAttachment {
  readonly url: string
  readonly fileName?: string
  readonly mediaType?: string
}

export type QQQuoteDiagnostic = {
  readonly reason: 'reference-field-missing' | 'platform-reference-unresolved' | 'reference-index-save-failed'
  readonly eventType?: QQNormalizedInboundMessage['eventType']
  readonly targetKind: QQTarget['kind']
}

export interface QQInboundBridge {
  ensureTarget(input: {
    readonly connectionId: ConnectionId
    readonly target: QQTarget
    readonly displayName?: string
    readonly observedAt: number
  }): Promise<ChannelId>
  ensureMember(input: {
    readonly connectionId: ConnectionId
    readonly channelId: ChannelId
    readonly openId: string
    readonly displayName?: string
    readonly observedAt: number
    /** This OpenID is the receiving bot itself in this channel. */
    readonly self?: boolean
  }): Promise<ChannelMemberId>
  /** Whether a member was earlier recognised as the receiving bot itself. */
  isSelfMember(channelId: ChannelId, memberId: ChannelMemberId): Promise<boolean>
  importAttachment(
    input: QQInboundAttachment & {
      readonly connectionId: ConnectionId
      readonly channelId: ChannelId
      readonly platformMessageId: string
      readonly receivedAt: number
      readonly attachmentIndex: number
      readonly signal: AbortSignal
    },
  ): Promise<{
    readonly assetId: AssetId
    readonly mediaType: string
    readonly fileName?: string
  }>
  resolveQuote(input: {
    readonly connectionId: ConnectionId
    readonly target: QQTarget
    readonly platformReference: string
  }): Promise<
    | {
        readonly messageId: LogicalMessageId
        readonly authoredByAgent: boolean
      }
    | undefined
  >
}

export interface QQNormalizedInboundMessage {
  readonly eventType: 'C2C_MESSAGE_CREATE' | 'GROUP_AT_MESSAGE_CREATE' | 'GROUP_MESSAGE_CREATE'
  readonly platformMessageId: string
  readonly referenceIndex?: string
  readonly quotePreview?: NonNullable<QQNormalizedInboundMessage['rich']>
  readonly target: QQTarget
  readonly targetDisplayName?: string
  readonly senderOpenId: string
  readonly senderDisplayName?: string
  readonly content?: string
  readonly rich?: {
    readonly kind: string
    readonly summary: string
    readonly title?: string
    readonly source?: string
    readonly targetUrl?: string
    readonly previewUrl?: string
    readonly items?: readonly {
      readonly sender?: string
      readonly text?: string
      readonly card?: {
        readonly kind: string
        readonly summary: string
        readonly title?: string
        readonly source?: string
        readonly targetUrl?: string
        readonly previewUrl?: string
      }
      readonly attachmentUrl?: string
      readonly attachmentName?: string
      readonly attachmentMediaType?: string
    }[]
    readonly extension?: Readonly<Record<string, string>>
  }
  readonly mentions?: readonly {
    readonly openId: string
    readonly displayName?: string
    readonly bot?: boolean
    /** QQ marked this mention as the receiving bot itself. */
    readonly self?: boolean
  }[]
  readonly attachments?: readonly QQInboundAttachment[]
  readonly platformReference?: string
  readonly quoteDiagnosticReason?: 'reference-field-missing'
  readonly platformSequence?: number
  readonly platformTimestamp: number
  readonly receivedAt?: number
  readonly replyExpiresAt?: number
  readonly remainingReplies?: number
}

export interface QQTransportReceipt {
  readonly platformMessageId: string
  readonly refIndex?: string
}

export interface QQOpenClawTransport {
  getGroupInfo?(groupId: string, signal: AbortSignal): Promise<QQGroupInfoResult>
  start(): Promise<void>
  stop(): Promise<void>
  sendText(input: {
    readonly target: QQTarget
    readonly markdown: boolean
    readonly content: string
    readonly replyMessageId?: string
    readonly referenceIndex?: string
    readonly messageSequence?: number
    readonly signal: AbortSignal
  }): Promise<QQTransportReceipt>
  upload(input: {
    readonly target: QQTarget
    readonly bytes: Uint8Array
    readonly mediaType: string
    readonly fileName?: string
    readonly signal: AbortSignal
  }): Promise<{ readonly fileInfo: string }>
  sendMedia(input: {
    readonly target: QQTarget
    readonly fileInfo: string
    readonly replyMessageId?: string
    readonly referenceIndex?: string
    readonly messageSequence?: number
    readonly signal: AbortSignal
  }): Promise<QQTransportReceipt>
}

type TextAtom = { readonly kind: 'text'; readonly value: string } | { readonly kind: 'mention'; readonly value: string }

const codePoints = (value: string): string[] => [...value]

const splitPlainText = (value: string, limit: number): string[] => {
  const points = codePoints(value)
  if (points.length <= limit) return value ? [value] : []
  const chunks: string[] = []
  for (let offset = 0; offset < points.length; offset += limit)
    chunks.push(points.slice(offset, offset + limit).join(''))
  return chunks
}

/** Split text while keeping Mention tokens atomic and closing/reopening fenced code blocks. */
export function splitQQMarkdownAtoms(atoms: readonly TextAtom[], limit: number): string[] {
  if (!Number.isSafeInteger(limit) || limit < 16) throw new TypeError('QQ Markdown limit must be at least 16.')
  const output: string[] = []
  let current = ''
  let fence = ''
  const flush = () => {
    if (!current) return
    output.push(fence ? `${current}\n\`\`\`` : current)
    current = fence ? `\`\`\`${fence}\n` : ''
  }
  const append = (token: string, atomic: boolean) => {
    if (atomic && codePoints(token).length > limit)
      throw new AdapterOutboundPlanError('length', 'QQ atomic Markdown token exceeds the limit.')
    for (const piece of atomic ? [token] : splitPlainText(token, Math.max(1, limit - codePoints(current).length))) {
      if (codePoints(current + piece).length > limit) flush()
      if (codePoints(piece).length > limit) {
        for (const nested of splitPlainText(piece, limit - (fence ? fence.length + 4 : 0))) {
          if (codePoints(current + nested).length > limit) flush()
          current += nested
          if (codePoints(current).length >= limit) flush()
        }
      } else current += piece
      const markers = piece.match(/```[^\n]*/g) ?? []
      for (const marker of markers) fence = fence ? '' : marker.slice(3).trim()
    }
  }
  const linkPattern = /\[[^\]\n]+\]\([^\s)]+\)|https?:\/\/[^\s]+/gu
  for (const atom of atoms) {
    if (atom.kind === 'mention') {
      append(atom.value, true)
      continue
    }
    let offset = 0
    for (const match of atom.value.matchAll(linkPattern)) {
      const index = match.index
      if (index > offset) append(atom.value.slice(offset, index), false)
      append(match[0], true)
      offset = index + match[0].length
    }
    if (offset < atom.value.length) append(atom.value.slice(offset), false)
  }
  flush()
  return output.filter(Boolean)
}

export class QQReplyBudget {
  readonly #entries = new Map<
    string,
    { channelId?: ChannelId; expiresAt: number; remaining: number; nextSequence: number; reservations: Set<number> }
  >()

  observe(messageId: string, expiresAt: number, remaining: number, channelId?: ChannelId): void {
    const existing = this.#entries.get(messageId)
    if (existing) {
      existing.expiresAt = Math.max(existing.expiresAt, expiresAt)
      existing.remaining = Math.min(existing.remaining, remaining)
      return
    }
    this.#entries.set(messageId, {
      ...(channelId === undefined ? {} : { channelId }),
      expiresAt,
      remaining,
      nextSequence: 1,
      reservations: new Set(),
    })
  }

  reserve(
    messageId: string | undefined,
    now: number,
  ): { readonly messageId: string; readonly sequence: number } | undefined {
    if (!messageId) return undefined
    const entry = this.#entries.get(messageId)
    if (!entry || entry.expiresAt <= now || entry.remaining - entry.reservations.size <= 0) return undefined
    const sequence = entry.nextSequence
    entry.nextSequence += 1
    entry.reservations.add(sequence)
    return { messageId, sequence }
  }

  commit(reservation: { readonly messageId: string; readonly sequence: number }): void {
    const entry = this.#entries.get(reservation.messageId)
    if (!entry?.reservations.delete(reservation.sequence)) return
    entry.remaining = Math.max(0, entry.remaining - 1)
  }

  release(reservation: { readonly messageId: string; readonly sequence: number }): void {
    this.#entries.get(reservation.messageId)?.reservations.delete(reservation.sequence)
  }

  select(channelId: ChannelId, preferred: string | undefined, now: number, count: number): string | undefined {
    for (const [id, entry] of this.#entries) if (entry.expiresAt <= now) this.#entries.delete(id)
    if (preferred) {
      const entry = this.#entries.get(preferred)
      if (
        entry &&
        (entry.channelId === undefined || entry.channelId === channelId) &&
        this.available(preferred, now) >= count
      )
        return preferred
    }
    return [...this.#entries]
      .reverse()
      .find(([id, entry]) => entry.channelId === channelId && this.available(id, now) >= count)?.[0]
  }

  available(messageId: string, now: number): number {
    const entry = this.#entries.get(messageId)
    return !entry || entry.expiresAt <= now ? 0 : Math.max(0, entry.remaining - entry.reservations.size)
  }
}

export class QQOpenClawConnection implements AdapterConnectionRuntime {
  readonly capabilities: AdapterRuntimeCapabilities
  readonly #context: AdapterConnectionContext
  readonly #config: QQResolvedOpenClawConfig
  readonly #directory: QQIdentityDirectory
  readonly #assets: QQAssetSource
  readonly #inbound: QQInboundBridge | undefined
  readonly #onQuoteDiagnostic: ((diagnostic: QQQuoteDiagnostic) => void) | undefined
  readonly #transport: QQOpenClawTransport
  readonly #replyBudget = new QQReplyBudget()
  readonly #quotes: QQQuoteIndex
  readonly #groupInfo: QQGroupInfoSync | undefined
  #running = false

  constructor(
    context: AdapterConnectionContext,
    config: QQOpenClawConfig,
    dependencies: {
      readonly directory: QQIdentityDirectory
      readonly assets: QQAssetSource
      readonly transport: QQOpenClawTransport
      readonly inbound?: QQInboundBridge
      readonly onQuoteDiagnostic?: (diagnostic: QQQuoteDiagnostic) => void
    },
  ) {
    this.#context = context
    this.#config = QQOpenClawConfigSchema.parse(config)
    this.#quotes = new QQQuoteIndex(this.#config.appId, context.state)
    this.#directory = dependencies.directory
    this.#assets = dependencies.assets
    this.#inbound = dependencies.inbound
    this.#onQuoteDiagnostic = dependencies.onQuoteDiagnostic
    this.#transport = dependencies.transport
    this.#groupInfo =
      context.channels && context.state && dependencies.transport.getGroupInfo
        ? new QQGroupInfoSync(
            { channels: context.channels, state: context.state, now: context.now },
            dependencies.transport.getGroupInfo.bind(dependencies.transport),
          )
        : undefined
    this.capabilities = {
      outbound: {
        ...QQ_OPENCLAW_CAPABILITIES,
        proactiveSend: this.#config.proactiveSend,
        markdown: this.#config.markdown,
        maxTextLength: this.#config.maxTextLength,
        maxAssetBytes: this.#config.maxAssetBytes,
      },
      activities: {},
    }
  }

  start = async (): Promise<void> => {
    if (this.#running) throw new Error('QQ OpenClaw Connection is already running.')
    await this.#transport.start()
    this.#running = true
    this.#groupInfo?.start()
  }

  stop = async (): Promise<void> => {
    this.#running = false
    await this.#groupInfo?.stop()
    await this.#transport.stop()
  }

  async planOutbound(input: {
    readonly connectionId: ConnectionId
    readonly channelId: ChannelId
    readonly parts: readonly MessagePart[]
    readonly replyTo?: string
  }): Promise<readonly AdapterPhysicalPlan[]> {
    const replyTargets = new Set<string>()
    if (input.replyTo) replyTargets.add(input.replyTo)
    for (const part of input.parts) if (part.type === 'quote') replyTargets.add(part.messageId)
    if (replyTargets.size > 1)
      throw new AdapterOutboundPlanError('quote', 'QQ PhysicalDelivery cannot reference multiple quoted messages.')
    const [logicalReplyTarget] = replyTargets
    const replyPlatformMessageId = logicalReplyTarget
      ? await this.#directory.resolvePlatformMessageId(
          input.connectionId,
          input.channelId,
          LogicalMessageIdSchema.parse(logicalReplyTarget),
        )
      : undefined
    if (logicalReplyTarget && !replyPlatformMessageId) {
      throw new AdapterOutboundPlanError('quote', `QQ quoted message is unknown in this Channel: ${logicalReplyTarget}`)
    }
    const groups: MessagePart[][] = []
    let text: TextAtom[] = []
    const flush = (): void => {
      for (const chunk of splitQQMarkdownAtoms(text, this.#config.maxTextLength)) {
        groups.push([{ type: 'text', text: chunk }])
      }
      text = []
    }
    for (const part of input.parts) {
      if (part.type === 'text') text.push({ kind: 'text', value: part.text })
      else if (part.type === 'mention') {
        const openId = await this.#directory.resolveMemberOpenId(input.connectionId, input.channelId, part.memberId)
        if (!openId)
          throw new AdapterOutboundPlanError('mention', `QQ member is unknown in this Connection: ${part.memberId}`)
        text.push({ kind: 'mention', value: `<@${openId}>` })
      } else if (part.type === 'quote') {
        continue
      } else {
        flush()
        groups.push([part])
      }
    }
    flush()
    if (groups.length === 0)
      throw new AdapterOutboundPlanError('quote', 'QQ quoted delivery requires content in addition to the quote.')
    for (const parts of groups) {
      for (const part of parts) {
        if (part.type === 'text' && Buffer.byteLength(part.text, 'utf8') > this.#config.maxTextBytes) {
          throw new AdapterOutboundPlanError('length', 'QQ planned text exceeds the configured UTF-8 byte limit.')
        }
      }
    }
    const referenceIndex =
      replyPlatformMessageId === undefined
        ? undefined
        : await this.#quotes.refIndex(input.channelId, replyPlatformMessageId)
    if (replyPlatformMessageId !== undefined && referenceIndex === undefined) {
      throw new AdapterOutboundPlanError('quote', '这条消息的 QQ 引用信息不可用，请取消引用后发送。')
    }
    const passiveMessageId = this.#replyBudget.select(
      input.channelId,
      replyPlatformMessageId,
      this.#context.now(),
      groups.length,
    )
    if (
      replyPlatformMessageId === undefined &&
      passiveMessageId === undefined &&
      this.#replyBudget.select(input.channelId, undefined, this.#context.now(), 1) === undefined
    )
      return groups.map((parts) => ({ parts }))
    const replyMode = passiveMessageId === undefined ? 'proactive' : 'passive'
    if (replyMode === 'proactive' && !this.#config.proactiveSend) {
      throw new AdapterOutboundPlanError(
        'reply-budget',
        'QQ passive reply quota cannot cover the complete PhysicalDelivery group.',
      )
    }
    const adapterContext = {
      replyMode,
      ...(passiveMessageId === undefined ? {} : { replyPlatformMessageId: passiveMessageId }),
      ...(referenceIndex === undefined ? {} : { referenceIndex }),
    } satisfies JsonValue
    return groups.map((parts) => ({ parts, adapterContext }))
  }

  observeReplyContext(
    messageId: string,
    input: { readonly expiresAt?: number; readonly remainingReplies?: number; readonly channelId?: ChannelId },
  ): void {
    this.#replyBudget.observe(
      messageId,
      input.expiresAt ?? this.#context.now() + this.#config.passiveReplyTtlMs,
      input.remainingReplies ?? this.#config.passiveReplyLimit,
      input.channelId,
    )
  }

  async resolveDiagnosticTarget(channelId: ChannelId): Promise<QQTarget> {
    const target = await this.#directory.resolveTarget(this.#context.connectionId, channelId)
    if (!target) throw new Error('QQ diagnostic target is unknown for this Channel.')
    return target
  }

  sendDiagnosticText(target: QQTarget, content: string, signal: AbortSignal): Promise<QQTransportReceipt> {
    if (!this.#running) return Promise.reject(new Error('QQ OpenClaw Connection is not running.'))
    return this.#transport.sendText({ target, markdown: false, content, signal })
  }

  async receive(
    message: QQNormalizedInboundMessage,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<InboundCommitResult> {
    if (!this.#running) throw new Error('QQ OpenClaw Connection is not running.')
    const inbound = this.#inbound
    if (!inbound) throw new Error('QQ inbound bridge is not configured.')
    if (!message.platformMessageId.trim()) throw new Error('QQ inbound message ID is required.')
    const receivedAt = message.receivedAt ?? this.#context.now()
    const channelId = await inbound.ensureTarget({
      connectionId: this.#context.connectionId,
      target: message.target,
      ...(message.targetDisplayName === undefined ? {} : { displayName: message.targetDisplayName }),
      observedAt: receivedAt,
    })
    const senderMemberId = await inbound.ensureMember({
      connectionId: this.#context.connectionId,
      channelId,
      openId: message.senderOpenId,
      ...(message.senderDisplayName === undefined ? {} : { displayName: message.senderDisplayName }),
      observedAt: receivedAt,
    })
    if (message.quoteDiagnosticReason !== undefined) {
      this.#onQuoteDiagnostic?.({
        reason: message.quoteDiagnosticReason,
        eventType: message.eventType,
        targetKind: message.target.kind,
      })
    }
    const parts: MessagePart[] = []
    const assetOccurrences: { readonly partIndex: number; readonly assetId: AssetId }[] = []
    let replyToBot = false
    // An @-event proves the bot itself was mentioned, and a private chat has no other bot, so there the only bot mention
    // is this bot; QQ may also say so outright. Any other bot mention counts only once its OpenID is known to be this bot.
    let mentionedBot = message.eventType === 'GROUP_AT_MESSAGE_CREATE'
    const atoms = splitQQContentAtoms(message.content, message.mentions ?? [])
    const botOpenIds = new Set(atoms.flatMap((atom) => (atom.kind === 'mention' && atom.bot ? [atom.openId] : [])))
    const selfOpenId =
      atoms.flatMap((atom) => (atom.kind === 'mention' && atom.self ? [atom.openId] : []))[0] ??
      ((message.eventType === 'GROUP_AT_MESSAGE_CREATE' || message.eventType === 'C2C_MESSAGE_CREATE') &&
      botOpenIds.size === 1
        ? [...botOpenIds][0]
        : undefined)
    for (const atom of atoms) {
      if (atom.kind === 'text') {
        if (atom.value) parts.push({ type: 'text', text: atom.value })
        continue
      }
      const memberId = await inbound.ensureMember({
        connectionId: this.#context.connectionId,
        channelId,
        openId: atom.openId,
        ...(atom.displayName === undefined ? {} : { displayName: atom.displayName }),
        observedAt: receivedAt,
        ...(atom.openId === selfOpenId ? { self: true } : {}),
      })
      if (
        atom.bot &&
        !mentionedBot &&
        (atom.openId === selfOpenId || (await inbound.isSelfMember(channelId, memberId)))
      )
        mentionedBot = true
      parts.push({ type: 'mention', memberId })
    }
    const quote = message.platformReference
      ? await inbound.resolveQuote({
          connectionId: this.#context.connectionId,
          target: message.target,
          platformReference:
            (await this.#quotes.messageId(channelId, message.platformReference)) ?? message.platformReference,
        })
      : undefined
    const unresolvedPreview =
      !quote && (message.platformReference || message.quoteDiagnosticReason || message.quotePreview)
        ? (message.quotePreview ?? {
            kind: 'quote-preview',
            title: '引用消息',
            summary: '原消息未记录，平台未提供引用内容。',
          })
        : undefined
    let nextAttachmentIndex = (message.attachments?.length ?? 0) + 1_000
    for (const rich of [message.rich, unresolvedPreview]) {
      if (!rich) continue
      let previewAssetId: AssetId | undefined
      const importUrl = async (url: string, fileName: string | undefined, mediaType: string | undefined) => {
        try {
          const imported = await inbound.importAttachment({
            url,
            ...(fileName === undefined ? {} : { fileName }),
            ...(mediaType === undefined ? {} : { mediaType }),
            connectionId: this.#context.connectionId,
            channelId,
            platformMessageId: message.platformMessageId,
            receivedAt,
            attachmentIndex: nextAttachmentIndex,
            signal,
          })
          nextAttachmentIndex += 1
          return imported
        } catch {
          return undefined
        }
      }
      if (rich.previewUrl) {
        const imported = await importUrl(rich.previewUrl, 'preview', 'image/jpeg')
        previewAssetId = imported?.assetId
      }
      const richPartIndex = parts.length
      if (previewAssetId) assetOccurrences.push({ partIndex: richPartIndex, assetId: previewAssetId })
      const items = []
      for (const item of rich.items ?? []) {
        let cardPreviewId: AssetId | undefined
        if (item.card?.previewUrl) {
          const imported = await importUrl(item.card.previewUrl, 'card-preview', 'image/jpeg')
          cardPreviewId = imported?.assetId
          if (cardPreviewId) assetOccurrences.push({ partIndex: richPartIndex, assetId: cardPreviewId })
        }
        let attachment:
          { readonly assetId: AssetId; readonly mediaType: string; readonly fileName?: string } | undefined
        if (item.attachmentUrl) {
          const imported = await importUrl(item.attachmentUrl, item.attachmentName, item.attachmentMediaType)
          attachment = imported
          if (attachment) assetOccurrences.push({ partIndex: richPartIndex, assetId: attachment.assetId })
        }
        items.push({
          ...(item.sender === undefined ? {} : { sender: item.sender }),
          ...(item.text === undefined ? {} : { text: item.text }),
          ...(item.card === undefined
            ? {}
            : {
                card: {
                  kind: item.card.kind,
                  summary: item.card.summary,
                  ...(item.card.title === undefined ? {} : { title: item.card.title }),
                  ...(item.card.source === undefined ? {} : { source: item.card.source }),
                  ...(item.card.targetUrl === undefined ? {} : { targetUrl: item.card.targetUrl }),
                  ...(cardPreviewId === undefined ? {} : { previewAssetId: cardPreviewId }),
                },
              }),
          ...(attachment === undefined
            ? item.attachmentUrl
              ? { text: [item.text, '附件未能读取'].filter(Boolean).join('\n') }
              : {}
            : attachment.mediaType.startsWith('image/')
              ? {
                  imageAssetId: attachment.assetId,
                  ...(attachment.fileName === undefined ? {} : { imageName: attachment.fileName }),
                }
              : attachment.mediaType.startsWith('audio/')
                ? { audioAssetId: attachment.assetId }
                : {
                    fileAssetId: attachment.assetId,
                    fileMediaType: attachment.mediaType,
                    ...(attachment.fileName === undefined ? {} : { fileName: attachment.fileName }),
                  }),
        })
      }
      const extension = items.length > 0 ? { items } : rich.extension === undefined ? undefined : { ...rich.extension }
      parts.push({
        type: 'rich',
        adapterKey: QQ_OPENCLAW_ADAPTER_KEY,
        kind: rich.kind,
        summary: rich.summary,
        ...(rich.title === undefined ? {} : { title: rich.title }),
        ...(rich.source === undefined ? {} : { source: rich.source }),
        ...(rich.targetUrl === undefined ? {} : { targetUrl: rich.targetUrl }),
        ...(previewAssetId === undefined ? {} : { previewAssetId }),
        ...(extension === undefined ? {} : { extension }),
      })
    }
    for (const [attachmentIndex, attachment] of (message.attachments ?? []).entries()) {
      // One attachment that cannot be read leaves a note where it stood; the text beside it still arrives.
      let imported: { readonly assetId: AssetId; readonly mediaType: string; readonly fileName?: string } | undefined
      try {
        imported = await inbound.importAttachment({
          ...attachment,
          connectionId: this.#context.connectionId,
          channelId,
          platformMessageId: message.platformMessageId,
          receivedAt,
          attachmentIndex,
          signal,
        })
      } catch {
        signal.throwIfAborted()
        imported = undefined
      }
      if (imported === undefined) {
        parts.push({ type: 'text', text: '附件未能读取。' })
        continue
      }
      assetOccurrences.push({ partIndex: parts.length, assetId: imported.assetId })
      if (imported.mediaType.startsWith('image/')) {
        parts.push({
          type: 'image',
          assetId: imported.assetId,
          ...(imported.fileName === undefined ? {} : { alt: imported.fileName }),
        })
      } else if (imported.mediaType.startsWith('audio/')) {
        parts.push({ type: 'audio', assetId: imported.assetId })
      } else {
        parts.push({
          type: 'file',
          assetId: imported.assetId,
          ...(imported.fileName === undefined ? {} : { name: imported.fileName }),
        })
      }
    }
    if (message.platformReference) {
      if (quote) {
        parts.push({ type: 'quote', messageId: quote.messageId })
        replyToBot = quote.authoredByAgent
      } else {
        this.#onQuoteDiagnostic?.({
          reason: 'platform-reference-unresolved',
          eventType: message.eventType,
          targetKind: message.target.kind,
        })
      }
    }
    if (parts.length === 0) {
      parts.push({
        type: 'text',
        text: mentionedBot ? '（未包含其他可显示内容）' : '该消息包含暂不支持显示的内容。',
      })
    }
    this.observeReplyContext(message.platformMessageId, {
      channelId,
      // QQ counts the passive reply window from when the message was sent; a message delivered again after a
      // reconnect can already be past it although it only just arrived here.
      expiresAt:
        message.replyExpiresAt ??
        Math.min(message.platformTimestamp, this.#context.now()) + this.#config.passiveReplyTtlMs,
      ...(message.remainingReplies === undefined ? {} : { remainingReplies: message.remainingReplies }),
    })
    // Admission can start responding during the commit callback; indexes must already be available then.
    if (message.referenceIndex)
      await this.#quotes.remember(channelId, message.platformMessageId, message.referenceIndex)
    const commit = await this.#context.acceptChannelInbound({
      connectionId: this.#context.connectionId,
      channelId,
      adapterKey: QQ_OPENCLAW_ADAPTER_KEY,
      platformEventId: `${message.eventType}:${message.platformMessageId}`,
      platformMessageId: message.platformMessageId,
      kind: 'message-created',
      senderMemberId,
      parts,
      ...(message.platformSequence === undefined ? {} : { platformSequence: message.platformSequence }),
      platformTimestamp: message.platformTimestamp,
      receivedAt,
      dedupeKey: `qq-openclaw:${message.eventType}:${message.platformMessageId}`,
      facts: {
        mentionedBot,
        replyToBot,
        targetKind: message.target.kind,
      },
      ...(assetOccurrences.length === 0 ? {} : { assetOccurrences }),
    })
    if (message.target.kind === 'group') this.#groupInfo?.schedule(message.target.openId, channelId)
    return commit
  }

  async deliver(request: PhysicalDeliveryRequest, signal: AbortSignal): Promise<AdapterDeliveryReceipt> {
    if (!this.#running) throw new Error('QQ OpenClaw Connection is not running.')
    if (request.connectionId !== this.#context.connectionId) {
      return { status: 'failed', failure: { kind: 'invalid', message: 'Delivery targets another Connection.' } }
    }
    const target = await this.#directory.resolveTarget(request.connectionId, request.channelId)
    if (!target) return { status: 'failed', failure: { kind: 'invalid', message: 'QQ Channel target is unknown.' } }
    const adapterContext =
      typeof request.adapterContext === 'object' &&
      request.adapterContext !== null &&
      !Array.isArray(request.adapterContext)
        ? request.adapterContext
        : undefined
    const plannedReply = adapterContext?.['replyPlatformMessageId']
    const plannedReplyMode = adapterContext?.['replyMode']
    const replyMessageId = typeof plannedReply === 'string' ? plannedReply : request.replyTo
    const referenceIndex = adapterContext?.['referenceIndex']
    const passiveId = this.#replyBudget.select(request.channelId, replyMessageId, this.#context.now(), 1)
    const passive =
      plannedReplyMode === 'proactive' ? undefined : this.#replyBudget.reserve(passiveId, this.#context.now())
    if (!passive && (plannedReplyMode === 'passive' || !this.#config.proactiveSend)) {
      return { status: 'failed', failure: { kind: 'permanent', message: '被动回复上下文不可用，且主动发送未启用。' } }
    }
    try {
      const receipt = await this.#deliverParts(
        request,
        target,
        passive,
        typeof referenceIndex === 'string' ? referenceIndex : undefined,
        signal,
      )
      if (receipt.refIndex) {
        try {
          await this.#quotes.remember(request.channelId, receipt.platformMessageId, receipt.refIndex)
        } catch {
          this.#onQuoteDiagnostic?.({ reason: 'reference-index-save-failed', targetKind: target.kind })
        }
      }
      if (passive) this.#replyBudget.commit(passive)
      return { status: 'sent', platformMessageId: receipt.platformMessageId }
    } catch (error) {
      if (isQQTransportError(error)) {
        if (passive) {
          if (error.kind === 'unknown') this.#replyBudget.commit(passive)
          else this.#replyBudget.release(passive)
        }
        if (error.kind === 'unknown') return { status: 'unknown', message: error.message }
        return {
          status: 'failed',
          failure: {
            kind: error.kind,
            message: error.message,
            ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
          },
        }
      }
      if (signal.aborted) {
        if (passive) this.#replyBudget.commit(passive)
        return { status: 'unknown', message: 'QQ request may have been submitted before cancellation.' }
      }
      if (passive) this.#replyBudget.release(passive)
      return {
        status: 'failed',
        failure: { kind: 'transient', message: error instanceof Error ? error.message : String(error) },
      }
    }
  }

  async #deliverParts(
    request: PhysicalDeliveryRequest,
    target: QQTarget,
    passive: { readonly messageId: string; readonly sequence: number } | undefined,
    referenceIndex: string | undefined,
    signal: AbortSignal,
  ): Promise<QQTransportReceipt> {
    if (request.parts.every((part) => part.type === 'text' || part.type === 'mention')) {
      const atoms: TextAtom[] = []
      for (const part of request.parts) {
        if (part.type === 'text') atoms.push({ kind: 'text', value: part.text })
        else if (part.type === 'mention') {
          const openId = await this.#directory.resolveMemberOpenId(
            request.connectionId,
            request.channelId,
            part.memberId,
          )
          if (!openId) throw new Error(`QQ member is unknown in this Connection: ${part.memberId}`)
          atoms.push({ kind: 'mention', value: `<@${openId}>` })
        }
      }
      const chunks = splitQQMarkdownAtoms(atoms, this.#config.maxTextLength)
      if (chunks.length !== 1) throw new Error('QQ PhysicalDelivery requires planner splitting before send.')
      if (Buffer.byteLength(chunks[0] ?? '', 'utf8') > this.#config.maxTextBytes) {
        throw new Error('QQ PhysicalDelivery exceeds the configured UTF-8 byte limit.')
      }
      return this.#transport.sendText({
        target,
        markdown: this.#config.markdown,
        content: chunks[0] ?? '',
        ...(passive === undefined ? {} : { replyMessageId: passive.messageId, messageSequence: passive.sequence }),
        ...(referenceIndex === undefined ? {} : { referenceIndex }),
        signal,
      })
    }
    if (request.parts.length !== 1) throw new Error('QQ media PhysicalDelivery must contain exactly one part.')
    const part = request.parts[0]!
    if (part.type !== 'image' && part.type !== 'file' && part.type !== 'audio') {
      throw new Error(`QQ cannot deliver this physical part: ${part.type}`)
    }
    const source = await this.#assets.read(part.assetId, request.channelId)
    if (source.bytes.byteLength > this.#config.maxAssetBytes)
      throw new Error('QQ media exceeds the configured size limit.')
    const fileName = part.type === 'file' ? (part.name ?? source.fileName) : source.fileName
    const uploaded = await this.#transport.upload({
      target,
      bytes: source.bytes,
      mediaType: source.mediaType,
      ...(fileName === undefined ? {} : { fileName }),
      signal,
    })
    return this.#transport.sendMedia({
      target,
      fileInfo: uploaded.fileInfo,
      ...(passive === undefined ? {} : { replyMessageId: passive.messageId, messageSequence: passive.sequence }),
      ...(referenceIndex === undefined ? {} : { referenceIndex }),
      signal,
    })
  }
}

export { createQQOpenClawHostContribution } from './host-contribution.js'

import type {
  AdapterConnectionHostContext,
  AdapterConnectionInteractions,
  AdapterConnectionRuntime,
  AdapterDeliveryReceipt,
  AdapterInteractionOutcome,
  AdapterPhysicalPlan,
  AdapterRuntimeCapabilities,
  PhysicalDeliveryRequest,
} from '@nekro-nxt/adapter-sdk'
import { redactAdapterDiagnosticText } from '@nekro-nxt/adapter-sdk'
import type { AssetId, ChannelId, ChannelMemberId, JsonValue, MessagePart } from '@nekro-nxt/contracts'
import {
  ChannelMemberIdSchema,
  LogicalMessageIdSchema,
  messagePartAssetIds,
  parseJsonValue,
} from '@nekro-nxt/contracts'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  ONEBOT_11_ADAPTER_KEY,
  ONEBOT_11_CAPABILITIES,
  ONEBOT_11_CONNECTION_DEFINITION,
  ONEBOT_11_MAX_FILE_BYTES,
  type OneBot11RuntimeConfig,
} from './definition.js'
import {
  OneBotActionError,
  OneBotWebSocketClient,
  oneBotObject,
  oneBotStringId,
  type OneBotObject,
} from './transport.js'

const MAX_ASSET_BYTES = 20 * 1024 * 1024
const FEEDBACK_EMOJI_ID = '212'
const FORWARD_NODE_LIMIT = 50
const FORWARD_JSON_LIMIT = 64 * 1024
// Match the host's per-message image admission bound; nested records share the allowance.
const FORWARD_MEDIA_LIMIT = 20

export interface OneBot11RuntimeOptions {
  readonly context: AdapterConnectionHostContext
  readonly config: OneBot11RuntimeConfig
  readonly transport?: {
    readonly requestTimeoutMs?: number
    readonly reconnectDelaysMs?: readonly number[]
  }
}

type Segment = { readonly type: string; readonly data: OneBotObject }
type ForwardBudget = {
  remaining: number
  images: number
  bytes: number
  full: boolean
  truncated: boolean
}

const textValue = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const numberValue = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value)
    ? value
    : typeof value === 'string' && value.trim()
      ? Number(value)
      : undefined

/**
 * Whether the protocol endpoint reported the picture as a sticker: a market face, `sub_type` 1 or a summary such as
 * 「[动画表情]」. Stickers dragged in from a desktop client arrive as ordinary pictures, so this is only a hint.
 */
const isStickerSegment = (item: Segment): boolean =>
  item.type === 'mface' ||
  numberValue(item.data['sub_type']) === 1 ||
  /表情/u.test(textValue(item.data['summary']) ?? '')

const timestampMs = (value: unknown, fallback: number): number => {
  const numeric = numberValue(value)
  if (numeric === undefined || !Number.isFinite(numeric) || numeric < 0) return fallback
  return numeric < 10_000_000_000 ? Math.trunc(numeric * 1000) : Math.trunc(numeric)
}

const compactNoticeText = (value: unknown, maxLength = 120): string | undefined => {
  const text = textValue(value)?.trim()
  return text ? text.slice(0, maxLength) : undefined
}

const durationLabel = (seconds: number | undefined): string | undefined => {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return undefined
  if (seconds % 86_400 === 0) return `${seconds / 86_400} 天`
  if (seconds % 3_600 === 0) return `${seconds / 3_600} 小时`
  if (seconds % 60 === 0) return `${seconds / 60} 分钟`
  return `${Math.trunc(seconds)} 秒`
}

const byteSizeLabel = (bytes: number | undefined): string | undefined => {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return undefined
  if (bytes < 1024) return `${Math.trunc(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MiB`
}

/**
 * A file segment's display name. NapCat and similar endpoints put the name in `file` and the id in `file_id`; `file`
 * may also be a URL, a path or a hash, which are not names.
 */
const fileSegmentName = (data: OneBotObject): string | undefined => {
  const named = compactNoticeText(data['name'], 200) ?? compactNoticeText(data['file_name'], 200)
  if (named) return named
  const file = compactNoticeText(data['file'], 200)
  if (!file || /^[a-z][a-z0-9+.-]*:/iu.test(file) || /[\\/]/u.test(file) || /^[0-9a-f]{32,}$/iu.test(file))
    return undefined
  return file
}

const segment = (input: unknown): Segment | undefined => {
  const object = oneBotObject(input)
  const type = textValue(object?.['type'])
  const data = oneBotObject(object?.['data'])
  return type && data ? { type, data } : undefined
}

const stableJson = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  return `{${Object.entries(value)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
    .join(',')}}`
}

const eventDigest = (event: OneBotObject): string => createHash('sha256').update(stableJson(event)).digest('hex')

const targetFromPlatformChannel = (
  platformChannelId: string,
): { readonly kind: 'group' | 'private'; readonly id: string } | undefined => {
  const separator = platformChannelId.indexOf(':')
  if (separator < 1) return undefined
  const kind = platformChannelId.slice(0, separator)
  const id = platformChannelId.slice(separator + 1)
  return (kind === 'group' || kind === 'private') && id ? { kind, id } : undefined
}

const actionOutcome = (error: unknown): AdapterInteractionOutcome => {
  if (error instanceof OneBotActionError) {
    if (error.kind === 'unsupported') return { status: 'unsupported', message: error.message }
    if (error.kind === 'unknown') return { status: 'unknown', message: error.message }
    return { status: 'failed', message: error.message }
  }
  return { status: 'failed', message: error instanceof Error ? error.message : String(error) }
}

/** Protocol-endpoint-neutral OneBot 11 mapping and optional interaction layer. */
const ForwardNodesSchema = z
  .array(z.object({ name: z.string().optional(), text: z.string().min(1) }).loose())
  .min(1)
  .max(50)

const forwardNodes = (value: unknown): { readonly name?: string; readonly text: string }[] | undefined => {
  const parsed = ForwardNodesSchema.safeParse(value)
  if (!parsed.success) return undefined
  return parsed.data.map(({ name, text }) => ({ text, ...(name?.trim() ? { name: name.trim() } : {}) }))
}

const FILE_EXTENSIONS: Readonly<Record<string, string>> = {
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/json': 'json',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'audio/mpeg': 'mp3',
  'video/mp4': 'mp4',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
}

/** The name the group sees: the one the agent gave, or one made from the asset when it gave none. */
const fileName = (part: Extract<MessagePart, { type: 'file' }>, mediaType: string): string => {
  const given = part.name?.trim().replace(/[\\/:*?"<>|\r\n]+/gu, '_')
  if (given) return given
  return `${part.assetId.slice(-8)}.${FILE_EXTENSIONS[mediaType.split(';')[0]!.trim()] ?? 'bin'}`
}

export class OneBot11Runtime implements AdapterConnectionRuntime {
  readonly capabilities: AdapterRuntimeCapabilities
  readonly interactions: AdapterConnectionInteractions
  readonly #context: AdapterConnectionHostContext
  readonly #config: OneBot11RuntimeConfig
  readonly #transportOptions: NonNullable<OneBot11RuntimeOptions['transport']>
  readonly #feedbackEchoes = new Map<string, number>()
  readonly #recallEchoes = new Map<string, number>()
  #client: OneBotWebSocketClient | undefined
  #started = false

  constructor(options: OneBot11RuntimeOptions) {
    this.#context = options.context
    this.#config = options.config
    this.#transportOptions = options.transport ?? {}
    this.capabilities = {
      outbound: ONEBOT_11_CAPABILITIES,
      activities: Object.fromEntries(
        ONEBOT_11_CONNECTION_DEFINITION.descriptor.activities.map((activity) => [
          activity.key,
          activity.key === 'member-poked' && !options.config.capturePokeEvents
            ? { state: 'disabled', reason: '连接未记录戳一戳事件。' }
            : (activity.key === 'message-reaction-added' || activity.key === 'message-reaction-removed') &&
                !options.config.captureMessageReactionEvents
              ? { state: 'disabled', reason: '连接未记录普通消息回应。' }
              : { state: 'available' },
        ]),
      ),
      processingFeedback: { state: 'unknown' },
    }
    this.interactions = {
      startProcessingFeedback: (input) => this.#setProcessingFeedback(input.channelId, input.platformMessageId, true),
      finishProcessingFeedback: (input) => this.#setProcessingFeedback(input.channelId, input.platformMessageId, false),
      retractOwnMessage: async (input) => {
        this.#recallEchoes.set(input.platformMessageId, this.#context.now() + 15_000)
        try {
          await this.#requireClient().call('delete_msg', { message_id: input.platformMessageId })
          return { status: 'succeeded' }
        } catch (error) {
          this.#recallEchoes.delete(input.platformMessageId)
          return actionOutcome(error)
        }
      },
      nudgeMember: async (input) => {
        try {
          const platformUserId = await this.#context.members.resolvePlatformUserId(input.channelId, input.memberId)
          if (!platformUserId) return { status: 'failed', message: '当前频道找不到该成员的平台身份。' }
          const target = await this.#resolveTarget(input.channelId)
          if (!target) return { status: 'failed', message: '当前频道不是有效的 OneBot 频道。' }
          await this.#requireClient().callOptional('send_poke', {
            user_id: platformUserId,
            ...(target.kind === 'group' ? { group_id: target.id } : {}),
          })
          return { status: 'succeeded' }
        } catch (error) {
          return actionOutcome(error)
        }
      },
      invokePlatformAction: async (input) => {
        try {
          switch (input.action) {
            case 'like_member': {
              const times = typeof input.args['times'] === 'number' ? input.args['times'] : 1
              if (!Number.isInteger(times) || times < 1 || times > 10) {
                return { status: 'failed', message: '点赞次数必须是 1-10 之间的整数。' }
              }
              const memberIdParsed = ChannelMemberIdSchema.safeParse(input.args['memberId'])
              if (!memberIdParsed.success) {
                return { status: 'failed', message: '缺少或无效的 memberId 参数。' }
              }
              const platformUserId = await this.#context.members.resolvePlatformUserId(
                input.channelId,
                memberIdParsed.data,
              )
              if (!platformUserId) return { status: 'failed', message: '当前频道找不到该成员的平台身份。' }
              const target = await this.#resolveTarget(input.channelId)
              if (!target) return { status: 'failed', message: '当前频道不是有效的 OneBot 频道。' }
              const result = await this.#requireClient().callOptional('send_like', {
                user_id: platformUserId,
                times,
                ...(target.kind === 'group' ? { group_id: target.id } : {}),
              })
              return { status: 'succeeded', result: parseJsonValue(result) }
            }
            case 'mute_member': {
              const target = await this.#resolveTarget(input.channelId)
              if (target?.kind !== 'group') {
                return { status: 'failed', message: '禁言只在群聊中可用。' }
              }
              const seconds = typeof input.args['seconds'] === 'number' ? input.args['seconds'] : undefined
              if (seconds === undefined || !Number.isInteger(seconds) || seconds < 0 || seconds > 2592000) {
                return { status: 'failed', message: '禁言时长必须是 0-2592000 之间的整数。' }
              }
              const memberIdParsed = ChannelMemberIdSchema.safeParse(input.args['memberId'])
              if (!memberIdParsed.success) {
                return { status: 'failed', message: '缺少或无效的 memberId 参数。' }
              }
              const platformUserId = await this.#context.members.resolvePlatformUserId(
                input.channelId,
                memberIdParsed.data,
              )
              if (!platformUserId) return { status: 'failed', message: '当前频道找不到该成员的平台身份。' }
              const result = await this.#requireClient().callOptional('set_group_ban', {
                group_id: target.id,
                user_id: platformUserId,
                duration: seconds,
              })
              return { status: 'succeeded', result: parseJsonValue(result) }
            }
            case 'kick_member': {
              const target = await this.#resolveTarget(input.channelId)
              if (target?.kind !== 'group') {
                return { status: 'failed', message: '移出成员只在群聊中可用。' }
              }
              const memberIdParsed = ChannelMemberIdSchema.safeParse(input.args['memberId'])
              if (!memberIdParsed.success) {
                return { status: 'failed', message: '缺少或无效的 memberId 参数。' }
              }
              const platformUserId = await this.#context.members.resolvePlatformUserId(
                input.channelId,
                memberIdParsed.data,
              )
              if (!platformUserId) return { status: 'failed', message: '当前频道找不到该成员的平台身份。' }
              const reject_add_request =
                typeof input.args['rejectRejoin'] === 'boolean' ? input.args['rejectRejoin'] : false
              const result = await this.#requireClient().callOptional('set_group_kick', {
                group_id: target.id,
                user_id: platformUserId,
                reject_add_request,
              })
              return { status: 'succeeded', result: parseJsonValue(result) }
            }
            case 'set_member_card': {
              const target = await this.#resolveTarget(input.channelId)
              if (target?.kind !== 'group') {
                return { status: 'failed', message: '设置名片只在群聊中可用。' }
              }
              const memberIdParsed = ChannelMemberIdSchema.safeParse(input.args['memberId'])
              const card = input.args['card']
              if (!memberIdParsed.success) {
                return { status: 'failed', message: '缺少或无效的 memberId 参数。' }
              }
              if (typeof card !== 'string') {
                return { status: 'failed', message: '缺少或无效的 card 参数。' }
              }
              const platformUserId = await this.#context.members.resolvePlatformUserId(
                input.channelId,
                memberIdParsed.data,
              )
              if (!platformUserId) return { status: 'failed', message: '当前频道找不到该成员的平台身份。' }
              const result = await this.#requireClient().callOptional('set_group_card', {
                group_id: target.id,
                user_id: platformUserId,
                card,
              })
              return { status: 'succeeded', result: parseJsonValue(result) }
            }
            case 'set_essence_message':
            case 'remove_essence_message': {
              const target = await this.#resolveTarget(input.channelId)
              if (target?.kind !== 'group') return { status: 'failed', message: '精华消息只在群聊中可用。' }
              const messageId = await this.#platformMessageArg(input.channelId, input.args['messageId'])
              if (messageId === undefined) return { status: 'failed', message: '找不到这条消息，messageId 无效。' }
              const result = await this.#requireClient().callOptional(
                input.action === 'set_essence_message' ? 'set_essence_msg' : 'delete_essence_msg',
                { message_id: messageId },
              )
              return { status: 'succeeded', result: parseJsonValue(result) }
            }
            case 'react_to_message': {
              const target = await this.#resolveTarget(input.channelId)
              if (target?.kind !== 'group') return { status: 'failed', message: '表情回应只在群聊中可用。' }
              const messageId = await this.#platformMessageArg(input.channelId, input.args['messageId'])
              if (messageId === undefined) return { status: 'failed', message: '找不到这条消息，messageId 无效。' }
              const emojiId = input.args['emojiId']
              if (typeof emojiId !== 'string' || !/^\d{1,8}$/u.test(emojiId)) {
                return { status: 'failed', message: 'emojiId 需要是 QQ 表情编号（数字）。' }
              }
              const result = await this.#requireClient().callOptional('set_msg_emoji_like', {
                message_id: messageId,
                emoji_id: emojiId,
                set: input.args['remove'] !== true,
              })
              return { status: 'succeeded', result: parseJsonValue(result) }
            }
            case 'send_forward_message': {
              const target = await this.#resolveTarget(input.channelId)
              if (!target) return { status: 'failed', message: '当前频道不是有效的 OneBot 频道。' }
              const nodes = forwardNodes(input.args['nodes'])
              if (nodes === undefined) {
                return { status: 'failed', message: 'nodes 需要是 1-50 段文字，每段有 text，可选 name。' }
              }
              const accountId = this.#requireClient().accountId ?? '10000'
              const result = await this.#requireClient().callOptional(
                target.kind === 'group' ? 'send_group_forward_msg' : 'send_private_forward_msg',
                {
                  ...(target.kind === 'group' ? { group_id: target.id } : { user_id: target.id }),
                  messages: nodes.map((node) => ({
                    type: 'node',
                    data: {
                      name: node.name ?? '消息',
                      uin: accountId,
                      content: [{ type: 'text', data: { text: node.text } }],
                    },
                  })),
                },
              )
              return { status: 'succeeded', result: parseJsonValue(result) }
            }
            case 'send_group_notice': {
              const target = await this.#resolveTarget(input.channelId)
              if (target?.kind !== 'group') return { status: 'failed', message: '群公告只在群聊中可用。' }
              const content = input.args['content']
              if (typeof content !== 'string' || content.trim().length === 0) {
                return { status: 'failed', message: '公告内容不能为空。' }
              }
              const result = await this.#requireClient().callOptional('_send_group_notice', {
                group_id: target.id,
                content,
              })
              return { status: 'succeeded', result: parseJsonValue(result) }
            }
            case 'group_sign_in': {
              const target = await this.#resolveTarget(input.channelId)
              if (target?.kind !== 'group') return { status: 'failed', message: '群打卡只在群聊中可用。' }
              // Endpoints name this action differently; NapCat and LLBot use set_group_sign, go-cqhttp send_group_sign.
              try {
                const result = await this.#requireClient().callOptional('set_group_sign', { group_id: target.id })
                return { status: 'succeeded', result: parseJsonValue(result) }
              } catch (error) {
                if (!(error instanceof OneBotActionError) || error.kind !== 'unsupported') throw error
                const result = await this.#requireClient().callOptional('send_group_sign', { group_id: target.id })
                return { status: 'succeeded', result: parseJsonValue(result) }
              }
            }
            case 'mute_all': {
              const target = await this.#resolveTarget(input.channelId)
              if (target?.kind !== 'group') return { status: 'failed', message: '全员禁言只在群聊中可用。' }
              if (typeof input.args['enable'] !== 'boolean') {
                return { status: 'failed', message: '缺少或无效的 enable 参数。' }
              }
              const result = await this.#requireClient().callOptional('set_group_whole_ban', {
                group_id: target.id,
                enable: input.args['enable'],
              })
              return { status: 'succeeded', result: parseJsonValue(result) }
            }
            case 'set_group_name': {
              const target = await this.#resolveTarget(input.channelId)
              if (target?.kind !== 'group') return { status: 'failed', message: '修改群名只在群聊中可用。' }
              const name = input.args['name']
              if (typeof name !== 'string' || name.trim().length === 0) {
                return { status: 'failed', message: '群名不能为空。' }
              }
              const result = await this.#requireClient().callOptional('set_group_name', {
                group_id: target.id,
                group_name: name.trim(),
              })
              return { status: 'succeeded', result: parseJsonValue(result) }
            }
            case 'set_member_title':
            case 'set_member_admin': {
              const target = await this.#resolveTarget(input.channelId)
              if (target?.kind !== 'group') return { status: 'failed', message: '这个操作只在群聊中可用。' }
              const memberIdParsed = ChannelMemberIdSchema.safeParse(input.args['memberId'])
              if (!memberIdParsed.success) return { status: 'failed', message: '缺少或无效的 memberId 参数。' }
              const platformUserId = await this.#context.members.resolvePlatformUserId(
                input.channelId,
                memberIdParsed.data,
              )
              if (!platformUserId) return { status: 'failed', message: '当前频道找不到该成员的平台身份。' }
              if (input.action === 'set_member_title') {
                const title = input.args['title']
                if (typeof title !== 'string') return { status: 'failed', message: '缺少或无效的 title 参数。' }
                const result = await this.#requireClient().callOptional('set_group_special_title', {
                  group_id: target.id,
                  user_id: platformUserId,
                  special_title: title,
                  duration: -1,
                })
                return { status: 'succeeded', result: parseJsonValue(result) }
              }
              if (typeof input.args['enable'] !== 'boolean') {
                return { status: 'failed', message: '缺少或无效的 enable 参数。' }
              }
              const result = await this.#requireClient().callOptional('set_group_admin', {
                group_id: target.id,
                user_id: platformUserId,
                enable: input.args['enable'],
              })
              return { status: 'succeeded', result: parseJsonValue(result) }
            }
            default:
              return { status: 'unsupported', message: `未知的平台动作：${input.action}` }
          }
        } catch (error) {
          return actionOutcome(error)
        }
      },
      invokeRawApi: async (input) => {
        try {
          const target = await this.#resolveTarget(input.channelId)
          const params: Record<string, unknown> = { ...input.params }
          // Auto-fill group_id if not present and current channel is a group
          if (target?.kind === 'group' && !('group_id' in params)) {
            params['group_id'] = target.id
          }
          // Blacklist of APIs that modify connection state (these should not be called by extensions)
          const blacklist = new Set([
            'set_restart', // 重启协议端
            'clean_cache', // 清空缓存
            'set_login_info', // 修改登录信息
            'set_self_profile', // 修改自身资料
            'set_self_nickname', // 修改自身昵称
            'set_self_remark', // 修改自身备注
          ])
          if (blacklist.has(input.api)) {
            return {
              status: 'failed',
              message: `禁止调用会修改连接状态的 API：${input.api}`,
            }
          }
          const result = await this.#requireClient().callOptional(input.api, params)
          return { status: 'succeeded', result: parseJsonValue(result) }
        } catch (error) {
          return actionOutcome(error)
        }
      },
    }
  }

  async start(): Promise<void> {
    if (this.#started) throw new Error('OneBot Runtime is already started.')
    this.#started = true
    const accessToken =
      this.#config.accessTokenCredentialRef === undefined
        ? undefined
        : await this.#context.credentials.resolve(this.#config.accessTokenCredentialRef)
    const client = new OneBotWebSocketClient({
      context: this.#context,
      endpoint: this.#config.endpoint,
      ...(accessToken === undefined ? {} : { accessToken }),
      onEvent: (event) => this.#receive(event),
      ...this.#transportOptions,
    })
    this.#client = client
    await client.start()
  }

  async stop(): Promise<void> {
    this.#started = false
    const client = this.#client
    this.#client = undefined
    await client?.stop()
  }

  /**
   * A file is its own platform upload, not a message segment, and QQ shows a voice message alone, dropping any text
   * or quote sent with it; everything else stays one message, in order.
   */
  planOutbound(input: { readonly parts: readonly MessagePart[] }): Promise<readonly AdapterPhysicalPlan[]> {
    const plans: MessagePart[][] = []
    let current: MessagePart[] = []
    for (const part of input.parts) {
      if (part.type !== 'file' && part.type !== 'audio') {
        current.push(part)
        continue
      }
      if (current.length > 0) plans.push(current)
      current = []
      plans.push([part])
    }
    if (current.length > 0) plans.push(current)
    // Keep an isolated quote with the next message that can carry it, or the last such message when it trails.
    const carrying: MessagePart[][] = []
    const pendingQuotes: MessagePart[] = []
    let lastQuoteCarrier: MessagePart[] | undefined
    for (const parts of plans) {
      if (parts.every(({ type }) => type === 'quote')) {
        pendingQuotes.push(...parts)
        continue
      }
      if (parts.every(({ type }) => type !== 'audio' && type !== 'file')) {
        parts.unshift(...pendingQuotes.splice(0))
        lastQuoteCarrier = parts
      }
      carrying.push(parts)
    }
    if (lastQuoteCarrier !== undefined && pendingQuotes.length > 0) {
      const contentIndex = lastQuoteCarrier.findIndex(({ type }) => type !== 'quote')
      lastQuoteCarrier.splice(contentIndex, 0, ...pendingQuotes)
    }
    return Promise.resolve((carrying.length > 0 ? carrying : plans).map((parts) => ({ parts })))
  }

  async deliver(request: PhysicalDeliveryRequest, signal: AbortSignal): Promise<AdapterDeliveryReceipt> {
    if (signal.aborted) {
      return { status: 'failed', failure: { kind: 'transient', message: '发送在写入 OneBot 前已取消。' } }
    }
    try {
      const target = await this.#resolveTarget(request.channelId)
      if (!target) return { status: 'failed', failure: { kind: 'invalid', message: 'OneBot 频道目标无效。' } }
      const [only] = request.parts
      if (request.parts.length === 1 && only?.type === 'file') {
        await this.#uploadFile(request.channelId, target, only)
        // Uploads answer with a file id at most; there is no message id to reply to or recall.
        return { status: 'sent' }
      }
      const segments = await this.#outboundSegments(request)
      const action = target.kind === 'group' ? 'send_group_msg' : 'send_private_msg'
      const privateSource = target.kind === 'private' ? await this.#privateSourceGroup(request.channelId) : undefined
      const data = oneBotObject(
        await this.#requireClient().call(action, {
          ...(target.kind === 'group'
            ? { group_id: target.id }
            : { user_id: target.id, ...(privateSource === undefined ? {} : { group_id: privateSource }) }),
          message: segments,
        }),
      )
      const platformMessageId = oneBotStringId(data?.['message_id'])
      if (!platformMessageId) {
        return { status: 'unknown', message: 'OneBot 发送成功回执缺少 message_id，无法确认物理消息。' }
      }
      return { status: 'sent', platformMessageId }
    } catch (error) {
      if (error instanceof OneBotActionError) {
        const diagnostic = {
          ...(error.action === undefined ? {} : { action: redactAdapterDiagnosticText(error.action).slice(0, 120) }),
          ...(error.retcode === undefined ? {} : { retcode: error.retcode }),
        }
        const message = redactAdapterDiagnosticText(error.message)
        if (error.kind === 'unknown' || (error.submitted && signal.aborted)) {
          return { status: 'unknown', message, diagnostic }
        }
        const kind = error.kind === 'unsupported' ? 'permanent' : error.kind
        return { status: 'failed', failure: { kind, message }, diagnostic }
      }
      return {
        status: 'failed',
        failure: {
          kind: 'transient',
          message: redactAdapterDiagnosticText(error instanceof Error ? error.message : String(error)),
        },
      }
    }
  }

  async testSend(channelId: ChannelId): Promise<string> {
    const target = await this.#resolveTarget(channelId)
    if (!target) throw new OneBotActionError('OneBot 测试频道目标无效。', 'invalid', false)
    const privateSource = target.kind === 'private' ? await this.#privateSourceGroup(channelId) : undefined
    const data = oneBotObject(
      await this.#requireClient().call(target.kind === 'group' ? 'send_group_msg' : 'send_private_msg', {
        ...(target.kind === 'group'
          ? { group_id: target.id }
          : { user_id: target.id, ...(privateSource === undefined ? {} : { group_id: privateSource }) }),
        message: [{ type: 'text', data: { text: 'NekroNXT OneBot 11 连接发送测试。' } }],
      }),
    )
    const messageId = oneBotStringId(data?.['message_id'])
    if (!messageId) throw new OneBotActionError('OneBot 测试回执缺少 message_id。', 'unknown', true)
    return messageId
  }

  /** Extensions name messages by their logical id; the platform needs its own message id. */
  async #platformMessageArg(channelId: ChannelId, value: unknown): Promise<string | undefined> {
    const logical = LogicalMessageIdSchema.safeParse(value)
    if (!logical.success) return undefined
    return this.#context.messages.resolvePlatformMessageId(channelId, logical.data)
  }

  async #uploadFile(
    channelId: ChannelId,
    target: { readonly kind: 'group' | 'private'; readonly id: string },
    part: Extract<MessagePart, { type: 'file' }>,
  ): Promise<void> {
    const asset = await this.#context.assets.read({ assetId: part.assetId, channelId })
    if (asset.byteSize > ONEBOT_11_MAX_FILE_BYTES) {
      throw new OneBotActionError(
        `文件有 ${Math.ceil(asset.byteSize / 1024 / 1024)} MB，超过 OneBot 能发送的 ${ONEBOT_11_MAX_FILE_BYTES / 1024 / 1024} MB。`,
        'invalid',
        false,
      )
    }
    const action = target.kind === 'group' ? 'upload_group_file' : 'upload_private_file'
    try {
      await this.#requireClient().callOptional(
        action,
        {
          ...(target.kind === 'group' ? { group_id: target.id } : { user_id: target.id }),
          file: `base64://${Buffer.from(asset.bytes).toString('base64')}`,
          name: fileName(part, asset.mediaType),
        },
        // The endpoint receives the whole file before answering; allow about 512 KiB/s on top of a minute.
        { timeoutMs: 60_000 + Math.ceil(asset.byteSize / (512 * 1024)) * 1000 },
      )
    } catch (error) {
      if (error instanceof OneBotActionError && error.kind === 'unsupported') {
        throw new OneBotActionError(`协议端不支持上传文件（${action}），文件没有发出去。`, 'unsupported', false)
      }
      throw error
    }
  }

  async #outboundSegments(request: PhysicalDeliveryRequest): Promise<OneBotObject[]> {
    const output: OneBotObject[] = []
    if (request.replyTo !== undefined && !request.parts.some((part) => part.type === 'audio')) {
      const platformMessageId = await this.#context.messages.resolvePlatformMessageId(
        request.channelId,
        LogicalMessageIdSchema.parse(request.replyTo),
      )
      if (!platformMessageId) throw new OneBotActionError('引用消息无法映射到当前平台。', 'invalid', false)
      output.push({ type: 'reply', data: { id: platformMessageId } })
    }
    for (const part of request.parts) {
      switch (part.type) {
        case 'text':
          output.push({ type: 'text', data: { text: part.text } })
          break
        case 'mention': {
          const platformUserId = await this.#context.members.resolvePlatformUserId(request.channelId, part.memberId)
          if (!platformUserId) throw new OneBotActionError('Mention 成员无法映射到当前平台。', 'invalid', false)
          output.push({ type: 'at', data: { qq: platformUserId } })
          break
        }
        case 'quote': {
          if (part.messageId === request.replyTo) break
          const platformMessageId = await this.#context.messages.resolvePlatformMessageId(
            request.channelId,
            part.messageId,
          )
          if (!platformMessageId) throw new OneBotActionError('引用消息无法映射到当前平台。', 'invalid', false)
          output.push({ type: 'reply', data: { id: platformMessageId } })
          break
        }
        case 'image':
        case 'audio': {
          const asset = await this.#context.assets.read({ assetId: part.assetId, channelId: request.channelId })
          if (asset.byteSize > MAX_ASSET_BYTES)
            throw new OneBotActionError('Asset 超过 OneBot 发送上限。', 'invalid', false)
          output.push({
            type: part.type === 'image' ? 'image' : 'record',
            data: { file: `base64://${Buffer.from(asset.bytes).toString('base64')}` },
          })
          break
        }
        case 'file':
          throw new OneBotActionError('文件需要单独发送。', 'invalid', false)
        case 'rich':
          throw new OneBotActionError('这个平台暂时发不了这类内容，可以把内容直接写在消息里。', 'invalid', false)
      }
    }
    return output
  }

  async #receive(event: OneBotObject): Promise<void> {
    this.#expireFeedbackEchoes()
    const postType = textValue(event['post_type'])
    if (postType === 'message' || postType === 'message_sent') {
      if (postType === 'message_sent') return
      await this.#receiveMessage(event)
      return
    }
    if (postType === 'notice') {
      if (textValue(event['notice_type']) === 'bot_offline') {
        this.#requireClient().reportWarning('协议端报告当前账号已离线。', {
          lastPlatformStatusAt: this.#context.now(),
          platformStatus: 'offline',
        })
        return
      }
      if (textValue(event['notice_type']) === 'input_status') return
      await this.#receiveNotice(event)
      return
    }
    if (postType === 'meta_event') {
      this.#requireClient().reportDetails({
        lastMetaEventAt: this.#context.now(),
        metaEventType: textValue(event['meta_event_type']) ?? 'unknown',
        ...(textValue(event['sub_type']) === undefined ? {} : { metaEventSubtype: textValue(event['sub_type'])! }),
      })
      return
    }
    if (postType === 'request') {
      this.#requireClient().reportDetails({
        lastPendingRequestAt: this.#context.now(),
        pendingRequestType: textValue(event['request_type']) ?? 'unknown',
      })
    }
  }

  async #receiveMessage(event: OneBotObject): Promise<void> {
    const now = this.#context.now()
    const messageType = textValue(event['message_type'])
    const groupId = oneBotStringId(event['group_id'])
    const sender = oneBotObject(event['sender'])
    const senderId = oneBotStringId(sender?.['user_id'])
    const userId = oneBotStringId(event['user_id']) ?? senderId
    const platformMessageId = oneBotStringId(event['message_id'])
    if (!userId || !platformMessageId || (messageType !== 'group' && messageType !== 'private')) return
    const platformChannelId = messageType === 'group' && groupId ? `group:${groupId}` : `private:${userId}`
    // A temporary private session can carry a source group and a group card. Prefer the peer's own nickname.
    const nickname = compactNoticeText(sender?.['nickname'])
    const card = compactNoticeText(sender?.['card'])
    let displayName = card ?? nickname
    let channelName = compactNoticeText(event['group_name'])
    if (messageType === 'private') {
      const isPeer = userId !== this.#requireClient().accountId && userId !== oneBotStringId(event['self_id'])
      const senderMatches = !senderId || senderId === userId
      displayName = senderMatches ? nickname : undefined
      // Inbound events share a queue. Bound the nickname lookup before falling back to the source group's card.
      if (isPeer && !displayName) displayName = await this.#lookupNickname(userId, { timeoutMs: 1_000 })
      if (senderMatches) displayName ??= card
      channelName = isPeer ? displayName : undefined
    }
    const channelId = await this.#context.channels.ensure({
      platformChannelId,
      kind: messageType === 'group' ? 'group' : 'direct',
      ...(channelName ? { displayName: channelName } : {}),
      observedAt: now,
    })
    if (messageType === 'private' && groupId) await this.#context.state.save(`private-source/${channelId}`, { groupId })
    const senderMemberId = await this.#context.members.ensure({
      channelId,
      platformUserId: userId,
      ...(displayName ? { displayName } : {}),
      observedAt: now,
    })
    const decoded = await this.#decodeMessage(event['message'], channelId)
    const mentionedBot = decoded.mentionedPlatformIds.includes(this.#requireClient().accountId ?? '')
    await this.#context.acceptChannelInbound({
      connectionId: this.#context.connectionId,
      channelId,
      adapterKey: ONEBOT_11_ADAPTER_KEY,
      platformEventId: `message:${platformMessageId}`,
      platformMessageId,
      kind: 'message-created',
      senderMemberId,
      parts: decoded.parts,
      platformTimestamp: timestampMs(event['time'], now),
      receivedAt: now,
      dedupeKey: `onebot:${eventDigest(event)}`,
      ...(mentionedBot ? { facts: { mentionedBot: true } } : {}),
      ...(decoded.assetOccurrences.length === 0 ? {} : { assetOccurrences: decoded.assetOccurrences }),
    })
  }

  async #decodeMessage(
    message: unknown,
    channelId: ChannelId,
  ): Promise<{
    readonly parts: MessagePart[]
    readonly assetOccurrences: { readonly partIndex: number; readonly assetId: AssetId }[]
    readonly mentionedPlatformIds: string[]
  }> {
    if (!Array.isArray(message)) {
      this.#requireClient().reportWarning('协议端返回了字符串消息；请将 OneBot 消息格式配置为数组。', {
        messageFormat: 'string',
      })
      return {
        parts: [
          {
            type: 'rich',
            adapterKey: ONEBOT_11_ADAPTER_KEY,
            kind: 'invalid-message-format',
            summary: '这条消息由协议端以字符串格式上报，无法安全解析；请启用数组消息格式。',
          },
        ],
        assetOccurrences: [],
        mentionedPlatformIds: [],
      }
    }
    const parts: MessagePart[] = []
    const assetOccurrences: { partIndex: number; assetId: AssetId }[] = []
    const mentionedPlatformIds: string[] = []
    for (const raw of message) {
      const item = segment(raw)
      if (!item) continue
      if (item.type === 'text') {
        const text = textValue(item.data['text'])
        if (text) parts.push({ type: 'text', text })
        continue
      }
      if (item.type === 'at') {
        const platformUserId = oneBotStringId(item.data['qq'])
        if (!platformUserId) continue
        if (platformUserId === 'all') {
          parts.push({ type: 'rich', adapterKey: ONEBOT_11_ADAPTER_KEY, kind: 'mention-all', summary: '提及全体成员' })
          continue
        }
        mentionedPlatformIds.push(platformUserId)
        const memberId = await this.#context.members.ensure({
          channelId,
          platformUserId,
          observedAt: this.#context.now(),
        })
        parts.push({ type: 'mention', memberId })
        continue
      }
      if (item.type === 'reply') {
        const targetPlatformMessageId = oneBotStringId(item.data['id'])
        const resolved =
          targetPlatformMessageId === undefined
            ? undefined
            : await this.#context.messages.resolvePlatformMessage(channelId, targetPlatformMessageId)
        if (resolved) parts.push({ type: 'quote', messageId: resolved.logicalMessageId })
        else
          parts.push({
            type: 'rich',
            adapterKey: ONEBOT_11_ADAPTER_KEY,
            kind: 'unresolved-reply',
            summary: '引用了一条当前频道中尚未解析的消息。',
          })
        continue
      }
      if (item.type === 'image' || item.type === 'mface' || item.type === 'record') {
        const isImage = item.type !== 'record'
        const url = textValue(item.data['url'])
        if (!url) {
          parts.push({
            type: 'rich',
            adapterKey: ONEBOT_11_ADAPTER_KEY,
            kind: item.type,
            summary: isImage ? '图片暂时不可下载。' : '语音暂时不可下载。',
          })
          continue
        }
        try {
          const asset = await this.#downloadAsset(url)
          const partIndex = parts.length
          parts.push(
            isImage
              ? { type: 'image', assetId: asset.assetId, ...(isStickerSegment(item) ? { sticker: true } : {}) }
              : { type: 'audio', assetId: asset.assetId },
          )
          assetOccurrences.push({ partIndex, assetId: asset.assetId })
        } catch {
          parts.push({
            type: 'rich',
            adapterKey: ONEBOT_11_ADAPTER_KEY,
            kind: item.type,
            summary: isImage ? '图片下载失败。' : '语音下载失败。',
          })
        }
        continue
      }
      if (item.type === 'file') {
        const name = fileSegmentName(item.data)
        const size = byteSizeLabel(numberValue(item.data['file_size']))
        const label = `文件${name ? `「${name}」` : ''}${size ? `（${size}）` : ''}`
        const url = textValue(item.data['url']) ?? (await this.#fileUrl(item.data, channelId))
        if (!url) {
          parts.push({
            type: 'rich',
            adapterKey: ONEBOT_11_ADAPTER_KEY,
            kind: 'file',
            summary: `${label}：协议端没有提供下载地址。`,
          })
          continue
        }
        try {
          const asset = await this.#downloadAsset(url)
          const partIndex = parts.length
          parts.push({ type: 'file', assetId: asset.assetId, ...(name ? { name } : {}) })
          assetOccurrences.push({ partIndex, assetId: asset.assetId })
        } catch {
          parts.push({
            type: 'rich',
            adapterKey: ONEBOT_11_ADAPTER_KEY,
            kind: 'file',
            summary: `${label}下载失败。`,
          })
        }
        continue
      }
      if (item.type === 'forward') {
        const part = await this.#forwardPart(item.data)
        const partIndex = parts.length
        parts.push(part)
        for (const assetId of new Set(messagePartAssetIds(part))) assetOccurrences.push({ partIndex, assetId })
        continue
      }
      if (['json', 'xml', 'markdown', 'keyboard', 'face'].includes(item.type)) {
        parts.push({
          type: 'rich',
          adapterKey: ONEBOT_11_ADAPTER_KEY,
          kind: item.type,
          summary: this.#richSummary(item.type, item.data),
        })
        continue
      }
      parts.push({
        type: 'rich',
        adapterKey: ONEBOT_11_ADAPTER_KEY,
        kind: `segment-${item.type}`.slice(0, 64),
        summary: `收到暂不支持的 ${item.type} 消息段。`,
      })
    }
    if (parts.length === 0)
      parts.push({
        type: 'rich',
        adapterKey: ONEBOT_11_ADAPTER_KEY,
        kind: 'empty-message',
        summary: '收到一条没有可显示内容的消息。',
      })
    return { parts, assetOccurrences, mentionedPlatformIds }
  }

  async #forwardPart(data: OneBotObject): Promise<Extract<MessagePart, { type: 'rich' }>> {
    const id = oneBotStringId(data['id'])
    if (!id)
      return { type: 'rich', adapterKey: ONEBOT_11_ADAPTER_KEY, kind: 'forward', summary: '收到一条合并转发消息。' }
    try {
      const budget: ForwardBudget = {
        remaining: FORWARD_NODE_LIMIT,
        images: 0,
        bytes: 32,
        full: false,
        truncated: false,
      }
      const items = await this.#forwardItems(id, 0, budget)
      const extension = { items, truncated: budget.truncated }
      return {
        type: 'rich',
        adapterKey: ONEBOT_11_ADAPTER_KEY,
        kind: 'forward',
        summary: `合并转发消息（${FORWARD_NODE_LIMIT - budget.remaining} 个节点${budget.truncated ? '，部分内容未展开' : ''}）。`,
        extension: extension as JsonValue,
      }
    } catch {
      return { type: 'rich', adapterKey: ONEBOT_11_ADAPTER_KEY, kind: 'forward', summary: '合并转发消息暂时无法展开。' }
    }
  }

  async #forwardItems(id: string, depth: number, budget: ForwardBudget): Promise<JsonValue[]> {
    const response = oneBotObject(await this.#requireClient().call('get_forward_msg', { id }))
    const messages = Array.isArray(response?.['messages']) ? response['messages'] : []
    const items: JsonValue[] = []
    const append = (item: JsonValue): void => {
      const bytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1
      if (budget.bytes + bytes > FORWARD_JSON_LIMIT) {
        budget.full = true
        budget.truncated = true
        return
      }
      budget.bytes += bytes
      items.push(item)
    }
    for (const node of messages) {
      if (budget.remaining <= 0 || budget.full) {
        budget.truncated = true
        break
      }
      budget.remaining -= 1
      const object = oneBotObject(node)
      const senderInfo = oneBotObject(object?.['sender'])
      const sender = compactNoticeText(senderInfo?.['card']) ?? compactNoticeText(senderInfo?.['nickname'])
      const identity = sender === undefined ? {} : { sender }
      // Most implementations put a node's segments in `content`; some return the full message event with `message`.
      const body = Array.isArray(object?.['content']) ? object['content'] : object?.['message']
      const segments = Array.isArray(body)
        ? body.map(segment).filter((item): item is Segment => item !== undefined)
        : []
      let remainingText = 500
      if (segments.length === 0) append({ ...identity, text: '转发节点没有可显示内容。' })
      for (const item of segments) {
        if (budget.full) break
        if (item.type === 'text') {
          const raw = textValue(item.data['text']) ?? ''
          const text = raw.slice(0, remainingText)
          remainingText -= text.length
          if (text.length < raw.length) budget.truncated = true
          if (text) append({ ...identity, text })
        } else if (['image', 'mface', 'record', 'file', 'video'].includes(item.type)) {
          const isImage = item.type === 'image' || item.type === 'mface'
          const label = isImage ? '图片' : item.type === 'record' ? '语音' : item.type === 'video' ? '视频' : '文件'
          const url = textValue(item.data['url'])
          const name =
            (item.type === 'file' ? fileSegmentName(item.data) : compactNoticeText(item.data['name'])) ??
            (item.type === 'video' ? '转发视频' : '转发文件')
          if (!url) append({ ...identity, text: `${label}${item.type === 'file' ? `：${name}` : ''}暂时不可下载。` })
          else if (budget.images >= FORWARD_MEDIA_LIMIT) {
            budget.truncated = true
            append({ ...identity, text: `${label}未展开（已达附件数量上限）。` })
          } else {
            budget.images += 1
            try {
              const asset = await this.#downloadAsset(url)
              if (isImage && !asset.mediaType.startsWith('image/'))
                throw new Error('Forward image has a non-image media type.')
              append(
                isImage
                  ? {
                      ...identity,
                      imageAssetId: asset.assetId,
                      imageName: item.type === 'mface' ? '表情图片' : '转发图片',
                    }
                  : item.type === 'record'
                    ? { ...identity, audioAssetId: asset.assetId }
                    : {
                        ...identity,
                        fileAssetId: asset.assetId,
                        fileName: name,
                        fileMediaType: asset.mediaType,
                      },
              )
            } catch {
              append({ ...identity, text: `${label}下载失败。` })
            }
          }
        } else if (item.type === 'forward') {
          const nestedId = oneBotStringId(item.data['id'])
          if (!nestedId || depth >= 2 || budget.remaining <= 0) {
            budget.truncated = true
            append({ ...identity, text: '嵌套转发未展开。' })
          } else {
            append({ ...identity, text: '嵌套合并转发：' })
            if (!budget.full) {
              try {
                // Flat items are shared by the web renderer and model context; nested items would be invisible.
                items.push(...(await this.#forwardItems(nestedId, depth + 1, budget)))
              } catch {
                append({ ...identity, text: '嵌套转发暂时无法展开。' })
              }
            }
          }
        } else if (['json', 'xml', 'markdown', 'keyboard'].includes(item.type)) {
          append({ ...identity, card: { summary: this.#richSummary(item.type, item.data) } })
        } else {
          const text =
            item.type === 'face'
              ? this.#richSummary(item.type, item.data)
              : item.type === 'file'
                ? `文件：${compactNoticeText(item.data['name']) ?? '未命名文件'}（未展开）`
                : item.type === 'record'
                  ? '语音（未展开）'
                  : item.type === 'video'
                    ? '视频（未展开）'
                    : item.type === 'at'
                      ? '提及成员（转发内容）'
                      : item.type === 'reply'
                        ? '引用消息（未展开）'
                        : `${item.type.slice(0, 64)} 消息段（未展开）`
          append({ ...identity, text })
        }
      }
    }
    return items
  }

  #richSummary(type: string, data: OneBotObject): string {
    if (type === 'face') {
      const id = oneBotStringId(data['id'])?.slice(0, 64)
      return id === undefined ? '表情（编号未知）' : `表情（编号 ${id}）`
    }
    const raw = textValue(data['data']) ?? textValue(data['content']) ?? textValue(data['text'])
    if (type === 'file') return `文件：${fileSegmentName(data) ?? '未命名文件'}`
    if (raw) {
      try {
        const parsed = z.json().parse(JSON.parse(raw))
        const object = oneBotObject(parsed)
        const title = textValue(object?.['prompt']) ?? textValue(object?.['title'])
        if (title) return `${type.toUpperCase()} 卡片：${title.slice(0, 300)}`
      } catch {
        // Untrusted card payload is summarized, never persisted verbatim.
      }
    }
    return `收到一条 ${type.toUpperCase()} 富消息。`
  }

  async #receiveNotice(event: OneBotObject): Promise<void> {
    const now = this.#context.now()
    const noticeType = textValue(event['notice_type'])
    const subType = textValue(event['sub_type'])
    const groupId = oneBotStringId(event['group_id'])
    const userId = oneBotStringId(event['user_id']) ?? oneBotStringId(event['target_id'])
    const operatorId = oneBotStringId(event['operator_id'])
    const senderId = oneBotStringId(event['sender_id'])
    const targetId = oneBotStringId(event['target_id'])
    const messageId = oneBotStringId(event['message_id'])
    let activityKey: Parameters<AdapterConnectionHostContext['acceptChannelInbound']>[0]['activityKey']
    let kind: Parameters<AdapterConnectionHostContext['acceptChannelInbound']>[0]['kind'] = 'control'
    let reactionEmoji: string | undefined
    let reactionAdded = true

    if (noticeType === 'group_recall' || noticeType === 'friend_recall') {
      if (messageId && this.#isRecallEcho(messageId, userId, operatorId)) return
      activityKey = 'message-recalled'
      kind = 'message-deleted'
    } else if (noticeType === 'group_msg_emoji_like') {
      const likes = Array.isArray(event['likes']) ? oneBotObject(event['likes'][0]) : undefined
      reactionEmoji =
        oneBotStringId(event['emoji_id']) ?? oneBotStringId(event['emoji_type']) ?? oneBotStringId(likes?.['emoji_id'])
      reactionAdded = subType !== 'remove' && event['set'] !== false
      activityKey = reactionAdded ? 'message-reaction-added' : 'message-reaction-removed'
      kind = 'reaction'
      if (this.#isFeedbackEcho(messageId, reactionEmoji, reactionAdded, userId)) return
      if (!this.#config.captureMessageReactionEvents) return
    } else if (noticeType === 'notify' && subType === 'poke') {
      if (!this.#config.capturePokeEvents) return
      activityKey = 'member-poked'
    } else if ((noticeType === 'notify' && subType === 'profile_like') || noticeType === 'profile_like') {
      activityKey = 'profile-liked'
    } else if (noticeType === 'group_increase') {
      activityKey = 'member-joined'
      kind = 'member-updated'
    } else if (noticeType === 'group_decrease') {
      activityKey = 'member-left'
      kind = 'member-updated'
    } else if (noticeType === 'group_ban') {
      activityKey = subType === 'lift_ban' || numberValue(event['duration']) === 0 ? 'member-unmuted' : 'member-muted'
      kind = 'member-updated'
    } else if (noticeType === 'group_admin') {
      activityKey = subType === 'unset' ? 'member-admin-unset' : 'member-admin-set'
      kind = 'member-updated'
    } else if (noticeType === 'group_card') {
      activityKey = 'member-card-changed'
      kind = 'member-updated'
    } else if (noticeType === 'notify' && subType === 'title') {
      activityKey = 'member-title-changed'
      kind = 'member-updated'
    } else if (noticeType === 'notify' && (subType === 'group_name' || subType === 'group_name_change')) {
      activityKey = 'channel-name-changed'
    } else if (noticeType === 'group_upload') {
      activityKey = 'file-uploaded'
    } else if (noticeType === 'essence') {
      activityKey = subType === 'delete' || subType === 'remove' ? 'essence-removed' : 'essence-added'
    } else if (noticeType === 'friend_add') {
      activityKey = 'friend-added'
    } else return

    if (activityKey === 'profile-liked' || activityKey === 'friend-added') {
      const actorPlatformId = activityKey === 'profile-liked' ? (operatorId ?? userId ?? senderId) : undefined
      const subjectPlatformId = activityKey === 'friend-added' ? userId : undefined
      if (activityKey === 'profile-liked' && actorPlatformId === undefined) return
      if (activityKey === 'friend-added' && subjectPlatformId === undefined) return
      const ensured = new Map<string, Awaited<ReturnType<AdapterConnectionHostContext['identities']['ensure']>>>()
      const ensureIdentity = async (platformUserId: string | undefined) => {
        if (platformUserId === undefined) return undefined
        const existing = ensured.get(platformUserId)
        if (existing) return existing
        const identityId = await this.#context.identities.ensure({ platformUserId, observedAt: now })
        ensured.set(platformUserId, identityId)
        return identityId
      }
      const [actorIdentityId, subjectIdentityId] = await Promise.all([
        ensureIdentity(actorPlatformId),
        ensureIdentity(subjectPlatformId),
      ])
      const times = numberValue(event['times'])
      await this.#context.acceptConnectionInbound({
        connectionId: this.#context.connectionId,
        adapterKey: ONEBOT_11_ADAPTER_KEY,
        activityKey,
        summary:
          activityKey === 'profile-liked'
            ? `一名用户为账号资料点了${times && times > 1 ? ` ${times} 次` : ''}赞。`
            : '一名用户已成为该账号的好友。',
        ...(actorIdentityId === undefined ? {} : { actorIdentityId }),
        ...(subjectIdentityId === undefined ? {} : { subjectIdentityId }),
        sourceTimestamp: timestampMs(event['time'], now),
        receivedAt: now,
        dedupeKey: `onebot:${eventDigest(event)}`,
        ...(subType === undefined && times === undefined
          ? {}
          : { facts: { ...(subType === undefined ? {} : { subType }), ...(times === undefined ? {} : { times }) } }),
      })
      return
    }

    const directPeerId = userId ?? operatorId ?? senderId
    const channelPlatformId = groupId ? `group:${groupId}` : directPeerId ? `private:${directPeerId}` : undefined
    if (!channelPlatformId) return
    const displayHints = new Map<string, string>()
    const operatorNickname = compactNoticeText(event['operator_nick'])
    const cardNew = compactNoticeText(event['card_new'])
    if (operatorId && operatorNickname) displayHints.set(operatorId, operatorNickname)
    if (userId && cardNew) displayHints.set(userId, cardNew)
    const participantPlatformIds = [
      ...new Set([userId, operatorId, senderId, targetId].filter((id) => id !== undefined)),
    ]
    // The first event in a private chat may be a notice. Reuse its member lookup for the channel title.
    const memberNames = new Map(
      await Promise.all(
        participantPlatformIds.map(
          async (id) => [id, displayHints.get(id) ?? (await this.#noticeMemberName(id, groupId))] as const,
        ),
      ),
    )
    // An operator alone can identify the event's actor, but not the private chat's peer.
    const peerName =
      !groupId && userId && userId !== this.#requireClient().accountId && userId !== oneBotStringId(event['self_id'])
        ? memberNames.get(userId)
        : undefined
    const channelId = await this.#context.channels.ensure({
      platformChannelId: channelPlatformId,
      kind: groupId ? 'group' : 'direct',
      ...(peerName ? { displayName: peerName } : {}),
      observedAt: now,
    })
    if (groupId && activityKey === 'channel-name-changed') {
      const name =
        compactNoticeText(event['name_new']) ??
        compactNoticeText(event['group_name']) ??
        compactNoticeText(event['name'])
      if (name) await this.#context.channels.updateDisplayName(channelId, name)
    }

    const participantMembers = new Map<string, ChannelMemberId>()
    await Promise.all(
      participantPlatformIds.map(async (platformUserId) => {
        const displayName = memberNames.get(platformUserId)
        const memberId = await this.#context.members.ensure({
          channelId,
          platformUserId,
          ...(displayName ? { displayName } : {}),
          observedAt: this.#context.now(),
        })
        participantMembers.set(platformUserId, memberId)
      }),
    )

    const memberId = (platformUserId: string | undefined): ChannelMemberId | undefined =>
      platformUserId === undefined ? undefined : participantMembers.get(platformUserId)
    const memberParts = (platformUserId: string | undefined, fallback: string): MessagePart[] => {
      const resolved = memberId(platformUserId)
      return resolved ? [{ type: 'mention', memberId: resolved }] : [{ type: 'text', text: fallback }]
    }
    const sameMember = (left: string | undefined, right: string | undefined): boolean =>
      left !== undefined && right !== undefined && left === right

    const facts: Record<string, JsonValue> = {}
    if (subType) facts['subType'] = subType
    const subjectMemberId = memberId(userId)
    const operatorMemberId = memberId(operatorId)
    const targetMemberId = memberId(targetId)
    const senderActorMemberId = memberId(senderId)
    if (subjectMemberId) facts['subjectMemberId'] = subjectMemberId
    if (operatorMemberId) facts['operatorMemberId'] = operatorMemberId
    if (targetMemberId) facts['targetMemberId'] = targetMemberId
    if (senderActorMemberId) facts['senderMemberId'] = senderActorMemberId
    if (reactionEmoji) facts['reactionEmoji'] = reactionEmoji
    const durationSeconds = numberValue(event['duration'])
    if (durationSeconds !== undefined) facts['durationSeconds'] = durationSeconds
    const previousValue = compactNoticeText(event['card_old'])
    const newValue =
      cardNew ??
      compactNoticeText(event['title']) ??
      compactNoticeText(event['name_new']) ??
      compactNoticeText(event['name'])
    if (previousValue) facts['previousValue'] = previousValue
    if (newValue) facts['newValue'] = newValue

    let senderMemberId: ChannelMemberId | undefined
    let parts: MessagePart[]
    if (activityKey === 'message-recalled') {
      const actorId = operatorId ?? userId
      senderMemberId = memberId(actorId)
      parts = sameMember(actorId, userId)
        ? [...memberParts(actorId, '一名成员'), { type: 'text', text: ' 撤回了一条消息。' }]
        : operatorId
          ? [
              ...memberParts(operatorId, '一名管理员'),
              { type: 'text', text: ' 撤回了 ' },
              ...memberParts(userId, '一名成员'),
              { type: 'text', text: ' 的一条消息。' },
            ]
          : [...memberParts(userId, '一名成员'), { type: 'text', text: ' 撤回了一条消息。' }]
    } else if (activityKey === 'message-reaction-added' || activityKey === 'message-reaction-removed') {
      senderMemberId = memberId(userId)
      parts = [
        ...memberParts(userId, '一名成员'),
        {
          type: 'text',
          text: activityKey === 'message-reaction-added' ? ' 对一条消息添加了回应。' : ' 移除了一条消息的回应。',
        },
      ]
    } else if (activityKey === 'member-poked') {
      const actorId = senderId ?? userId
      senderMemberId = memberId(actorId)
      parts = [
        ...memberParts(actorId, '一名成员'),
        { type: 'text', text: ' 戳了戳 ' },
        ...memberParts(targetId, '另一名成员'),
        { type: 'text', text: '。' },
      ]
    } else if (activityKey === 'member-joined') {
      senderMemberId = memberId(userId)
      parts =
        subType === 'invite' && operatorId && !sameMember(operatorId, userId)
          ? [
              ...memberParts(userId, '一名成员'),
              { type: 'text', text: ' 受 ' },
              ...memberParts(operatorId, '一名成员'),
              { type: 'text', text: ' 邀请加入了频道。' },
            ]
          : subType === 'approve'
            ? [...memberParts(userId, '一名成员'), { type: 'text', text: ' 通过申请加入了频道。' }]
            : [...memberParts(userId, '一名成员'), { type: 'text', text: ' 加入了频道。' }]
    } else if (activityKey === 'member-left') {
      senderMemberId = memberId(subType === 'kick' || subType === 'kick_me' ? (operatorId ?? userId) : userId)
      parts =
        subType === 'disband'
          ? [{ type: 'text', text: '频道已被解散。' }]
          : (subType === 'kick' || subType === 'kick_me') && operatorId
            ? [
                ...memberParts(operatorId, '一名管理员'),
                { type: 'text', text: ' 将 ' },
                ...memberParts(userId, subType === 'kick_me' ? '机器人账号' : '一名成员'),
                { type: 'text', text: ' 移出了频道。' },
              ]
            : subType === 'kick' || subType === 'kick_me'
              ? [...memberParts(userId, '一名成员'), { type: 'text', text: ' 被移出了频道。' }]
              : [...memberParts(userId, '一名成员'), { type: 'text', text: ' 离开了频道。' }]
    } else if (activityKey === 'member-muted' || activityKey === 'member-unmuted') {
      senderMemberId = operatorMemberId ?? subjectMemberId
      const prefix = operatorId
        ? [...memberParts(operatorId, '一名管理员'), { type: 'text' as const, text: ' 将 ' }]
        : []
      const duration = durationLabel(durationSeconds)
      parts = [
        ...prefix,
        ...memberParts(userId, '一名成员'),
        {
          type: 'text',
          text:
            activityKey === 'member-muted'
              ? `${operatorId ? '' : ' 被'}禁言${duration ? ` ${duration}` : ''}。`
              : `${operatorId ? '' : ' 被'}解除了禁言。`,
        },
      ]
    } else if (activityKey === 'member-admin-set' || activityKey === 'member-admin-unset') {
      senderMemberId = subjectMemberId
      parts = [
        ...memberParts(userId, '一名成员'),
        {
          type: 'text',
          text: activityKey === 'member-admin-set' ? ' 被设为管理员。' : ' 不再担任管理员。',
        },
      ]
    } else if (activityKey === 'member-card-changed') {
      senderMemberId = subjectMemberId
      parts =
        previousValue && cardNew
          ? [
              ...memberParts(userId, '一名成员'),
              { type: 'text', text: ` 将群名片从「${previousValue}」改为「${cardNew}」。` },
            ]
          : cardNew
            ? [...memberParts(userId, '一名成员'), { type: 'text', text: ` 将群名片改为「${cardNew}」。` }]
            : previousValue
              ? [...memberParts(userId, '一名成员'), { type: 'text', text: ` 清除了群名片「${previousValue}」。` }]
              : [...memberParts(userId, '一名成员'), { type: 'text', text: ' 修改了群名片。' }]
    } else if (activityKey === 'member-title-changed') {
      senderMemberId = subjectMemberId
      const title = compactNoticeText(event['title'])
      parts = title
        ? [...memberParts(userId, '一名成员'), { type: 'text', text: ` 获得了群头衔「${title}」。` }]
        : [...memberParts(userId, '一名成员'), { type: 'text', text: ' 的群头衔发生了变化。' }]
    } else if (activityKey === 'channel-name-changed') {
      senderMemberId = subjectMemberId
      const name =
        compactNoticeText(event['name_new']) ??
        compactNoticeText(event['group_name']) ??
        compactNoticeText(event['name'])
      parts = name
        ? [...memberParts(userId, '一名管理员'), { type: 'text', text: ` 将频道名称改为「${name}」。` }]
        : [{ type: 'text', text: '频道名称发生了变化。' }]
    } else if (activityKey === 'essence-added' || activityKey === 'essence-removed') {
      senderMemberId = operatorMemberId ?? subjectMemberId
      parts = [
        ...memberParts(operatorId ?? userId, '一名管理员'),
        { type: 'text', text: ' 将 ' },
        ...memberParts(userId, '一名成员'),
        {
          type: 'text',
          text: activityKey === 'essence-added' ? ' 的一条消息设为精华。' : ' 的一条消息取消了精华。',
        },
      ]
    } else {
      senderMemberId = subjectMemberId
      parts = [{ type: 'text', text: '收到一条频道事件。' }]
    }

    let assetOccurrences: { readonly partIndex: number; readonly assetId: AssetId }[] | undefined
    if (activityKey === 'file-uploaded' && groupId) {
      const file = oneBotObject(event['file'])
      const fileId = oneBotStringId(file?.['id'])
      const busid = oneBotStringId(file?.['busid'])
      const fileName = compactNoticeText(file?.['name'], 200)
      const fileSize = numberValue(file?.['size'])
      senderMemberId = subjectMemberId
      if (fileSize !== undefined) facts['fileSize'] = fileSize
      if (fileId && busid) {
        try {
          const response = oneBotObject(
            await this.#requireClient().call('get_group_file_url', {
              group_id: groupId,
              file_id: fileId,
              busid,
            }),
          )
          const url = textValue(response?.['url'])
          if (url) {
            const asset = await this.#downloadAsset(url)
            parts = [
              ...memberParts(userId, '一名成员'),
              { type: 'text', text: ' 上传了文件：' },
              { type: 'file', assetId: asset.assetId, ...(fileName ? { name: fileName } : {}) },
            ]
            assetOccurrences = [{ partIndex: parts.length - 1, assetId: asset.assetId }]
          }
        } catch {
          // The durable rich summary remains when this protocol endpoint cannot provide a safe URL.
        }
      }
      if (assetOccurrences === undefined) {
        const detail = [fileName ? `「${fileName}」` : '一个文件', byteSizeLabel(fileSize)].filter(Boolean).join(' · ')
        parts = [...memberParts(userId, '一名成员'), { type: 'text', text: ` 上传了${detail}。` }]
      }
    }
    await this.#context.acceptChannelInbound({
      connectionId: this.#context.connectionId,
      channelId,
      adapterKey: ONEBOT_11_ADAPTER_KEY,
      kind,
      activityKey,
      ...(messageId === undefined ? {} : { targetPlatformMessageId: messageId }),
      ...(senderMemberId === undefined ? {} : { senderMemberId }),
      parts,
      platformTimestamp: timestampMs(event['time'], now),
      receivedAt: now,
      dedupeKey: `onebot:${eventDigest(event)}`,
      ...(Object.keys(facts).length === 0 ? {} : { facts }),
      ...(assetOccurrences === undefined ? {} : { assetOccurrences }),
    })
  }

  async #noticeMemberName(platformUserId: string, groupId: string | undefined): Promise<string | undefined> {
    if (groupId) {
      try {
        const info = oneBotObject(
          await this.#requireClient().call('get_group_member_info', {
            group_id: groupId,
            user_id: platformUserId,
            no_cache: true,
          }),
        )
        const displayName = compactNoticeText(info?.['card']) ?? compactNoticeText(info?.['nickname'])
        if (displayName) return displayName
      } catch {
        // A member may already have left the group; fall back to stranger info below.
      }
    }
    return this.#lookupNickname(platformUserId)
  }

  async #lookupNickname(
    platformUserId: string,
    options: { readonly timeoutMs?: number } = {},
  ): Promise<string | undefined> {
    try {
      const info = oneBotObject(
        await this.#requireClient().call('get_stranger_info', { user_id: platformUserId, no_cache: false }, options),
      )
      const id = oneBotStringId(info?.['user_id'])
      return id && id !== platformUserId ? undefined : compactNoticeText(info?.['nickname'])
    } catch {
      // Missing profile data must not prevent delivery or clear the last observed name.
      return undefined
    }
  }

  /** Asks the protocol endpoint for a file's download address when the segment only carries its id. */
  async #fileUrl(data: OneBotObject, channelId: ChannelId): Promise<string | undefined> {
    const fileId = oneBotStringId(data['file_id'])
    if (!fileId) return undefined
    const target = await this.#resolveTarget(channelId)
    if (!target) return undefined
    const busid = oneBotStringId(data['busid'])
    try {
      const response = oneBotObject(
        target.kind === 'group'
          ? await this.#requireClient().call('get_group_file_url', {
              group_id: target.id,
              file_id: fileId,
              ...(busid ? { busid } : {}),
            })
          : await this.#requireClient().call('get_private_file_url', { file_id: fileId }),
      )
      return textValue(response?.['url'])
    } catch {
      return undefined
    }
  }

  async #downloadAsset(rawUrl: string) {
    const remote = await this.#context.assets.fetchRemoteBytes({
      url: rawUrl,
      maxBytes: MAX_ASSET_BYTES,
      allowHttp: true,
    })
    return this.#context.assets.importBytes({
      bytes: remote.bytes,
      ...(remote.declaredMediaType ? { declaredMediaType: remote.declaredMediaType } : {}),
    })
  }

  async #resolveTarget(channelId: ChannelId) {
    const platformChannelId = await this.#context.channels.resolvePlatformChannelId(channelId)
    return platformChannelId ? targetFromPlatformChannel(platformChannelId) : undefined
  }

  async #privateSourceGroup(channelId: ChannelId): Promise<string | undefined> {
    const source = oneBotObject(await this.#context.state.load(`private-source/${channelId}`))
    return oneBotStringId(source?.['groupId'])
  }

  async #setProcessingFeedback(
    channelId: ChannelId,
    platformMessageId: string,
    set: boolean,
  ): Promise<AdapterInteractionOutcome> {
    const target = await this.#resolveTarget(channelId)
    if (target?.kind !== 'group') return { status: 'unsupported', message: 'OneBot 处理中回应只用于群聊。' }
    const client = this.#client
    if (!client) return { status: 'failed', message: 'OneBot Runtime 尚未启动。' }
    const key = this.#feedbackKey(platformMessageId, FEEDBACK_EMOJI_ID, set)
    this.#feedbackEchoes.set(key, this.#context.now() + 15_000)
    try {
      await client.callOptional('set_msg_emoji_like', {
        message_id: platformMessageId,
        emoji_id: FEEDBACK_EMOJI_ID,
        set,
      })
      return { status: 'succeeded' }
    } catch (error) {
      this.#feedbackEchoes.delete(key)
      return actionOutcome(error)
    }
  }

  #isFeedbackEcho(
    messageId: string | undefined,
    emojiId: string | undefined,
    added: boolean,
    userId: string | undefined,
  ): boolean {
    if (!messageId || !emojiId || (userId && userId !== this.#client?.accountId)) return false
    return this.#feedbackEchoes.has(this.#feedbackKey(messageId, emojiId, added))
  }

  #feedbackKey(messageId: string, emojiId: string, set: boolean): string {
    return `${messageId}:${emojiId}:${set ? 'add' : 'remove'}`
  }

  #expireFeedbackEchoes(): void {
    const now = this.#context.now()
    for (const [key, expiresAt] of this.#feedbackEchoes) if (expiresAt <= now) this.#feedbackEchoes.delete(key)
    for (const [key, expiresAt] of this.#recallEchoes) if (expiresAt <= now) this.#recallEchoes.delete(key)
  }

  #isRecallEcho(messageId: string, userId: string | undefined, operatorId: string | undefined): boolean {
    if (!this.#recallEchoes.has(messageId)) return false
    const accountId = this.#client?.accountId
    return accountId !== undefined && (userId === accountId || operatorId === accountId)
  }

  #requireClient(): OneBotWebSocketClient {
    if (!this.#client) throw new OneBotActionError('OneBot Runtime 尚未启动。', 'transient', false)
    return this.#client
  }
}

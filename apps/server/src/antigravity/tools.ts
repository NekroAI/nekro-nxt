import type { McpServer, ToolCallback } from '@modelcontextprotocol/server'
import { AssetIdSchema, ChannelMemberIdSchema, LogicalMessageIdSchema, type MessagePart } from '@nekro-nxt/contracts'
import type { AgentSessionDriver, ChannelRuntime } from '@nekro-nxt/channel-runtime'
import { z } from 'zod'
import {
  type AgentCommunicationPort,
  normalizeChannelMessageParts,
  readHistoryText,
  searchHistoryText,
  readChannelAssetText,
  ASSET_READ_TEXT_HARD_MAX_BYTES,
} from '../index.js'
import { AcpToolError, fields, type ToolBlock } from './tool-results.js'
import { registerSchedule } from './schedule.js'
import type { DshHostRuntime } from '../index.js'
import type { SecretRegistry } from '../secret-registry.js'
import type { AcpChannel } from './channel.js'

export type AcpPort = Pick<ChannelRuntime, 'retractChannelMessage' | 'nudgeChannelMember'> &
  Pick<AgentCommunicationPort, 'sendMessage'> & {
    secrets?: Pick<SecretRegistry, 'containsValue' | 'redact'>
    childrenChanged?: () => void
    mountTools?: DshHostRuntime['mountAcpTools']
    schedule?: Parameters<typeof registerSchedule>[2]
  }
export type Delivery = { parts: MessagePart[]; replyTo?: z.output<typeof LogicalMessageIdSchema> }
type Opening = Parameters<AgentSessionDriver['createSession']>[0]
export type Execute = (
  name: string,
  action: (context: {
    id: string
    respond: (message?: Delivery) => Promise<string>
    signal: AbortSignal
  }) => Promise<string | ToolBlock[]> | string,
  args?: unknown,
) => Promise<ToolBlock[]>

export type Register = <T extends z.ZodObject>(
  name: string,
  config: { description: string; inputSchema: T },
  callback: ToolCallback<T>,
) => void

const pageSize = 1500
// Count Unicode code points. Always return a cursor for omitted text, even for one very long line.
function textPage(text: string, offset: number, limit: number) {
  let index = 0
  let page = ''
  for (const character of text) {
    if (index >= offset + limit)
      return '〔下一页 nextOffset=' + index + '，用同一 assetId 和 offset=' + index + ' 继续读取〕\n' + page
    if (index >= offset) page += character
    index++
  }
  if (offset > index) throw new AcpToolError('offset 超出正文范围。')
  return offset === 0 ? page || '〔空文件〕' : '〔已到文末〕\n' + page
}

const pairedCursor = (args: { beforeOccurredAt?: number | undefined; beforeSourceId?: string | undefined }) =>
  (args.beforeOccurredAt === undefined) === (args.beforeSourceId === undefined)

const historyHint =
  '可选 limit（1–40）、sender、since、until、withinHours。翻页时一起填 beforeOccurredAt 和 beforeSourceId。'
const text = z.string().trim().min(1).max(4000)
const part = z.union([
  z.strictObject({ type: z.literal('text').optional(), text }),
  z.strictObject({ type: z.literal('mention'), memberId: ChannelMemberIdSchema }),
  z.strictObject({ type: z.literal('quote'), messageId: LogicalMessageIdSchema }),
  z.strictObject({ type: z.literal('image'), assetId: AssetIdSchema, alt: z.string().max(512).optional() }),
  z.strictObject({ type: z.literal('file'), assetId: AssetIdSchema, name: z.string().max(256).optional() }),
  z.strictObject({ type: z.literal('audio'), assetId: AssetIdSchema }),
])
const filter = {
  limit: z.number().int().min(1).max(40).optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  withinHours: z.number().positive().optional(),
  sender: z.string().optional(),
  beforeOccurredAt: z.number().int().nonnegative().optional(),
  beforeSourceId: z.string().trim().min(1).optional(),
}

export function registerChannelTools(
  server: McpServer,
  owner: Opening,
  channel: AcpChannel,
  port: AcpPort,
  execute: Execute,
  host?: Awaited<ReturnType<DshHostRuntime['mountAcpTools']>>,
) {
  const { channelId, episodeId } = owner
  const scope = { channelId, history: channel.repository, members: channel.members }
  const direct = new Map<string, () => unknown>()
  const register: Register = (name, config, callback) => {
    direct.set(name, () => ({
      name,
      direct: true,
      description: config.description,
      parameters: z.toJSONSchema(config.inputSchema, { io: 'input' }),
    }))
    server.registerTool(name, config, callback)
  }
  const invoke = async (name: string, action: Parameters<Execute>[1], args?: unknown) => {
    try {
      return { content: await execute(name, action, args) }
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: error instanceof AcpToolError ? error.message : '操作未完成，请核对当前频道的对象和参数。',
          },
        ],
      }
    }
  }
  if (host) {
    register(
      'list_nxt_tools',
      {
        description:
          '按 query 查可用工具。返回 nextOffset 时用 offset 继续查。传 name 查完整参数，含频道工具。标有 direct 的工具直接调用，其他用 call_nxt_tool。',
        inputSchema: z.strictObject({
          name: z.string().max(200).optional(),
          query: z.string().max(100).optional(),
          offset: z.number().int().nonnegative().optional(),
        }),
      },
      (args) =>
        invoke(
          'list_nxt_tools',
          () => {
            const schemas = host.schemas()
            if (args.name)
              return JSON.stringify(
                direct.get(args.name)?.() ?? schemas.find((t) => t.name === args.name) ?? { error: '未找到工具' },
              )
            const query = args.query?.toLowerCase() ?? ''
            const offset = args.offset ?? 0
            const list = schemas.filter((t) => (t.name + ' ' + t.description).toLowerCase().includes(query))
            const tools = []
            let size = 0
            for (const tool of list.slice(offset, offset + 30)) {
              const item = { name: tool.name, description: tool.description.slice(0, 100), ...fields(tool.parameters) }
              size += JSON.stringify(item).length
              if (size > 4000 && tools.length) break
              tools.push(item)
            }
            const next = offset + tools.length
            return JSON.stringify({ total: list.length, tools, ...(next < list.length ? { nextOffset: next } : {}) })
          },
          args,
        ),
    )
    register(
      'call_nxt_tool',
      {
        description:
          '执行 list_nxt_tools 中的工具。name 填工具名，args 按该工具的参数定义填写。只通过 send_channel_message 发送频道消息。',
        inputSchema: z.strictObject(
          {
            name: z.string().min(1).max(200),
            args: z.record(z.string(), z.unknown()).default({}),
          },
          { error: '请填 name 和 args。args 是工具参数对象，不用 parameters。' },
        ),
      },
      ({ name, args }) => {
        if (!host.schemas().some((tool) => tool.name === name)) {
          // A resumed conversation may still remember the former DeepSeek tool.
          const message =
            name === 'web_search'
              ? channel.repository.getAgentRevision(owner.agentRevisionId)?.capabilities.webSearch
                ? '请直接调用内置的 search_web 搜索公开资料。'
                : '网页搜索已关闭。'
              : '工具不可用，请重新查询 list_nxt_tools。'
          return invoke(
            'call_nxt_tool',
            () => {
              throw new AcpToolError(message)
            },
            { name },
          )
        }
        return invoke(name, ({ id, signal }) => host.run(name, args, id, signal), args)
      },
    )
  }
  if (channel.supportsImage)
    register(
      'asset_inspect_image',
      {
        description: '按 assetId 查看当前频道的历史图片，单张最多 4 MiB。',
        inputSchema: z.strictObject({ assetId: AssetIdSchema }),
      },
      (args) => invoke('asset_inspect_image', async () => [await channel.inspectImage(channelId, args.assetId)], args),
    )
  if (port.schedule && channel.repository.getAgentRevision(owner.agentRevisionId)?.capabilities.scheduledTasks)
    registerSchedule(register, owner, port.schedule, invoke)
  register(
    'send_channel_message',
    {
      description:
        '向当前频道发一条消息。纯文字填 text，混合内容填 parts，引用回复可填 replyTo。每轮最多五条不同的消息。',
      inputSchema: z.strictObject({
        text: text.optional(),
        parts: z.array(part).min(1).max(24).optional(),
        replyTo: LogicalMessageIdSchema.optional(),
      }),
    },
    (args) => {
      if ((args.text === undefined) === (args.parts === undefined))
        return { isError: true, content: [{ type: 'text', text: 'text: 纯文字填 text，混合内容填 parts，二选一。' }] }
      return invoke(
        'send_channel_message',
        ({ respond }) => {
          const parts = normalizeChannelMessageParts(args.parts ?? [{ text: args.text }])
          channel.checkOutbound(channelId, parts, args.replyTo)
          return respond({ parts: [...parts], ...(args.replyTo ? { replyTo: args.replyTo } : {}) })
        },
        args,
      )
    },
  )
  register('finish_channel_turn', { description: '本轮无需再发言，结束回应。', inputSchema: z.strictObject({}) }, () =>
    invoke('finish_channel_turn', ({ respond }) => respond()),
  )
  register(
    'conversation_history_read',
    {
      description: '按时间和发言人翻阅当前频道的消息。' + historyHint,
      inputSchema: z.strictObject(filter, { error: historyHint }).refine(pairedCursor, historyHint),
    },
    (args) => invoke('conversation_history_read', () => readHistoryText(scope, args, Date.now()), args),
  )
  register(
    'conversation_history_search',
    {
      description: '必填 query，在当前频道按关键词搜索消息。' + historyHint,
      inputSchema: z
        .strictObject({ ...filter, query: z.string().trim().min(1).max(256) }, { error: '必填 query。' + historyHint })
        .refine(pairedCursor, historyHint),
    },
    (args) => invoke('conversation_history_search', () => searchHistoryText(scope, args, Date.now()).text, args),
  )
  register(
    'asset_read_text',
    {
      description:
        '按 assetId 读取本频道的 UTF-8 文本附件（最多 1 MiB）。可选 offset（从 0 开始的字符位置）、limit（1–1500）。返回 nextOffset 时用它作下一次的 offset。',
      inputSchema: z.strictObject(
        {
          assetId: AssetIdSchema,
          offset: z.number().int().min(0).max(ASSET_READ_TEXT_HARD_MAX_BYTES).optional(),
          limit: z.number().int().min(1).max(pageSize).optional(),
        },
        { error: '必填 assetId，可选 offset 和 limit。' },
      ),
    },
    (args) =>
      invoke(
        'asset_read_text',
        async () => {
          const { text } = await readChannelAssetText({
            channelId,
            assetId: args.assetId,
            assets: channel.repository,
            assetService: channel.assets,
            maxBytes: ASSET_READ_TEXT_HARD_MAX_BYTES,
          }).catch(() => {
            throw new AcpToolError('请确认附件属于当前频道，是 1 MiB 以内的 UTF-8 文本。')
          })
          // Redact before slicing so a page boundary cannot split a protected value.
          return textPage(port.secrets?.redact(text) ?? text, args.offset ?? 0, args.limit ?? pageSize)
        },
        args,
      ),
  )
  register(
    'retract_channel_message',
    {
      description: '撤回自己在本频道发出的消息。',
      inputSchema: z.strictObject({ logicalMessageId: LogicalMessageIdSchema }),
    },
    ({ logicalMessageId }) =>
      invoke(
        'retract_channel_message',
        async ({ id }) =>
          (await port.retractChannelMessage({ episodeId, logicalMessageId, clientRequestId: id })).status,
        { logicalMessageId },
      ),
  )
  register(
    'nudge_channel_member',
    { description: '戳一戳当前频道成员。', inputSchema: z.strictObject({ memberId: ChannelMemberIdSchema }) },
    ({ memberId }) =>
      invoke(
        'nudge_channel_member',
        async ({ id }) => {
          channel.requireMember(channelId, memberId)
          return (await port.nudgeChannelMember({ episodeId, memberId, clientRequestId: id })).status
        },
        { memberId },
      ),
  )
  register(
    'notes_update',
    {
      description: '替换本频道的笔记。指定 about 时仅替换该成员的备注。空文本清除。',
      inputSchema: z.strictObject({ text: z.string().max(4000), about: ChannelMemberIdSchema.optional() }),
    },
    (args) =>
      invoke(
        'notes_update',
        () => {
          if (args.about) {
            channel.requireMember(channelId, args.about)
            channel.prompts.saveMemberNote({ channelId, memberId: args.about, by: 'agent', text: args.text })
          } else channel.prompts.updateNotesByAgent(channelId, args.text)
          return '已更新。'
        },
        args,
      ),
  )
}

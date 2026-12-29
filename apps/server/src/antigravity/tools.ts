import type { McpServer } from '@modelcontextprotocol/server'
import { AssetIdSchema, ChannelMemberIdSchema, LogicalMessageIdSchema, type MessagePart } from '@nekro-nxt/contracts'
import type { AgentSessionDriver, ChannelRuntime } from '@nekro-nxt/channel-runtime'
import { z } from 'zod'
import {
  type AgentCommunicationPort,
  normalizeChannelMessageParts,
  readHistoryText,
  searchHistoryText,
  readChannelAssetText,
} from '../index.js'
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
  }) => Promise<string> | string,
  args?: unknown,
) => Promise<string>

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
  beforeSourceId: z.string().min(1).optional(),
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
  const invoke = async (name: string, action: Parameters<Execute>[1], args?: unknown) => {
    try {
      return { content: [{ type: 'text' as const, text: await execute(name, action, args) }] }
    } catch {
      return {
        isError: true,
        content: [{ type: 'text' as const, text: '操作未完成，请检查当前频道的对象、权限和本轮状态。' }],
      }
    }
  }
  if (host) {
    server.registerTool(
      'list_nxt_tools',
      {
        description: '列出当前频道已授权的 NXT 工具。按关键词查工具名和说明，传 name 获取指定工具的完整参数定义。',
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
            if (args.name) return JSON.stringify(schemas.find((t) => t.name === args.name) ?? { error: '未找到工具' })
            const query = args.query?.toLowerCase() ?? ''
            const offset = args.offset ?? 0
            const list = schemas.filter((t) => (t.name + ' ' + t.description).toLowerCase().includes(query))
            return JSON.stringify({
              total: list.length,
              tools: list
                .slice(offset, offset + 30)
                .map((t) => ({ name: t.name, description: t.description.slice(0, 240) })),
            })
          },
          args,
        ),
    )
    server.registerTool(
      'call_nxt_tool',
      {
        description:
          '执行 list_nxt_tools 中的工具。name 填工具名，args 按该工具的参数定义填写。只通过 send_channel_message 发送频道消息。',
        inputSchema: z.strictObject({
          name: z.string().min(1).max(200),
          args: z.record(z.string(), z.unknown()).default({}),
        }),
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
          return { isError: true, content: [{ type: 'text' as const, text: message }] }
        }
        return invoke(name, ({ id, signal }) => host.run(name, args, id, signal), args)
      },
    )
  }
  if (channel.supportsImage)
    server.registerTool(
      'asset_inspect_image',
      {
        description: '按 assetId 查看当前频道的历史图片，单张最多 4 MiB。',
        inputSchema: z.strictObject({ assetId: AssetIdSchema }),
      },
      async (args) => {
        let image: Awaited<ReturnType<typeof channel.inspectImage>> | undefined
        const result = await invoke(
          'asset_inspect_image',
          async () => {
            image = await channel.inspectImage(channelId, args.assetId)
            return '已查看频道图片。'
          },
          args,
        )
        return image && !result.isError ? { content: [image] } : result
      },
    )
  if (port.schedule && channel.repository.getAgentRevision(owner.agentRevisionId)?.capabilities.scheduledTasks)
    registerSchedule(server, owner, port.schedule, invoke)
  server.registerTool(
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
  server.registerTool(
    'finish_channel_turn',
    { description: '本轮无需再发言，结束回应。', inputSchema: z.strictObject({}) },
    () => invoke('finish_channel_turn', ({ respond }) => respond()),
  )
  server.registerTool(
    'conversation_history_read',
    { description: '按时间和发言人翻阅当前频道的消息。', inputSchema: z.strictObject(filter) },
    (args) => invoke('conversation_history_read', () => readHistoryText(scope, args, Date.now()), args),
  )
  server.registerTool(
    'conversation_history_search',
    {
      description: '在当前频道按关键词搜索消息。',
      inputSchema: z.strictObject({ ...filter, query: z.string().trim().min(1).max(256) }),
    },
    (args) => invoke('conversation_history_search', () => searchHistoryText(scope, args, Date.now()).text, args),
  )
  server.registerTool(
    'asset_read_text',
    {
      description: '读取本频道可访问的文本附件，最大 64 KiB。',
      inputSchema: z.strictObject({ assetId: AssetIdSchema }),
    },
    ({ assetId }) =>
      invoke(
        'asset_read_text',
        async () =>
          (
            await readChannelAssetText({
              channelId,
              assetId,
              assets: channel.repository,
              assetService: channel.assets,
              maxBytes: 65536,
            })
          ).text,
        { assetId },
      ),
  )
  server.registerTool(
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
  server.registerTool(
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
  server.registerTool(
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

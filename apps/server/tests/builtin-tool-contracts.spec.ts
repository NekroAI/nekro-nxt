import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import {
  assertObjectJsonSchema,
  renderToolsSdk,
  ToolRuntime,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import {
  AgentIdSchema,
  AssetIdSchema,
  ChannelIdSchema,
  EpisodeIdSchema,
  ExtensionIdSchema,
  LogicalMessageIdSchema,
  parseJsonValue,
  SubConversationIdSchema,
} from '@nekro-nxt/contracts'
import { AssetService, CoreService } from '@nekro-nxt/core'
import { openMigratedCoreDatabase, SqliteCoreRepository } from '@nekro-nxt/storage-sqlite'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { zipSync } from 'fflate'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { assetSaveToWorkspaceTool } from '../src/asset-save-tool.ts'
import { audioTranscribeTool } from '../src/audio-transcribe-tool.ts'
import { communityBrowseTools } from '../src/community-agent-tools.ts'
import { communityDocsMediaTool, communityDocsTools } from '../src/community-docs-tools.ts'
import { mountDynamicCordisTools } from '../src/dynamic-cordis-tools.ts'
import { extensionAgentTools } from '../src/extension-governance/agent-tools.ts'
import { extensionReferenceTool } from '../src/extension-reference-tool.ts'
import { feedbackTools, FeedbackTurnOrigin } from '../src/feedback-tools.ts'
import { hostRestartTool } from '../src/host-restart.ts'
import {
  assetCreateTool,
  assetDeleteTool,
  assetInspectImagesTool,
  assetReadTextTool,
  channelCommunicationTool,
  finishChannelTurnTool,
  historyTools,
  notesUpdateTool,
  nudgeChannelMemberTool,
  retractChannelMessageTool,
  scheduledTaskTools,
} from '../src/index.ts'
import { productVersionTool } from '../src/product-version-tool.ts'
import { ScheduledTasks } from '../src/scheduled-tasks.ts'
import { NekroAssetAttachmentStore } from '../src/session-image-context.ts'
import { subConversationTools } from '../src/sub-conversation-tools.ts'
import { mountWorkspaceFileTools } from '../src/workspace-file-tools.ts'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const makeExec = (agent?: unknown): ToolRunContext =>
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Unit tests pass only fields read by the tool.
  ({
    agent: agent ?? { id: 'ses_UNIT', session: { append: () => undefined } },
    callId: 'call_UNIT',
    signal: new AbortController().signal,
    concludeTurn: vi.fn(),
    deferContext: vi.fn(),
  }) as unknown as ToolRunContext

describe('built-in tool parameter contracts and placeholder handling', () => {
  it('cleans optional placeholders on send_channel_message, retract, and nudge without weakening conflicts', async () => {
    const sent: unknown[] = []
    const retracted: unknown[] = []
    const nudged: unknown[] = []
    const channelId = ChannelIdSchema.parse('chn_CONTRACT')
    const episodeId = EpisodeIdSchema.parse('eps_CONTRACT')
    const communication = {
      sendMessage: (input: unknown) => {
        sent.push(input)
        return Promise.resolve({
          status: 'sent' as const,
          receipts: [],
          logicalMessageId: LogicalMessageIdSchema.parse('msg_SENT'),
        })
      },
      retractMessage: (input: unknown) => {
        retracted.push(input)
        return Promise.resolve({ intentId: 'out_1', status: 'succeeded' as const, message: '已撤回。' })
      },
      nudgeMember: (input: unknown) => {
        nudged.push(input)
        return Promise.resolve({ intentId: 'out_2', status: 'succeeded' as const, message: '已戳一戳。' })
      },
    }
    const sendTool = channelCommunicationTool(episodeId, channelId, { canAccessAsset: () => true }, communication)
    const exec = makeExec()

    await sendTool.execute(
      {
        target: { type: 'current' },
        replyTo: '   ',
        clientRequestId: '',
        parts: [
          { type: undefined, text: '简写空类型', memberId: '  ' },
          { type: 'image', assetId: 'ast_SAMPLE', alt: null, text: '   ' },
          { type: 'image', assetId: 'ast_SAMPLE', alt: '' },
          { type: 'file', assetId: 'ast_SAMPLE', name: null, text: '' },
        ],
      },
      exec,
    )
    expect(sent[0]).toMatchObject({
      episodeId,
      clientRequestId: `${episodeId}:call_UNIT`,
      parts: [
        { type: 'text', text: '简写空类型' },
        { type: 'image', assetId: 'ast_SAMPLE' },
        { type: 'image', assetId: 'ast_SAMPLE', alt: '' },
        { type: 'file', assetId: 'ast_SAMPLE' },
      ],
    })
    expect(isRecord(sent[0]) && Object.hasOwn(sent[0], 'replyTo')).toBe(false)

    await sendTool.execute(
      { target: { type: 'current' }, replyTo: null, clientRequestId: null, parts: [{ text: '空值占位' }] },
      exec,
    )
    expect(sent[1]).toMatchObject({ clientRequestId: `${episodeId}:call_UNIT` })
    expect(isRecord(sent[1]) && Object.hasOwn(sent[1], 'replyTo')).toBe(false)

    await expect(
      sendTool.execute({ target: { type: 'current' }, parts: [{ type: '', text: '非法空type' }] }, exec),
    ).rejects.toThrow('parts[0].type 可选')
    await expect(
      sendTool.execute(
        { target: { type: 'current' }, parts: [{ type: 'file', assetId: undefined, name: 'a.txt' }] },
        exec,
      ),
    ).rejects.toThrow('缺少 assetId')

    const retractTool = retractChannelMessageTool(episodeId, communication)
    await retractTool.execute({ logicalMessageId: 'msg_TARGET', clientRequestId: '  ' }, exec)
    expect(retracted[0]).toEqual({
      episodeId,
      logicalMessageId: 'msg_TARGET',
      clientRequestId: `${episodeId}:call_UNIT`,
    })

    const nudgeTool = nudgeChannelMemberTool(episodeId, communication)
    await nudgeTool.execute({ memberId: 'mbr_TARGET', clientRequestId: null }, exec)
    expect(nudged[0]).toEqual({
      episodeId,
      memberId: 'mbr_TARGET',
      clientRequestId: `${episodeId}:call_UNIT`,
    })
  })

  it('shares a single preview argument cleaner between execute and output.render on asset_inspect_images', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-inspect-render-'))
    temporaryDirectories.push(root)
    const database = await openMigratedCoreDatabase(':memory:')
    try {
      const repository = new SqliteCoreRepository(database)
      const assetService = new AssetService(repository, path.join(root, 'assets'))
      const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#3a9' } })
        .png()
        .toBuffer()
      await writeFile(path.join(root, 'preview.png'), png)
      const attachments = new NekroAssetAttachmentStore(new Context(), {
        assets: repository,
        assetService,
        requestImageRoot: path.join(root, 'request-images'),
      })
      const tool = assetInspectImagesTool({
        channelId: ChannelIdSchema.parse('chn_PREVIEW'),
        assets: repository,
        assetService,
        workspace: root,
        attachments,
        llm: new LlmRuntime(new Context()),
        supportsImage: true,
        defaultDetail: 'auto',
      })
      const rawArgs = {
        images: [{ path: 'preview.png', assetId: '', focus: '核对颜色' }],
        question: '  ',
        detail: null,
      }
      const value = await tool.execute(
        rawArgs,
        makeExec({ session: { append: () => undefined, deriveMessages: () => [] } }),
      )
      const rendered = tool.output.render(rawArgs, parseJsonValue(value))
      const text = rendered
        .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
      expect(text).toContain('关注：核对颜色')
      expect(rendered.some((block) => block.type === 'image')).toBe(true)
    } finally {
      database.close()
    }
  })

  it('handles optional placeholders on notes_update, finish_channel_turn, asset_read_text, and asset_save_to_workspace', async () => {
    const channelId = ChannelIdSchema.parse('chn_CORE')
    const notesUpdated: string[] = []
    const notes = notesUpdateTool(
      channelId,
      {
        updateNotesByAgent: (_chn, content) => {
          notesUpdated.push(content)
          return {
            channelId,
            kind: 'notes' as const,
            document: { version: 1 as const, segments: [{ type: 'text' as const, text: content }] },
            locked: false,
            revision: 1,
            updatedAt: 1,
            updatedBy: 'agent' as const,
          }
        },
        saveMemberNote: () => undefined,
      },
      { getChannelMember: () => undefined },
    )
    // `about: null` maps to channel notes while `content: ""` is preserved to clear notes.
    await notes.execute({ about: null, content: '', reason: '清空过时群笔记' }, makeExec())
    expect(notesUpdated).toEqual([''])

    const waited: number[] = []
    const finish = finishChannelTurnTool(() => false, {
      episodeId: EpisodeIdSchema.parse('eps_CORE'),
      request: ({ seconds }) => {
        waited.push(seconds)
        return { accepted: true, seconds }
      },
    })
    await expect(
      finish.execute({ outcome: 'response-complete', reason: '已完成', seconds: '' }, makeExec()),
    ).resolves.toMatchObject({
      outcome: 'response-complete',
    })
    await expect(
      finish.execute({ outcome: 'waiting-for-more', reason: '等下一句', seconds: null }, makeExec()),
    ).resolves.toMatchObject({
      outcome: 'waiting-for-more',
      waiting: { seconds: 20 },
    })
    expect(waited).toEqual([20])

    const root = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-asset-ops-'))
    temporaryDirectories.push(root)
    const database = await openMigratedCoreDatabase(':memory:')
    try {
      const repository = new SqliteCoreRepository(database)
      const assetService = new AssetService(repository, path.join(root, 'assets'))
      const core = new CoreService(repository, {
        now: () => 1,
        nextUlid: (() => {
          let n = 0
          return () => `A${++n}`
        })(),
      })
      const connection = core.createConnection({ adapterKey: 'fixture-asset', config: {} })
      const channel = core.createChannel({
        connectionId: connection.id,
        platformChannelId: 'asset-ops',
        kind: 'internal',
      })
      const workspace = path.join(root, 'workspace')
      await mkdir(workspace, { recursive: true })
      const { asset } = await assetService.prepare({
        bytes: Buffer.from('hello world'),
        declaredMediaType: 'text/plain',
      })
      repository.grantAssetAccess({ assetId: asset.id, channelId: channel.id, source: 'agent-tool', grantedAt: 1 })

      const readText = assetReadTextTool(channel.id, repository, assetService)
      await expect(readText.execute({ assetId: asset.id, maxBytes: null }, makeExec())).resolves.toMatchObject({
        text: 'hello world',
      })
      await expect(readText.execute({ assetId: asset.id, maxBytes: 0 }, makeExec())).rejects.toThrow('between 1')

      const saveTool = assetSaveToWorkspaceTool(channel.id, repository, assetService, workspace)
      const savedNull = z
        .object({ path: z.string() })
        .parse(await saveTool.execute({ assetId: asset.id, path: null }, makeExec()))
      expect(savedNull.path).toMatch(/^attachments\//u)
      const savedBlank = z
        .object({ path: z.string() })
        .parse(await saveTool.execute({ assetId: asset.id, path: '   ' }, makeExec()))
      expect(savedBlank.path).toMatch(/^attachments\//u)
      await expect(saveTool.execute({ assetId: asset.id, path: '../escape.txt' }, makeExec())).rejects.toThrow('工作区')
    } finally {
      database.close()
    }
  })

  it('handles mutual exclusion and meaningful empty strings on schedule_create, schedule_update, and history tools', async () => {
    const database = await openMigratedCoreDatabase(':memory:')
    try {
      const repository = new SqliteCoreRepository(database)
      const core = new CoreService(repository, {
        now: () => Date.UTC(2026, 9, 7, 4, 0),
        nextUlid: (() => {
          let n = 0
          return () => `S${++n}`
        })(),
      })
      const createdAgent = core.createAgent({
        displayName: '定时测试',
        persona: '',
        model: { provider: 'p', model: 'm' },
      })
      const connection = core.createConnection({ adapterKey: 'fixture-sched', config: {} })
      const channel = core.createChannel({
        connectionId: connection.id,
        platformChannelId: 'sched-chn',
        kind: 'internal',
      })
      const channelId = channel.id
      const agentId = createdAgent.definition.id
      const now = Date.UTC(2026, 9, 7, 4, 0)
      let idCounter = 0
      const tasks = new ScheduledTasks({
        repository,
        now: () => now,
        nextId: () => `T${++idCounter}`,
        agentLive: () => true,
        extensionActive: () => true,
        extensionName: () => undefined,
        fire: () => Promise.resolve('fired' as const),
      })
      const schedTools = Object.fromEntries(
        scheduledTaskTools(agentId, channelId, tasks).map((tool) => [tool.name, tool]),
      )
      const createTool = schedTools['schedule_create']!
      const updateTool = schedTools['schedule_update']!
      const exec = makeExec()

      // Mutually exclusive schedule fields: empty/null placeholders on unused branches succeed.
      const created = z
        .object({ taskId: z.string(), note: z.string().optional() })
        .parse(
          await createTool.execute(
            { label: '喝水提醒', delayMinutes: 15, at: '', cron: '  ', timezone: '', note: '初始备注' },
            exec,
          ),
        )
      expect(created.note).toBe('初始备注')

      // Non-empty conflicts and `delayMinutes: 0` alongside `cron` must still reject.
      await expect(
        createTool.execute({ label: '冲突任务', delayMinutes: 15, cron: '0 8 * * *' }, exec),
      ).rejects.toThrow('只能给一个')
      await expect(
        createTool.execute({ label: '零分钟冲突', delayMinutes: 0, cron: '0 8 * * *' }, exec),
      ).rejects.toThrow('只能给一个')

      // schedule_update: unused empty schedule fields do NOT trigger reschedule; `note: ""` IS preserved to clear note.
      const updated = z
        .object({ label: z.string(), note: z.string().optional() })
        .parse(
          await updateTool.execute(
            { taskId: created.taskId, label: '喝温水提醒', note: '', at: '', cron: null, timezone: '' },
            exec,
          ),
        )
      expect(updated.label).toBe('喝温水提醒')
      expect(updated.note).toBeUndefined()

      // `label: ""` is NOT stripped and still fails validation.
      await expect(updateTool.execute({ taskId: created.taskId, label: '' }, exec)).rejects.toThrow('1–200')

      // History tools: empty/null filters and `beforeSourceId: ""` succeed; half-cursor still fails.
      const [readHistory, searchHistory] = historyTools(channelId, repository)
      await expect(
        readHistory!.execute(
          {
            limit: null,
            since: '',
            until: '  ',
            withinHours: null,
            sender: '',
            beforeOccurredAt: null,
            beforeSourceId: '',
          },
          exec,
        ),
      ).resolves.toBe('这个范围内没有消息。')
      await expect(
        readHistory!.execute({ beforeOccurredAt: 1_700_000_000_000, beforeSourceId: '' }, exec),
      ).rejects.toThrow('同时给 beforeOccurredAt 和 beforeSourceId')
      await expect(readHistory!.execute({ beforeSourceId: 'evt_1' }, exec)).rejects.toThrow(
        '同时给 beforeOccurredAt 和 beforeSourceId',
      )
      await expect(
        searchHistory!.execute(
          { query: '关键词', limit: null, since: null, until: '', withinHours: null, sender: null, beforeSourceId: '' },
          exec,
        ),
      ).resolves.toContain('没有找到包含「关键词」的消息')
    } finally {
      database.close()
    }
  })

  it('cleans placeholders on extension management, development, sub-conversation, feedback, community, docs, and file tools', async () => {
    const inspected: unknown[] = []
    const acted: unknown[] = []
    const revised: unknown[] = []
    const requestedCreds: unknown[] = []
    const port = {
      requesterAllowed: () => ({ allowed: true as const }),
      requester: () => ({ kind: 'admin' as const }),
      list: () => [],
      inspect: (_agentId: unknown, target: unknown) => {
        inspected.push(target)
        return Promise.resolve({ ok: true })
      },
      withdrawRequest: () => ({ ok: true }),
      listCredentials: () => Promise.resolve([]),
      requestCredential: (_agentId: unknown, _channelId: unknown, input: unknown) => {
        requestedCreds.push(input)
        return { ok: true }
      },
      resolveTask: () => ({ id: 'tsk_1', title: '测试任务', kind: 'create', status: 'open', pluginKey: 'plg_1' }),
      resolveExtension: () => ({ id: ExtensionIdSchema.parse('ext_DEMO'), displayName: '演示扩展' }),
      revisionByLabel: () => 'rev_1',
      currentRevision: () => 'rev_1',
      unswitchedNewest: () => undefined,
      configVersion: () => ({ id: 'cfg_1' }),
      act: (_agentId: unknown, _channelId: unknown, action: unknown) => {
        acted.push(action)
        return Promise.resolve({ ok: true })
      },
      prepareRevise: (_agentId: unknown, input: unknown) => {
        revised.push(input)
        return Promise.resolve({
          extensionId: ExtensionIdSchema.parse('ext_DEMO'),
          extensionName: '演示扩展',
          idPrefix: 'demo',
          baseRevisionId: 'rev_1',
          baseLabel: 'v1',
          base: {
            codeFormat: 'body' as const,
            snapshot: {
              name: '演示扩展',
              purpose: '测试',
              code: { host: 'return () => {}' },
              resources: {},
              permissions: { permissions: [], networkOrigins: [] },
              contributions: [],
            },
          },
        })
      },
      continuableTask: () => ({ id: 'tsk_1', title: '测试任务', kind: 'create', status: 'paused', pluginKey: 'plg_1' }),
      setTestConfig: () => Promise.resolve({ notes: [] }),
    }
    const extTools = Object.fromEntries(
      extensionAgentTools({
        port: () =>
          // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Focused fake port for parameter contract checks.
          port as unknown as NonNullable<ReturnType<Parameters<typeof extensionAgentTools>[0]['port']>>,
        authoring: undefined,
        agentId: AgentIdSchema.parse('agt_EXT'),
        channelId: ChannelIdSchema.parse('chn_EXT'),
        episodeId: EpisodeIdSchema.parse('eps_EXT'),
        sessionId: 'ses_EXT',
        define: () => ({ pluginId: 'plg_1', packageId: 'pkg_1' }),
        restore: () => ({ pluginId: 'plg_1', packageId: 'pkg_1' }),
        setReviseIntent: () => undefined,
      }).map((tool) => [tool.name, tool]),
    )

    // Mutually exclusive `extension` vs `task` on nekro_nxt_extension_inspect.
    await extTools['nekro_nxt_extension_inspect']!.execute({ extension: '演示扩展', task: '' }, makeExec())
    await extTools['nekro_nxt_extension_inspect']!.execute({ extension: null, task: 'tsk_1' }, makeExec())
    await extTools['nekro_nxt_extension_inspect']!.execute({ extension: '', task: '' }, makeExec())
    expect(inspected).toEqual([
      { kind: 'extension', reference: '演示扩展' },
      { kind: 'task', reference: 'tsk_1' },
      { kind: 'task', reference: undefined },
    ])
    await expect(
      extTools['nekro_nxt_extension_inspect']!.execute({ extension: '演示扩展', task: 'tsk_1' }, makeExec()),
    ).rejects.toThrow('只填一个')

    // Action tool: strip unused placeholders while preserving meaningful `description: ""` and nested `null` values.
    await extTools['nekro_nxt_extension_action']!.execute(
      {
        action: 'save',
        extension: '',
        task: '  ',
        name: '',
        slug: '',
        mode: '',
        layer: '',
        sourceUrl: '',
        values: null,
        credentials: null,
      },
      makeExec(),
    )
    await extTools['nekro_nxt_extension_action']!.execute(
      {
        action: 'edit_info',
        extension: '演示扩展',
        name: '',
        description: '',
      },
      makeExec(),
    )
    await extTools['nekro_nxt_extension_action']!.execute(
      {
        action: 'configure',
        extension: '演示扩展',
        layer: '',
        values: { endpoint: null, prefix: '' },
        credentials: { apiKey: null },
      },
      makeExec(),
    )
    expect(acted[0]).toEqual({ kind: 'save', taskId: 'tsk_1' })
    expect(acted[1]).toEqual({ kind: 'edit-info', extensionId: 'ext_DEMO', description: '' })
    expect(acted[2]).toMatchObject({
      kind: 'configure',
      extensionId: 'ext_DEMO',
      layer: 'agent',
      values: { endpoint: null, prefix: '' },
      credentials: { apiKey: null },
    })

    // Revise & credential request.
    await extTools['nekro_nxt_extension_revise']!.execute(
      { extension: '演示扩展', version: '', reference: null },
      makeExec(),
    )
    expect(revised[0]).toEqual({ extension: '演示扩展' })
    await extTools['nekro_nxt_credential_request']!.execute(
      { name: '示例凭据', purpose: '测试调用', domains: null, usage: '' },
      makeExec(),
    )
    expect(requestedCreds[0]).toEqual({ name: '示例凭据', purpose: '测试调用', domains: [], usage: 'request' })

    // Sub-conversation tools: `conversation: ""` / `null` works inside child, still fails in parent.
    const childId = SubConversationIdSchema.parse('cnv_CHILD')
    const sentToSub: unknown[] = []
    const closedSub: unknown[] = []
    const openedSub: unknown[] = []
    const subTools = Object.fromEntries(
      subConversationTools(
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Focused fake manager for parameter contract checks.
        {
          open: (input: unknown) => {
            openedSub.push(input)
            return Promise.resolve({ id: childId, title: '子任务' })
          },
          send: (input: unknown) => {
            sentToSub.push(input)
            return Promise.resolve()
          },
          closeByAgent: (input: unknown) => {
            closedSub.push(input)
            return Promise.resolve({ id: childId, title: '子任务' })
          },
          delete: () => Promise.resolve(),
        } as unknown as Parameters<typeof subConversationTools>[0],
        {
          listSubConversations: () => [],
          getSubConversationBySession: (sessionId) =>
            sessionId === 'ses_CHILD'
              ? // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Only `id` is read by conversation_send.
                ({ id: childId } as unknown as ReturnType<
                  Parameters<typeof subConversationTools>[1]['getSubConversationBySession']
                >)
              : undefined,
        },
        {
          policy: {
            candidates: [{ name: 'fast', model: { provider: 'p', model: 'm-fast' }, guidance: '快' }],
            default: 'fast',
          },
          main: { provider: 'p', model: 'm-main' },
          isAvailable: () => Promise.resolve(true),
        },
      ).map((tool) => [tool.name, tool]),
    )
    await subTools['conversation_open']!.execute({ title: '查资料', task: '核对参数', model: '' }, makeExec())
    expect(openedSub[0]).toMatchObject({ model: { provider: 'p', model: 'm-fast' } })
    await subTools['conversation_send']!.execute(
      { conversation: '', text: '子对话回报' },
      makeExec({ id: 'ses_CHILD' }),
    )
    expect(sentToSub[0]).toMatchObject({ conversationId: childId, text: '子对话回报' })
    await expect(
      subTools['conversation_send']!.execute(
        { conversation: '', text: '父对话漏填ID' },
        makeExec({ id: 'ses_PARENT' }),
      ),
    ).rejects.toThrow('请填写要发给哪个子对话')
    await subTools['conversation_close']!.execute({ conversation: null, summary: null }, makeExec({ id: 'ses_CHILD' }))
    expect(closedSub[0]).toEqual({ caller: { id: 'ses_CHILD' } })

    // Feedback, community search, docs search & read.
    const feedbackCalls: unknown[] = []
    const fbTools = Object.fromEntries(
      feedbackTools({
        service: () => ({
          enabled: () => true,
          searchForChannel: (_chn, query, extensionId) => {
            feedbackCalls.push({ op: 'search', query, extensionId })
            return Promise.resolve([])
          },
          createDraft: (input) => {
            feedbackCalls.push({ op: 'draft', input })
            // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Only id/state/error are read by feedback_draft.
            return Promise.resolve({ id: 'drf_1', state: 'awaiting-confirmation' } as unknown as Awaited<
              ReturnType<NonNullable<ReturnType<Parameters<typeof feedbackTools>[0]['service']>>['createDraft']>
            >)
          },
          sentRef: () => undefined,
          statusForChannel: (_chn, ref) => {
            feedbackCalls.push({ op: 'status', ref })
            return Promise.resolve([])
          },
        }),
        agentId: AgentIdSchema.parse('agt_FB'),
        channelId: ChannelIdSchema.parse('chn_FB'),
        rootSessionId: 'ses_FB',
        autoGranted: false,
        origin: new FeedbackTurnOrigin(),
      }).map((tool) => [tool.name, tool]),
    )
    await fbTools['feedback_search']!.execute({ query: '图标', extensionId: '' }, makeExec())
    await fbTools['feedback_draft']!.execute(
      { kind: 'bug', target: 'nxt', title: '标题', body: '正文', conversationRefs: null },
      makeExec(),
    )
    await fbTools['feedback_status']!.execute({ ref: '  ' }, makeExec())
    expect(feedbackCalls).toEqual([
      { op: 'search', query: '图标', extensionId: undefined },
      { op: 'draft', input: { kind: 'bug', target: 'nxt', title: '标题', body: '正文' } },
      { op: 'status', ref: undefined },
    ])

    const communityQueries: unknown[] = []
    const communitySearch = communityBrowseTools(() => ({
      search: (q) => {
        communityQueries.push(q)
        return Promise.resolve({ items: [], nextCursor: null })
      },
      extension: () => Promise.resolve({}),
    }))[0]!
    await communitySearch.execute({ query: '  ', provides: '', sort: null, cursor: '' }, makeExec())
    expect(communityQueries).toEqual([{}])

    const docsCalls: unknown[] = []
    const [docsSearch, docsRead] = communityDocsTools(() => ({
      channel: 'stable',
      search: (query, limit) => {
        docsCalls.push({ op: 'search', query, limit })
        return Promise.resolve({ items: [] })
      },
      read: (id, anchor) => {
        docsCalls.push({ op: 'read', id, anchor })
        return Promise.resolve({ id })
      },
      media: () => Promise.resolve({ ref: 'shot:sample', bytes: new Uint8Array(), label: '' }),
    }))
    await docsSearch!.execute({ query: '模型', limit: null }, makeExec())
    await docsRead!.execute({ id: 'troubleshooting/models', anchor: '' }, makeExec())
    expect(docsCalls).toEqual([
      { op: 'search', query: '模型', limit: 5 },
      { op: 'read', id: 'troubleshooting/models', anchor: undefined },
    ])

    // Dynamic Cordis tools (`cordis_define` structured schema + placeholders, `cordis_inspect_self`, `cordis_run`).
    const definedInputs: unknown[] = []
    const runInputs: unknown[] = []
    const inspectCalls: string[] = []
    const cordisCtx = new Context()
    await cordisCtx.plugin(SystemPrompt)
    await cordisCtx.plugin(ToolRuntime, { mode: 'native' })
    mountDynamicCordisTools(
      cordisCtx,
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Focused fake runner for cordis tool contract checks.
      {
        resolveDynamicAuthoringOwner: () => ({ id: 'ses_CORDIS' }),
        listPlugins: () => {
          inspectCalls.push('list')
          return []
        },
        inspectPlugin: () => {
          inspectCalls.push('plugin')
          return {}
        },
        inspectPackage: () => {
          inspectCalls.push('package')
          return {}
        },
        define: (input: unknown) => {
          definedInputs.push(input)
          return { pluginId: 'plg_1', packageId: 'pkg_1' }
        },
        run: (_owner: unknown, pluginId: unknown, packageId: unknown, mode: unknown) => {
          runInputs.push({ pluginId, packageId, mode })
          return Promise.resolve({ ok: true, status: 'running' })
        },
        stop: () => Promise.resolve({ ok: true }),
        undefine: () => Promise.resolve({ ok: true }),
      } as unknown as Parameters<typeof mountDynamicCordisTools>[1],
    )
    const cordisDefine = cordisCtx.tools.get('cordis_define')!
    const cordisDefineProps = isRecord(cordisDefine.parameters['properties'])
      ? cordisDefine.parameters['properties']
      : {}
    expect(cordisDefineProps['plugin']).toHaveProperty('oneOf')
    expect(cordisDefineProps['code']).toMatchObject({ type: 'object', additionalProperties: false })
    await cordisDefine.execute(
      {
        plugin: { kind: 'new', idPrefix: 'demo', pluginId: '' },
        name: '演示',
        purpose: '测试',
        code: { host: 'return () => {}', client: '' },
      },
      makeExec(),
    )
    expect(definedInputs[0]).toMatchObject({
      plugin: { kind: 'new', idPrefix: 'demo' },
      code: { host: 'return () => {}' },
    })
    await expect(
      cordisDefine.execute(
        {
          plugin: { kind: 'new', idPrefix: 'demo', pluginId: 'plg_CONFLICT' },
          name: '演示',
          purpose: '测试',
          code: { host: 'return () => {}' },
        },
        makeExec(),
      ),
    ).rejects.toThrow()
    await cordisCtx.tools.get('cordis_inspect_self')!.execute({ pluginId: '', packageId: null }, makeExec())
    expect(inspectCalls).toEqual(['list'])
    await cordisCtx.tools.get('cordis_run')!.execute({ pluginId: 'plg_1', packageId: 'pkg_1', mode: '' }, makeExec())
    expect(runInputs[0]).toEqual({ pluginId: 'plg_1', packageId: 'pkg_1', mode: 'run' })

    // Workspace file tools: `unzip` with `to: ""` / `null` and `delete` with `recursive: null`.
    const wsRoot = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-file-tools-'))
    temporaryDirectories.push(wsRoot)
    await writeFile(path.join(wsRoot, 'bundle.zip'), zipSync({ 'note.txt': new TextEncoder().encode('hello') }))
    await writeFile(path.join(wsRoot, 'remove.txt'), 'bye')
    const fileCtx = new Context()
    await fileCtx.plugin(SystemPrompt)
    await fileCtx.plugin(ToolRuntime, { mode: 'native' })
    mountWorkspaceFileTools(fileCtx, { workspace: wsRoot, unrestricted: false })
    const unzipped = z
      .object({ text: z.string() })
      .parse(await fileCtx.tools.get('unzip')!.execute({ from: 'bundle.zip', to: '' }, makeExec()))
    expect(unzipped.text).toContain('bundle')
    const deleted = z
      .object({ text: z.string() })
      .parse(await fileCtx.tools.get('delete')!.execute({ path: 'remove.txt', recursive: null }, makeExec()))
    expect(deleted.text).toContain('已删除 remove.txt')
    expect(fileCtx.tools.get('glob')!.presentCall?.({ pattern: '*.txt', path: '' })).toMatchObject({
      title: 'Glob *.txt',
    })

    // Every registered schema must satisfy DSH's enforced JSON Schema subset and render cleanly for PTC SDK without `unknown`.
    const sampleTools: ToolDefinition[] = [
      productVersionTool('0.9.0'),
      hostRestartTool(AgentIdSchema.parse('agt_1'), ChannelIdSchema.parse('chn_1'), () => undefined),
      extensionReferenceTool(),
      assetDeleteTool(ChannelIdSchema.parse('chn_1'), {
        getAssetById: () => undefined,
        canAccessAsset: () => false,
        grantAssetAccess: () => {
          throw new Error('unused')
        },
      }),
      audioTranscribeTool(
        ChannelIdSchema.parse('chn_1'),
        { getAssetById: () => undefined, canAccessAsset: () => false },
        { blobPath: () => '' },
        {
          transcribeOnce: () =>
            Promise.resolve({
              text: '',
              durationSeconds: 0,
              segments: [],
              provider: { id: 'fixture', title: 'fixture' },
              model: 'fixture',
            }),
        },
      ),
      communityDocsMediaTool(
        () => undefined,
        () => Promise.resolve({ assetId: AssetIdSchema.parse('ast_1'), mediaType: 'image/png', byteSize: 1 }),
      ),
      assetCreateTool(
        ChannelIdSchema.parse('chn_1'),
        {
          getAssetById: () => undefined,
          canAccessAsset: () => false,
          grantAssetAccess: () => {
            throw new Error('unused')
          },
        },
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Only tool.parameters is inspected for schema checks.
        { prepare: () => Promise.reject(new Error('unused')), blobPath: () => '' } as unknown as Parameters<
          typeof assetCreateTool
        >[2],
        { workspace: wsRoot },
      ),
      ...Object.values(extTools),
      ...Object.values(subTools),
      ...Object.values(fbTools),
      ...cordisCtx.tools.schemas().map((schema) => cordisCtx.tools.get(schema.name)!),
      ...fileCtx.tools.schemas().map((schema) => fileCtx.tools.get(schema.name)!),
    ]
    for (const tool of sampleTools) {
      assertObjectJsonSchema(tool.parameters)
    }
    const sdkText = renderToolsSdk(
      sampleTools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        output: tool.output.schema,
      })),
    )
    expect(sdkText).not.toContain(': unknown;')
    expect(sdkText).toContain('cordis_define:')
    expect(sdkText).toContain('idPrefix: string;')

    await fileCtx.fiber.dispose()
    await cordisCtx.fiber.dispose()
  })
})

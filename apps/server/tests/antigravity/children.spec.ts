import { agent } from '@agentclientprotocol/sdk'
import { expect, it } from 'vitest'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { ANTIGRAVITY_ENGINE, HostApiContracts } from '@nekro-nxt/contracts'
import type { HookReceiver, ChildHook } from '../../src/antigravity/child-hooks.js'
import { NekroRuntime } from '../../src/bootstrap.js'
import { createNekroHostApi } from '../../src/host-api.js'
import { withTrialFiles } from './lab.js'

it('joins native ACP calls and hooks without confusing dispatch, reports and actual completion', async () => {
  await withTrialFiles(async (root) => {
    const model = { provider: ANTIGRAVITY_ENGINE, model: 'example' }
    let observe: HookReceiver | undefined
    const main = 'fictional-root'
    const parent = { rootConversationId: main, conversationId: main }
    const child = { ...parent, conversationId: 'native-worker' }
    const call = { id: 'native-call', name: 'invoke_subagent', args: { Role: '验算', Prompt: '验算观测编号' } }
    const dispatch = {
      ...parent,
      hookEventName: 'PostToolUse' as const,
      toolCall: call,
      result: 'Created:\n{"conversationId":"native-worker","logAbsoluteUri":"file:///private-example"}',
    }
    const hook = (event: ChildHook) => observe?.(event)
    let sequence = 0
    const remote = agent()
      .onRequest('initialize', () => ({
        protocolVersion: 1,
        agentCapabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {}, close: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      }))
      .onRequest('session/new', ({ params }) => ({
        sessionId: !params.mcpServers.length ? 'catalog' : sequence++ === 0 ? main : 'later-' + sequence,
        configOptions: [
          {
            type: 'select',
            id: 'model',
            name: '模型',
            currentValue: model.model,
            options: [{ name: '测试', value: model.model }],
          },
        ],
      }))
      .onRequest('session/resume', () => ({
        configOptions: [
          {
            type: 'select',
            id: 'model',
            name: '模型',
            currentValue: model.model,
            options: [{ name: '测试', value: model.model }],
          },
        ],
      }))
      .onRequest('session/close', () => ({}))
    let permitted: boolean | undefined
    const searches: boolean[] = []
    remote.onRequest('session/prompt', async ({ client, params }) => {
      if (params.prompt.some((p) => p.type === 'text' && p.text.includes('刚才没有收到频道通信回执')))
        return { stopReason: 'end_turn' }
      const signal = {
        rootConversationId: params.sessionId,
        conversationId: params.sessionId,
        hookEventName: 'PreToolUse' as const,
        toolCall: call,
      }
      const search = { id: 'search', name: 'search_web', args: { query: '星图' } }
      const allowed = !!hook({ ...signal, toolCall: search })
      searches.push(allowed)
      await client.notify('session/update', {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: search.id,
          title: '搜索',
          name: search.name,
          status: 'in_progress',
          rawInput: { query: '星图', private: 'not-for-display' },
        },
      })
      await client.notify('session/update', {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: search.id,
          status: allowed ? 'completed' : 'failed',
          rawOutput: 'not-for-display',
        },
      })
      permitted = hook(signal)
      if (permitted) {
        await client.notify('session/update', {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'tool_call',
            title: '委派',
            name: call.name,
            toolCallId: call.id,
            rawInput: call.args,
            status: 'in_progress',
          },
        })
        hook({ ...child, hookEventName: 'SessionStart', modelName: 'observatory' })
        hook(dispatch)
        hook(dispatch)
        await client.notify('session/update', {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId: call.id, status: 'completed' },
        })
      }
      return { stopReason: 'end_turn' }
    })
    const start = async () => {
      const runtime = await NekroRuntime.create({
        coreDatabasePath: join(root, 'core.sqlite'),
        sessionDatabasePath: join(root, 'sessions.sqlite'),
        assetRoot: join(root, 'assets'),
        developmentWorkspaceRoot: join(root, 'workspaces'),
        extensionDataRoot: join(root, 'extensions'),
        extensionCacheRoot: join(root, 'cache'),
        launchAntigravity: (receive) => {
          if (receive) observe = receive
          return Promise.resolve({ target: remote, close: () => Promise.resolve() })
        },
      })
      await runtime.start()
      return runtime
    }
    const runtime = await start()
    const web = new Context()
    await web.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    const api = createNekroHostApi(web.webServer, runtime)
    const base = 'http://127.0.0.1:' + api.port + '/api/sub-conversations/'
    let recordId = ''
    try {
      const entity = await runtime.createAgentWithInternalChannel({
        displayName: '示例观测',
        persona: '',
        model,
        capabilities: { subagents: true, webSearch: true, acpHostTools: false },
      })
      await runtime.internalChannel.postMessage({
        channelId: entity.channelId,
        clientEventId: 'example',
        parts: [{ type: 'text', text: '请验算' }],
      })
      const key = runtime.repository.getActiveEpisode(entity.channelId, entity.agentId)!.dshSessionId!
      await runtime.sessions.whenIdle(key)
      expect(permitted).toBe(true)
      expect(searches).toEqual([true])
      const searchTool = runtime.sessions.snapshot(key)?.turns[0]?.steps[0]?.tools.find((t) => t.name === 'search_web')
      expect(searchTool?.displayName).toBe('Google 搜索')
      expect(searchTool?.state).toBe('succeeded')
      expect(searchTool?.inputPreview).toContain('星图')
      expect(JSON.stringify(runtime.sessions.projection(key)?.detail(searchTool!.callId))).not.toContain(
        'not-for-display',
      )
      expect(hook({ ...parent, hookEventName: 'PreToolUse', toolCall: { id: 'idle', name: 'search_web' } })).toBe(false)
      const records = runtime.repository.listSubConversations({})
      expect(records).toHaveLength(1)
      const record = records[0]!
      recordId = record.id
      expect(record).toMatchObject({
        title: '验算',
        channelId: entity.channelId,
        model: { model: 'observatory' },
        status: 'open',
      })
      const read = async () =>
        HostApiContracts.getSubConversationRuntime.parseResponse(
          await (await fetch(base + record.id + '/runtime')).json(),
        )
      expect((await read()).conversation.engine).toBe('antigravity')
      expect((await read()).antigravity?.task).toBe('验算观测编号')
      expect(
        (
          await fetch(base + record.id + '/close', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
        ).status,
      ).toBe(400)
      expect(hook({ ...child, hookEventName: 'Stop', rootConversationId: 'other', fullyIdle: true })).toBe(false)
      const report = {
        ...child,
        hookEventName: 'PreToolUse' as const,
        toolCall: { id: 'report', name: 'send_message', args: { Recipient: main, Message: '编号正确' } },
      }
      expect(hook({ ...report, toolCall: { id: 'bypass', name: 'call_mcp_tool' } })).toBe(false)
      expect(hook({ ...report, toolCall: { id: 'child-search', name: 'search_web' } })).toBe(false)
      expect(hook({ ...report, toolCall: { ...report.toolCall, args: { Recipient: 'other' } } })).toBe(false)
      expect(hook(report)).toBe(true)
      hook({ ...report, hookEventName: 'PostToolUse' })
      hook({ ...report, hookEventName: 'PostToolUse' })
      hook({ ...child, hookEventName: 'Stop', fullyIdle: false })
      expect((await read()).conversation.status).toBe('open')
      hook({ ...child, hookEventName: 'Stop', fullyIdle: true, terminationReason: 'NO_TOOL_CALL' })
      expect(hook(report)).toBe(false)
      const detail = await read()
      expect(detail.conversation).toMatchObject({ status: 'closed', closeReason: 'completed', summary: '编号正确' })
      expect(detail.antigravity?.events).toHaveLength(1)
      expect(JSON.stringify(detail)).not.toMatch(/native-worker|private-example|fictional-root/)
      const other = await runtime.createAgentWithInternalChannel({
        displayName: '不委派',
        persona: '',
        model,
        capabilities: { subagents: false, webSearch: false, acpHostTools: true },
      })
      await runtime.internalChannel.postMessage({
        channelId: other.channelId,
        clientEventId: 'example2',
        parts: [{ type: 'text', text: '禁止委派' }],
      })
      await runtime.sessions.whenIdle(
        runtime.repository.getActiveEpisode(other.channelId, other.agentId)!.dshSessionId!,
      )
      expect(permitted).toBe(false)
      expect(searches).toEqual([true, false])
      expect(runtime.repository.listSubConversations({})).toHaveLength(1)
    } finally {
      api.dispose()
      await web.fiber.dispose()
      await runtime.dispose()
    }
    const restored = await start()
    try {
      const record = restored.repository.listSubConversations({})[0]!
      expect(record.id).toBe(recordId)
      expect(restored.sessions.childActivity(record)?.events[0]?.text).toBe('编号正确')
      await restored.host.subConversations.delete(record.id, 'admin')
      expect(restored.sessions.childActivity(record)).toBeUndefined()
    } finally {
      await restored.dispose()
    }
  })
}, 45000)

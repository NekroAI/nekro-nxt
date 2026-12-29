import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agent, type McpServerHttp } from '@agentclientprotocol/sdk'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { ANTIGRAVITY_ENGINE, HostApiContracts } from '@nekro-nxt/contracts'
import { FAKE_ADAPTER_CAPABILITIES } from '@nekro-nxt/test-harness'
import { expect, it, vi } from 'vitest'
import { NekroRuntime } from '../../src/bootstrap.js'
import { createNekroHostApi } from '../../src/host-api.js'
import { profileName } from '../../src/antigravity/transport.js'
import { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm'

class NativeFixture extends LlmAdapter {
  override providerInfo(provider: string) {
    return { id: provider, name: '示例' }
  }
  override listModels(provider: string) {
    return Promise.resolve([{ provider, id: 'native', name: '示例模型' }])
  }
  override resolveModel(provider: string, model: string) {
    return Promise.resolve({ provider, id: model, name: model, inputModalities: ['text'] as const })
  }
  override async *stream(): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '交接完成' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '交接完成' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

it('does not use the CLI home, an arbitrary mount or a lab volume for the product account', () => {
  try {
    for (const value of ['nxt-agy-lab-profile', '/profile', 'nxt-agy-profile,other']) {
      vi.stubEnv('NEKRO_ANTIGRAVITY_PROFILE', value)
      expect(() => profileName()).toThrow()
    }
    vi.stubEnv('NEKRO_ANTIGRAVITY_PROFILE', 'nxt-agy-profile-blue')
    expect(profileName()).toBe('nxt-agy-profile-blue')
  } finally {
    vi.unstubAllEnvs()
  }
})

it('routes an agent through the real server, an internal channel and a group adapter, then restores the same two sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nxt-engine-host-'))
  let opens = 0,
    resumed = 0,
    launched = 0,
    closes = 0,
    requests = 0
  let checkBusy: (() => Promise<void>) | undefined
  const deliveries: string[] = []
  const endpoints = new Map<string, McpServerHttp>()
  const configOptions = [
    {
      type: 'select' as const,
      id: 'model',
      name: '模型',
      currentValue: 'fictional',
      options: [{ name: '虚构模型', value: 'fictional' }],
    },
  ]
  const app = agent()
    .onRequest('initialize', () => ({
      protocolVersion: 1,
      agentCapabilities: {
        sessionCapabilities: { resume: {}, close: {} },
        mcpCapabilities: { http: true },
        promptCapabilities: { image: true },
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
    }))
    .onRequest('session/new', ({ params }) => {
      const sessionId = 'example-' + ++opens
      const tool = params.mcpServers[0]
      if (tool && 'type' in tool && tool.type === 'http') endpoints.set(sessionId, tool)
      return { sessionId, configOptions }
    })
    .onRequest('session/resume', ({ params }) => {
      const next = params.mcpServers?.[0]
      if (!next || !('type' in next) || next.type !== 'http' || !endpoints.has(params.sessionId))
        throw new Error('Unexpected resume')
      expect(next.headers[0]?.value).not.toEqual(endpoints.get(params.sessionId)?.headers[0]?.value)
      endpoints.set(params.sessionId, next)
      resumed++
      return { configOptions }
    })
    .onRequest('session/prompt', async ({ params, client }) => {
      const tool = endpoints.get(params.sessionId)!
      const mcp = new Client({ name: 'fixture', version: '1' })
      try {
        requests++
        await checkBusy?.()
        await client.notify('session/update', {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'private-output' } },
        })
        await mcp.connect(
          new StreamableHTTPClientTransport(new URL(tool.url), {
            requestInit: { headers: Object.fromEntries(tool.headers.map((h) => [h.name, h.value])) },
          }),
        )
        const result = await mcp.callTool({ name: 'send_channel_message', arguments: { text: '已记录' } })
        expect(result.isError).not.toBe(true)
      } finally {
        await mcp.close()
      }
      return { stopReason: 'end_turn' }
    })
    .onRequest('session/close', () => ({}))
  const launch = () =>
    NekroRuntime.create({
      coreDatabasePath: join(root, 'core.sqlite'),
      sessionDatabasePath: join(root, 'sessions.sqlite'),
      assetRoot: join(root, 'assets'),
      extensionDataRoot: join(root, 'extension-data'),
      extensionCacheRoot: join(root, 'cache'),
      configureLlm: (context) => {
        context.llm.registerAdapter(['native-fixture'], new NativeFixture())
      },
      launchAntigravity: () => {
        launched++
        return Promise.resolve({
          target: app,
          close: () => {
            closes++
            return Promise.resolve()
          },
        })
      },
    })
  const start = async () => {
    const runtime = await launch()
    await runtime.start()
    await runtime.registerAdapter('test:acp-group', {
      apiVersion: 2,
      descriptor: {
        key: 'acp-group',
        displayName: '虚构平台',
        description: '合成频道',
        provisioning: 'user-created',
        aliasEditable: true,
        channelDiscovery: 'adapter-observed',
        channelKinds: ['group'],
        activities: [],
        features: {},
        diagnostics: { receive: true, send: true },
        configSchema: { type: 'object', dict: {} },
      },
      create: () =>
        Promise.resolve({
          capabilities: { outbound: FAKE_ADAPTER_CAPABILITIES, activities: {} },
          start: () => Promise.resolve(),
          stop: () => Promise.resolve(),
          deliver: (request) => {
            deliveries.push(request.channelId)
            return Promise.resolve({ status: 'sent', platformMessageId: 'example-delivery' })
          },
        }),
    })
    await runtime.recover()
    return runtime
  }
  try {
    const runtime = await start()
    checkBusy = async () => {
      await expect(
        runtime.sessions.manageAccount({ action: 'finish', id: 'unknown', code: 'example' }),
      ).rejects.toThrow('正在工作')
      checkBusy = undefined
    }
    const web = new Context()
    await web.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    const api = createNekroHostApi(web.webServer, runtime)
    try {
      expect(launched).toBe(0)
      const origin = 'http://127.0.0.1:' + api.port
      const post = (path: string, body: unknown) =>
        fetch(origin + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      const invalidCode = await post('/api/antigravity/account', { action: 'finish', code: 'private-example' })
      expect(invalidCode.status).toBe(400)
      expect(invalidCode.headers.get('cache-control')).toBe('no-store')
      expect(await invalidCode.text()).not.toContain('private-example')
      const options = await post('/api/antigravity/options', {})
      expect(HostApiContracts.antigravityOptions.parseResponse(await options.json()).models).toEqual(['fictional'])
      const model = { provider: ANTIGRAVITY_ENGINE, model: 'fictional' }
      const invalid = await post('/api/agents', {
        displayName: '无效',
        persona: '',
        model: { ...model, reasoningEffort: 'unavailable' },
      })
      expect(invalid.status).toBe(400)
      expect(runtime.core.listAgents()).toHaveLength(0)
      const agentResponse = await post('/api/agents', { displayName: '星社', persona: '记录观测', model })
      expect(agentResponse.status).toBe(201)
      const created = HostApiContracts.createAgent.parseResponse(await agentResponse.json())
      expect(requests).toBe(0)
      const inbound = await post('/api/channels/' + created.channelId + '/messages', {
        parts: [{ type: 'text', text: '晚安' }],
        clientEventId: 'fictional-input',
      })
      expect(inbound.status).toBe(200)
      const id = runtime.repository.getActiveEpisode(created.channelId, created.agentId)!.dshSessionId!
      expect(id.startsWith('acp-')).toBe(true)
      await runtime.sessions.whenIdle(id)
      expect(checkBusy).toBeUndefined()
      expect(runtime.sessions.snapshot(id)?.turns[0]?.producedReply).toBe(true)
      const connection = await runtime.createConnection({ adapterKey: 'acp-group' })
      const group = runtime.core.createChannel({
        connectionId: connection.id,
        platformChannelId: 'fictional',
        kind: 'group',
      })
      runtime.core.createBinding({ channelId: group.id, agentId: created.agentId, triggerPolicy: 'always' })
      await runtime.channels.acceptChannelInbound({
        connectionId: connection.id,
        channelId: group.id,
        adapterKey: 'acp-group',
        receivedAt: Date.now(),
        platformTimestamp: Date.now(),
        kind: 'message-created',
        dedupeKey: 'group-msg',
        parts: [{ type: 'text', text: '星空' }],
      })
      const other = runtime.repository.getActiveEpisode(group.id, created.agentId)!.dshSessionId!
      expect(other).not.toBe(id)
      await runtime.sessions.whenIdle(other)
      expect(deliveries).toEqual([group.id])
      const response = await fetch(origin + '/api/snapshot')
      if (!response.ok) throw new Error(await response.text())
      const snapshot = HostApiContracts.snapshot.parseResponse(await response.json())
      expect(snapshot.models.some((m) => m.provider === ANTIGRAVITY_ENGINE)).toBe(false)
      expect(snapshot.agents[0]?.model).toEqual(model)
      expect(JSON.stringify(snapshot)).not.toContain('private-output')
      expect(launched).toBe(1)
      const switchTo = async (next: { provider: string; model: string }) => {
        const revision = runtime.repository.getAgent(created.agentId)!.revision
        const updated = await post('/api/agents/' + created.agentId + '/revision', {
          expectedCurrentRevisionId: revision.id,
          displayName: revision.displayName,
          persona: revision.persona,
          model: next,
        })
        expect(updated.status).toBe(200)
        const old = runtime.repository.getActiveEpisode(created.channelId, created.agentId)!
        return runtime.channels.rolloverEpisode(old.id)
      }
      const native = await switchTo({ provider: 'native-fixture', model: 'native' })
      expect(runtime.host.tryLiveSession(native.dshSessionId!)).toBeDefined()
      const again = await switchTo(model)
      expect(again.dshSessionId).toMatch(/^acp-/)
      expect(again.dshSessionId).not.toBe(id)
      expect(runtime.repository.getEpisodeHandoffTo(again.id)?.model).toBe('channel-excerpt')
      expect(runtime.repository.getEpisodeHandoffTo(native.id)?.summary).toContain('已记录')
      const policy = async (engineHandoff: string) => {
        const response = await fetch(origin + '/api/settings/compaction', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ engineHandoff, timeoutSeconds: 15, newSessionModel: { mode: 'main' } }),
        })
        expect(response.status).toBe(200)
      }
      await policy('fresh')
      const cleared = await switchTo({ provider: 'native-fixture', model: 'native' })
      expect(runtime.repository.getEpisodeHandoffTo(cleared.id)).toMatchObject({ model: 'fresh', recentEventIds: [] })
      await policy('summary')
      const summarized = await switchTo(model)
      expect(runtime.repository.getEpisodeHandoffTo(summarized.id)).toMatchObject({
        model: 'native',
        summary: '交接完成',
      })
      expect(requests).toBe(2)
    } finally {
      api.dispose()
      await web.fiber.dispose()
      await runtime.dispose()
    }
    const restored = await start()
    try {
      expect(requests).toBe(2)
      expect(resumed).toBe(2)
      expect(deliveries).toHaveLength(1)
    } finally {
      await restored.dispose()
    }
    expect(closes).toBe(2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 45000)

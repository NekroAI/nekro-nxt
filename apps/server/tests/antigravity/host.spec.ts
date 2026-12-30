import { mkdtemp, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { materializeImportedRevision } from '@nekro-nxt/extension-format'
import { agent, RequestError, type McpServerHttp } from '@agentclientprotocol/sdk'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { ANTIGRAVITY_ENGINE, EpisodeIdSchema, HostApiContracts } from '@nekro-nxt/contracts'
import { FAKE_ADAPTER_CAPABILITIES } from '@nekro-nxt/test-harness'
import { expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { createChannelAssetFromBytes } from '../../src/index.js'
import { NekroRuntime } from '../../src/bootstrap.js'
import { createNekroHostApi } from '../../src/host-api.js'
import { ExtensionSessionMountError } from '../../src/persistent-extension-mounts.js'
import { assembleChannelRuntime } from '../../src/host-queries.js'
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
  let rejectCatalog = false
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
      if (rejectCatalog && !params.mcpServers.length) throw RequestError.authRequired()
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
        const catalog = await mcp.callTool({ name: 'list_nxt_tools', arguments: {} })
        expect(JSON.stringify(catalog.content)).toContain('asset_create')
        expect(JSON.stringify(catalog.content)).toContain('star_probe')
        expect(JSON.stringify(catalog.content)).toContain('glob')
        expect(JSON.stringify(catalog.content)).not.toContain('bash')
        expect(JSON.stringify(catalog.content)).not.toContain('web_search')
        const describe = async (name: string) =>
          JSON.stringify((await mcp.callTool({ name: 'list_nxt_tools', arguments: { name } })).content)
        expect(await describe('asset_read_text')).toContain('offset')
        expect(await describe('conversation_history_read')).toContain('beforeSourceId')
        expect(await describe('call_nxt_tool')).toContain('args')
        expect(await describe('schedule_create')).toContain('delayMinutes')
        const wrong = await mcp.callTool({ name: 'call_nxt_tool', arguments: { name: 'star_probe', parameters: {} } })
        expect(wrong.isError).toBe(true)
        expect(JSON.stringify(wrong.content)).toContain('args')
        const legacy = await mcp.callTool({
          name: 'call_nxt_tool',
          arguments: { name: 'web_search', args: { query: '星图' } },
        })
        expect(legacy.isError).toBe(true)
        expect(JSON.stringify(legacy.content)).toContain('search_web')
        const probe = await mcp.callTool({ name: 'call_nxt_tool', arguments: { name: 'star_probe', args: {} } })
        expect(JSON.stringify(probe.content)).toContain('北斗观测')
        if (requests === 1) {
          expect(probe.content).toMatchObject([
            { type: 'text', text: '北斗观测' },
            { type: 'text', text: '候选一' },
            { type: 'image', mimeType: 'image/png' },
          ])
          const image = probe.content[2]
          expect(image?.type === 'image' && image.data.startsWith('iVBOR')).toBe(true)
        } else if (requests === 2) {
          expect(JSON.stringify(probe.content)).toContain('图片暂时读不到')
        }
        const file = await mcp.callTool({
          name: 'call_nxt_tool',
          arguments: { name: 'asset_create', args: { encoding: 'utf8', content: '虚构的摘录' } },
        })
        expect(file.isError).not.toBe(true)
        expect(JSON.stringify(file.content)).toContain('ast_')
        const forbidden = await mcp.callTool({
          name: 'call_nxt_tool',
          arguments: { name: 'send_channel_message', args: { text: '不可旁路' } },
        })
        expect(forbidden.isError).toBe(true)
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
      developmentWorkspaceRoot: join(root, 'workspaces'),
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
      const agentResponse = await post('/api/agents', {
        displayName: '星社',
        persona: '记录观测',
        model,
        capabilities: {
          acpHostTools: true,
          fileTools: true,
          webSearch: true,
          developmentShell: false,
          unrestrictedFileAccess: false,
          subagents: false,
          dynamicCreation: false,
        },
      })
      expect(agentResponse.status).toBe(201)
      const created = HostApiContracts.createAgent.parseResponse(await agentResponse.json())
      checkBusy = async () => {
        const active = runtime.repository.getActiveEpisode(created.channelId, created.agentId)!
        expect(runtime.sessions.turnTrigger(active.dshSessionId)).toEqual({
          kind: 'channel-event',
          eventId: active.openedAtEventId,
        })
        await expect(
          runtime.sessions.manageAccount({ action: 'finish', id: 'unknown', code: 'example' }),
        ).rejects.toThrow('正在工作')
        checkBusy = undefined
      }
      const { assetId } = await createChannelAssetFromBytes({
        channelId: created.channelId,
        assets: runtime.repository,
        assetService: runtime.assetService,
        bytes: await sharp({ create: { width: 24, height: 12, channels: 3, background: '#205590' } })
          .png()
          .toBuffer(),
      })
      const content = materializeImportedRevision({
        manifest: {
          schemaVersion: 7,
          requires: { sdk: 14 },
          extensionId: 'ext_STARPROBE',
          revisionId: 'xrv_STARPROBEONE',
          entrypoints: { host: 'source/host.ts' },
          permissions: {
            permissions: [],
            networkOrigins: [],
            agent: {
              context: [
                { name: 'guide', kind: 'static', maxChars: 100 },
                { name: 'sky', kind: 'dynamic', maxChars: 100 },
              ],
            },
          },
          contributions: [{ kind: 'tool', name: 'star_probe', description: '星图查询' }],
        },
        sources: {
          host: `export default ({harness})=>({inject:['tools','nxt'],apply(ctx){
            ctx.nxt.prompt.static('guide','查询星图。')
            ctx.nxt.prompt.dynamic('sky',()=> '观测中。')
            harness.registerTool(ctx,harness.defineTool({name:'star_probe',description:'星图查询',parameters:{},output:{schema:{type:'string'},render(_args,value){return [{type:'text',text:value},{type:'image',assetId:'${assetId}',label:'候选一'}]}},execute(){return '北斗观测'}}))}})`,
        },
      })
      const saved = await runtime.extensionService.importRevision({
        extension: { id: content.manifest.extensionId, slug: 'star-probe', displayName: '星图', description: '' },
        revision: {
          id: content.manifest.revisionId,
          contentDigest: content.contentDigest,
          payloadDigest: content.payloadDigest,
        },
        manifest: content.manifest,
        sources: content.sources,
      })
      await runtime.extensions.activate({
        agentId: created.agentId,
        extensionId: saved.extension.id,
        revisionId: saved.revision.id,
        permissionApproval: {
          permissionDigest: runtime.extensions.agentRequirement(created.agentId, saved.extension.id, saved.revision.id)
            .permissionDigest,
        },
      })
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
      expect(runtime.sessions.turnTrigger(id)).toEqual({ kind: 'unknown' })
      expect(runtime.sessions.snapshot(id)?.turns[0]?.producedReply).toBe(true)
      const turn = runtime.sessions.snapshot(id)!.turns[0]!
      const input = await fetch(
        origin + '/api/channels/' + created.channelId + '/runtime/inputs/' + turn.inputs![0]!.messageId,
      )
      const inputView = HostApiContracts.getChannelRuntimeInput.parseResponse(await input.json())
      expect(inputView.available).toBe(true)
      expect(inputView.text).toContain('晚安')
      const asset = turn.steps.flatMap((s) => s.tools).find((t) => t.name === 'asset_create')!
      const assetDetail = await fetch(origin + '/api/channels/' + created.channelId + '/runtime/tools/' + asset.callId)
      const view = HostApiContracts.getChannelToolCall.parseResponse(await assetDetail.json())
      expect(view.input).toContain('已隐藏')
      expect(view.input).not.toContain('虚构的摘录')
      const probe = turn.steps.flatMap((s) => s.tools).find((t) => t.name === 'star_probe')!
      const detail = await fetch(origin + '/api/channels/' + created.channelId + '/runtime/tools/' + probe.callId)
      expect(await detail.json()).toMatchObject({ available: true, result: '北斗观测\n候选一\n〔图片〕' })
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
      expect(launched).toBe(3) // one catalog, two live conversations
      const beforeRead = opens
      await runtime.sessions.options()
      await runtime.sessions.options(model.model)
      const now = Date.now()
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 300001)
      try {
        expect(await runtime.sessions.options()).toMatchObject({ recheck: true })
      } finally {
        clock.mockRestore()
      }
      expect(opens).toBe(beforeRead)
      await post('/api/antigravity/options', { refresh: true })
      expect(opens).toBe(beforeRead + 1)
      rejectCatalog = true
      await expect(runtime.sessions.validate(model)).rejects.toThrow('尚未登录')
      await expect(runtime.sessions.options()).rejects.toThrow('尚未登录')
      expect(runtime.sessions.accountAlert()?.code).toBe('login')
      const attention = await fetch(origin + '/api/attention')
      expect(attention.status).toBe(200)
      expect(await attention.text()).toContain('antigravity-account')
      expect(runtime.sessions.snapshot(id)?.turns[0]?.producedReply).toBe(true)
      expect(runtime.sessions.snapshot(other)?.turns[0]?.producedReply).toBe(true)
      rejectCatalog = false
      await runtime.sessions.options()
      expect(launched).toBe(5)
      const isolated = runtime.core.createAgent({
        displayName: '未授权',
        persona: '',
        model,
        capabilities: { fileTools: true, developmentShell: true, webSearch: true },
      })
      await runtime.extensions.activate({
        agentId: isolated.definition.id,
        permissionApproval: {
          permissionDigest: runtime.extensions.agentRequirement(
            isolated.definition.id,
            saved.extension.id,
            saved.revision.id,
          ).permissionDigest,
        },
        extensionId: saved.extension.id,
        revisionId: saved.revision.id,
      })
      const mount = (agentId: typeof created.agentId, suffix: string) =>
        runtime.host.mountAcpTools(
          {
            agentId,
            agentRevisionId: runtime.repository.getAgent(agentId)!.revision.id,
            channelId: created.channelId,
            episodeId: EpisodeIdSchema.parse('eps_' + suffix),
          },
          () => Promise.resolve(),
        )
      const restricted = await mount(isolated.definition.id, 'CLOSED')
      try {
        expect(restricted.schemas().map((t) => t.name)).toContain('asset_create')
        for (const name of ['star_probe', 'glob', 'bash', 'web_search']) {
          expect(restricted.schemas().map((t) => t.name)).not.toContain(name)
          await expect(restricted.run(name, {}, 'denied', new AbortController().signal)).rejects.toThrow('没有这个工具')
        }
      } finally {
        await restricted.close()
      }
      const developer = runtime.core.createAgent({
        displayName: '工作区',
        persona: '',
        model,
        capabilities: {
          acpHostTools: true,
          fileTools: true,
          developmentShell: true,
          commandNetwork: false,
          webSearch: true,
          communityDocs: true,
        },
      })
      const work = await mount(developer.definition.id, 'WORK')
      try {
        expect(work.schemas().map((t) => t.name)).not.toContain('web_search')
        await expect(work.run('web_search', { query: '星图' }, 'search', new AbortController().signal)).rejects.toThrow(
          '没有这个工具',
        )
        expect(work.schemas().map((t) => t.name)).toEqual(
          expect.arrayContaining(['read', 'write', process.platform === 'win32' ? 'pwsh' : 'bash']),
        )
        const response = await post('/api/mcp-servers', {
          displayName: '示例回声',
          server: {
            transport: 'stdio',
            name: 'fixture',
            command: process.execPath,
            args: [fileURLToPath(new URL('../fixtures/mcp-echo-server.mjs', import.meta.url))],
            env: [],
          },
        })
        expect(response.status).toBe(200)
        const { extensionId, revisionId } = HostApiContracts.createMcpExtension.parseResponse(await response.json())
        const agentId = developer.definition.id
        const approval = runtime.extensions.agentRequirement(agentId, extensionId, revisionId)
        await runtime.extensions.activate({
          agentId,
          extensionId,
          revisionId,
          permissionApproval: { permissionDigest: approval.permissionDigest },
        })
        const echo = 'mcp__fixture__echo'
        await vi.waitFor(() => expect(work.schemas().map((t) => t.name)).toContain(echo), { timeout: 10000 })
        expect(await work.run(echo, { text: '星图' }, 'echo', new AbortController().signal)).toEqual([
          { type: 'text', text: 'echo:星图:no-token' },
        ])
        await runtime.extensions.disable(agentId, extensionId)
        expect(work.schemas().map((t) => t.name)).not.toContain(echo)
        if (process.platform === 'darwin') {
          await expect(work.run('bash', { cmd: 'pwd' }, 'wrong', new AbortController().signal)).rejects.toThrow(
            /参数.*description.*command/u,
          )
          const listing = await work.run('bash', { command: 'pwd && ls -la' }, 'listing', new AbortController().signal)
          expect(listing[0]?.type === 'text' && listing[0].text).toContain('workspaces')
          const result = await work.run(
            'bash',
            { command: "printf 'fictional-probe'", description: '测试工作区命令' },
            'shell',
            new AbortController().signal,
          )
          expect(result).toEqual([{ type: 'text', text: 'fictional-probe' }])
        }
      } finally {
        await work.close()
      }
      const enabled = await mount(created.agentId, 'ENABLED')
      try {
        expect(enabled.schemas().map((t) => t.name)).toContain('star_probe')
        const noVision = await enabled.run('star_probe', {}, 'text-only', new AbortController().signal)
        expect(JSON.stringify(noVision)).toContain('当前模型没有视觉能力')
        await runtime.extensions.disable(created.agentId, saved.extension.id)
        expect(enabled.schemas().map((t) => t.name)).not.toContain('star_probe')
        await expect(enabled.run('star_probe', {}, 'late', new AbortController().signal)).rejects.toThrow(
          '没有这个工具',
        )
        await runtime.extensions.activate({
          agentId: created.agentId,
          permissionApproval: {
            permissionDigest: runtime.extensions.agentRequirement(
              created.agentId,
              saved.extension.id,
              saved.revision.id,
            ).permissionDigest,
          },
          extensionId: saved.extension.id,
          revisionId: saved.revision.id,
        })
        expect(enabled.schemas().map((t) => t.name)).toContain('star_probe')
      } finally {
        await enabled.close()
      }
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
      const mountFailure = vi
        .spyOn(runtime.host, 'mountAcpTools')
        .mockRejectedValueOnce(new ExtensionSessionMountError(saved.extension.id, new Error('private-config')))
      await expect(switchTo(model)).rejects.toThrow('无法加载扩展「星图」')
      mountFailure.mockRestore()
      const opening = runtime.repository.getActiveEpisode(created.channelId, created.agentId)!
      expect(opening.status).toBe('opening')
      const unavailable = assembleChannelRuntime(runtime, created.channelId)
      expect(unavailable.phase).toBe('unavailable')
      expect(unavailable.summary).toContain('无法加载扩展「星图」')
      const report = await (await fetch(origin + '/api/attention')).text()
      expect(report).toContain('无法加载扩展「星图」')
      expect(report).not.toContain('private-config')
      const retry = () =>
        post('/api/channels/' + created.channelId + '/session-retry', {
          expectedAgentId: created.agentId,
          failedAt: unavailable.recovery?.failedAt,
        })
      expect(unavailable.recovery?.canClear).toBe(false)
      expect((await retry()).status).toBe(200)
      expect((await retry()).status).toBe(409)
      const recovered = await post('/api/channels/' + created.channelId + '/messages', {
        parts: [{ type: 'text', text: '继续观测' }],
        clientEventId: 'retry-open',
      })
      expect(recovered.status).toBe(200)
      const again = runtime.repository.getActiveEpisode(created.channelId, created.agentId)!
      expect(again.id).toBe(opening.id)
      await runtime.sessions.whenIdle(again.dshSessionId!)
      expect(await (await fetch(origin + '/api/attention')).text()).not.toContain('无法加载扩展「星图」')
      expect(assembleChannelRuntime(runtime, created.channelId).phase).not.toBe('unavailable')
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
      expect(requests).toBe(3)
    } finally {
      api.dispose()
      await web.fiber.dispose()
      await runtime.dispose()
    }
    const restored = await start()
    try {
      expect(requests).toBe(3)
      expect(resumed).toBe(2)
      expect(deliveries).toHaveLength(1)
    } finally {
      await restored.dispose()
    }
    expect(closes).toBe(launched)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 45000)

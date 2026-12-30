import { handleStrayExtensionError } from '../src/extension-stray-errors.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Context } from '@deepseek-ai/cordis'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { materializeImportedRevision } from '@nekro-nxt/extension-format'
import { ExtensionDataDowngradeError, hostPermissionRequirement } from '@nekro-nxt/extension-runtime'
import {
  AgentIdSchema,
  CommunityReleaseSchema,
  EpisodeIdSchema,
  LinkedAccountIdSchema,
  type AgentId,
  type ChannelId,
  type ExtensionId,
  type ExtensionLayeredConfig,
  type ExtensionPermissions,
} from '@nekro-nxt/contracts'
import { NekroRuntime } from '../src/bootstrap.js'
import { ExtensionCommandPort } from '../src/extension-governance/commands.js'
import { ExtensionGovernanceTools } from '../src/extension-governance/tool-port.js'
import { extensionAgentTools } from '../src/extension-governance/agent-tools.js'
import { CommunitySyncService, type SyncCommunity } from '../src/extension-governance/community-sync.js'
import { ExtensionRequestService, EXTENSION_REQUEST_TTL_MS } from '../src/extension-governance/requests.js'
import { extensionVersions, lineageGraph, revisionProtections } from '../src/extension-governance/versions.js'
import { HostLogService } from '../src/logs/service.js'
import type { ChannelTurnTrigger } from '../src/channel-turn-origin.js'
import { createExtensionRevisionExport } from '../src/host-route-support.js'
import { extensionVerification } from './fixtures/extension-verification.js'

const directories: string[] = []

const NOTICE_POLL = { timeout: 20_000, interval: 100 }

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true })
})

/** Calls the scripted tools one per model request, then ends the turn. */
class ScriptedModel extends LlmAdapter {
  #step = 0
  constructor(readonly script: readonly { readonly name: string; readonly args: unknown }[]) {
    super()
  }
  override providerInfo(provider: string) {
    return { id: provider, name: 'scripted model' }
  }
  override listModels(provider: string) {
    return Promise.resolve([{ provider, id: 'chat-model', name: 'chat', inputModalities: ['text'] as const }])
  }
  override resolveModel(provider: string, model: string) {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      inputModalities: ['text'] as const,
      context: { contextWindow: 128_000 },
    })
  }
  override async *stream(): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    const call = this.script[this.#step++]
    if (call) {
      const id = ToolCallId(`scripted-${this.#step}`)
      const text = JSON.stringify(call.args)
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: call.name, argumentsDelta: text }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: call.name, arguments: text } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '好了。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/**
 * Calls the tool named by the trigger word of the newest request once, then ends the turn; keeps what each tool
 * returned. Reminders and notices carry no trigger word, so they never use up a step.
 */
class TriggeredModel extends ScriptedModel {
  readonly results: string[] = []
  /** System notices the agent was given, in the order first seen. */
  readonly notices = new Set<string>()
  #calls = 0
  readonly #answered = new Set<string>()
  constructor(readonly triggers: Record<string, { readonly name: string; readonly args: unknown }>) {
    super([])
  }
  override async *stream(options?: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    const messages = options?.messages ?? []
    const last = messages.at(-1)
    if (last?.role === 'tool') this.results.push(JSON.stringify(last))
    for (const message of messages) {
      const text = JSON.stringify(message.content)
      if (message.role === 'user' && text.includes('〔系统通知〕')) this.notices.add(text)
    }
    // Each request is `#trigger … [mN]`; a handoff may repeat earlier ones, so each N is answered once.
    const pending = messages
      .filter((message) => message.role === 'user')
      .flatMap((message) => [...JSON.stringify(message.content).matchAll(/(#[a-z-]+)[^[]*\[m(\d+)\]/gu)])
      .filter((match) => this.triggers[match[1]!] !== undefined && !this.#answered.has(match[2]!))
      .sort((left, right) => Number(right[2]) - Number(left[2]))[0]
    if (pending !== undefined) this.#answered.add(pending[2]!)
    const call = pending === undefined ? undefined : this.triggers[pending[1]!]
    if (call) {
      const id = ToolCallId(`triggered-${++this.#calls}`)
      const args = JSON.stringify(call.args)
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: call.name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: call.name, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '好了。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const createRuntime = async (model?: LlmAdapter, logs?: HostLogService) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'nxt-governance-'))
  directories.push(directory)
  const runtime = await NekroRuntime.create({
    ...(logs === undefined ? {} : { logs }),
    coreDatabasePath: path.join(directory, 'core.sqlite'),
    sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
    assetRoot: path.join(directory, 'assets'),
    extensionDataRoot: path.join(directory, 'extensions'),
    extensionCacheRoot: path.join(directory, 'cache'),
    ...(model === undefined
      ? {}
      : {
          configureLlm: (
            context: Parameters<NonNullable<Parameters<typeof NekroRuntime.create>[0]['configureLlm']>>[0],
          ) => {
            context.llm.registerAdapter(['test-provider'], model)
          },
        }),
  })
  await runtime.start()
  return runtime
}

const PROBE_TOOL = `harness.registerTool(ctx, harness.defineTool({
  name: 'gov_probe',
  description: '治理探针',
  parameters: {},
  output: { schema: { type: 'string' }, render(_args, value) { return [{ type: 'text', text: value }] } },
  execute() { return 'ok' },
}))`

/** v1 keeps `{ name }` records; v2 renames the field to `title` and migrates what v1 stored. */
const SOURCE_V1 = `export default ({ harness }) => {
  harness.handle('ping', () => 'v1')
  return { inject: ['tools'], apply(ctx) { ${PROBE_TOOL} } }
}`

const SOURCE_V2 = `export default ({ harness }) => {
  harness.handle('ping', () => 'v2')
  harness.migrateData(async ({ storage }) => {
    let after
    do {
      const page = await storage.list({ after })
      for (const entry of page.entries) {
        if (entry.value && typeof entry.value === 'object' && 'name' in entry.value) {
          await storage.set(entry, { title: entry.value.name })
        }
      }
      after = page.next
    } while (after !== undefined)
  })
  return { inject: ['tools'], apply(ctx) { ${PROBE_TOOL} } }
}`

const importRevision = async (
  runtime: NekroRuntime,
  input: {
    readonly extensionId: string
    readonly revisionId: string
    readonly source: string
    readonly dataVersion?: number
  },
) => {
  const content = materializeImportedRevision({
    manifest: {
      schemaVersion: 7,
      requires: { sdk: 10 },
      extensionId: input.extensionId,
      revisionId: input.revisionId,
      entrypoints: { host: 'source/host.ts' },
      permissions: { permissions: [], networkOrigins: [] },
      contributions: [
        { kind: 'tool', name: 'gov_probe', description: '治理探针' },
        { kind: 'rpc', method: 'ping' },
      ],
      ...(input.dataVersion === undefined ? {} : { dataVersion: input.dataVersion }),
    },
    sources: { host: input.source },
  })
  return runtime.extensionService.importRevision({
    extension: { id: content.manifest.extensionId, slug: 'governance-probe', displayName: '治理探针', description: '' },
    revision: {
      id: content.manifest.revisionId,
      contentDigest: content.contentDigest,
      payloadDigest: content.payloadDigest,
    },
    manifest: content.manifest,
    sources: content.sources,
  })
}

const importBoth = async (runtime: NekroRuntime) => {
  const first = await importRevision(runtime, {
    extensionId: 'ext_GOVERNED',
    revisionId: 'xrv_GOVERNEDONE',
    source: SOURCE_V1,
  })
  const second = await importRevision(runtime, {
    extensionId: 'ext_GOVERNED',
    revisionId: 'xrv_GOVERNEDTWO',
    source: SOURCE_V2,
    dataVersion: 2,
  })
  return { extensionId: first.extension.id, v1: first.revision, v2: second.revision }
}

const storeRecord = (runtime: NekroRuntime, extensionId: ExtensionId, key: string, value: Record<string, string>) =>
  runtime.repository.setExtensionStorageEntry({
    extensionId,
    owner: 'shared',
    partition: 'host',
    key,
    value,
    updatedAt: 1,
    quotaBytes: 1024 * 1024,
  })

const storedValues = (runtime: NekroRuntime, extensionId: ExtensionId) =>
  Object.fromEntries(
    runtime.repository
      .readExtensionDataset(extensionId, { owners: 'all', index: false, library: false })
      .storage.map((entry) => [entry.key, entry.value]),
  )

let channelSequence = 0

const agentWithChannel = async (runtime: NekroRuntime, autonomy: 'manual' | 'confirm' | 'autonomous') => {
  const agent = runtime.core.createAgent({
    displayName: '治理智能体',
    persona: '',
    model: { provider: 'deepseek', model: 'deepseek-v4-flash' },
    capabilities: { extensionAutonomy: autonomy },
  })
  const channel = runtime.core.createChannel({
    connectionId: runtime.internalConnectionId,
    platformChannelId: `governance-${++channelSequence}`,
    kind: 'internal',
  })
  runtime.core.createBinding({ channelId: channel.id, agentId: agent.definition.id, triggerPolicy: 'observe-only' })
  return Promise.resolve({ agentId: agent.definition.id, channelId: channel.id })
}

const saveSharedExtension = (
  runtime: NekroRuntime,
  creator: AgentId,
  config?: ExtensionLayeredConfig,
  capabilities: Pick<ExtensionPermissions, 'host' | 'agent'> = {},
) =>
  runtime.extensionService.saveDynamicPackage({
    slug: 'shared-probe',
    displayName: '共享探针',
    description: '虚构的共享扩展',
    createdByAgentId: creator,
    verification: extensionVerification(['gov_probe'], ['ping']),
    snapshot: {
      name: '共享探针',
      purpose: '验证扩展共享',
      hostCode: SOURCE_V1,
      codeFormat: 'module',
      permissions: { permissions: [], networkOrigins: [], ...capabilities },
      contributions: [
        { kind: 'tool', name: 'gov_probe', description: '治理探针' },
        { kind: 'rpc', method: 'ping' },
      ],
      ...(config === undefined ? {} : { config }),
    },
  })

describe('extension lines', () => {
  it('keeps marked versions and cleans up the rest, joining what follows to the nearest earlier version', async () => {
    const runtime = await createRuntime()
    try {
      const { extensionId, v1, v2 } = await importBoth(runtime)
      const third = await importRevision(runtime, {
        extensionId,
        revisionId: 'xrv_GOVERNEDTHREE',
        source: SOURCE_V1.replace("() => 'v1'", "() => 'v3'"),
        dataVersion: 2,
      })
      const v3 = third.revision
      await runtime.extensions.install({ extensionId, revisionId: v3.id })
      const guarded = () =>
        revisionProtections(runtime.repository, (id) => runtime.extensionData.latestSwitch(id), extensionId)
      expect([...guarded()]).toEqual([[v3.id, 'installed']])

      runtime.repository.setExtensionRevisionKept(v1.id, true)
      expect(guarded().get(v1.id)).toBe('kept')
      const source = runtime.extensionService.revisionSourceDirectory(v2)
      await runtime.extensionService.deleteRevisions(extensionId, [v2.id])
      expect(runtime.repository.getExtensionRevision(v2.id)).toBeUndefined()
      await expect(stat(source)).rejects.toThrow()

      const [line] = lineageGraph(runtime.repository, runtime.extensionService, extensionId, () => guarded())
      expect(line?.nodes.map((node) => [node.label, node.parentRevisionId, node.kept, node.protectedBy])).toEqual([
        ['v1', undefined, true, 'kept'],
        // v3 was made from v2; with v2 gone it hangs off v1 and keeps its generation.
        ['v3', v1.id, false, 'installed'],
      ])

      // The database refuses a version that is in use, and the sources stay where they were.
      await expect(runtime.extensionService.deleteRevisions(extensionId, [v3.id])).rejects.toThrow('正在使用')
      await expect(stat(runtime.extensionService.revisionSourceDirectory(v3))).resolves.toBeDefined()
      await expect(runtime.extensionService.deleteRevisions(extensionId, [v2.id])).rejects.toThrow('已被删除')
    } finally {
      await runtime.dispose()
    }
  })

  it('chains imported versions, labels them by generation and branches into a new line', async () => {
    const runtime = await createRuntime()
    try {
      const { extensionId, v1, v2 } = await importBoth(runtime)
      // A package without lineage becomes the next version of what this machine already has.
      expect(v2).toMatchObject({ parentRevisionId: v1.id, ancestry: [v1.id], origin: 'file', dataVersion: 2 })
      const labels = extensionVersions(runtime.repository, runtime.extensionService, extensionId)
      expect([...labels.values()].map((version) => version.label)).toEqual(['v1', 'v2'])

      const branched = await runtime.extensionActions.perform(
        { kind: 'branch', revisionId: v1.id, name: '治理探针分支', slug: 'governance-branch', copyData: false },
        { kind: 'console' },
      )
      const branch = runtime.repository.getExtension(branched.extensionId!)
      expect(branch?.branchOf).toEqual({ extensionId, revisionId: v1.id })
      const branchRevision = runtime.repository.getExtensionRevision(branched.revisionId!)
      // A branch starts a line of its own; where it came from is recorded on the extension.
      expect(branchRevision).toMatchObject({ origin: 'branch', ancestry: [] })
      expect(branchRevision?.parentRevisionId).toBeUndefined()
      const lines = lineageGraph(runtime.repository, runtime.extensionService, branch!.id)
      expect(lines.map((line) => line.extensionId)).toEqual([extensionId, branch!.id])
      expect(lines[1]?.branchOf).toEqual({ extensionId, revisionId: v1.id })
      // A branch of a branch stays in the same family.
      const nested = await runtime.extensionActions.perform(
        {
          kind: 'branch',
          revisionId: branchRevision!.id,
          name: '分支的分支',
          slug: 'governance-nested',
          copyData: false,
        },
        { kind: 'console' },
      )
      expect(
        lineageGraph(runtime.repository, runtime.extensionService, extensionId).map((line) => line.extensionId),
      ).toEqual([extensionId, branch!.id, nested.extensionId])
    } finally {
      await runtime.dispose()
    }
  })
})

describe('revise tasks', () => {
  it('records a revise from the agent tool and runs its candidate beside the enabled version', async () => {
    const model = new ScriptedModel([{ name: 'nekro_nxt_extension_revise', args: { extension: '治理探针' } }])
    const runtime = await createRuntime(model)
    try {
      const { extensionId, v1 } = await importBoth(runtime)
      const entity = await runtime.createAgentWithInternalChannel({
        displayName: '修改智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { dynamicCreation: true, extensionAutonomy: 'autonomous' },
      })
      await runtime.extensions.install({ extensionId, revisionId: v1.id })
      await runtime.extensionActions.perform(
        { kind: 'enable', extensionId, agentId: entity.agentId },
        { kind: 'console' },
      )
      await runtime.internalChannel.postMessage({
        channelId: entity.channelId,
        clientEventId: 'revise-request',
        parts: [{ type: 'text', text: '把治理探针改一下。' }],
      })
      await expect
        .poll(() => runtime.repository.listAuthoringTasks(entity.agentId)[0]?.kind, NOTICE_POLL)
        .toBe('revise')
      const task = runtime.repository.listAuthoringTasks(entity.agentId)[0]!
      expect(task).toMatchObject({ targetExtensionId: extensionId, baseRevisionId: v1.id })
      const consumer = await agentWithChannel(runtime, 'autonomous')
      const tools = new ExtensionGovernanceTools(runtime)
      expect(tools.list(consumer.agentId)).toMatchObject({ tasks: [], pendingRequests: [] })
      expect(JSON.stringify(tools.list(consumer.agentId))).not.toContain(task.id)
      await expect(tools.prepareRevise(consumer.agentId, { extension: extensionId })).rejects.toThrow(
        '其他智能体的修改任务',
      )
      expect(() => tools.resolveTask(consumer.agentId, task.id)).toThrow('找不到任务')
      const attempt = runtime.repository.listAuthoringAttempts(task.id).at(-1)!
      const episode = runtime.repository.getEpisode(task.episodeId)!
      // The candidate registers gov_probe like the enabled version; it takes over that tool in this conversation.
      await expect(
        runtime.host.runDynamicPackage(episode.dshSessionId!, task.pluginKey, attempt.runnerPackageId!, 'run'),
      ).resolves.toMatchObject({ ok: true, status: 'running' })
    } finally {
      await runtime.dispose()
    }
  })

  it('names the dropped closing brace when later define parameters land inside another one (#145)', async () => {
    const top = {
      plugin: { kind: 'new', idPrefix: 'city' },
      name: '城市探针',
      purpose: '回答当前配置的城市。',
      code: { host: `return { inject: ['tools'], apply(ctx) { ${CITY_TOOL} } }` },
    }
    const model = new TriggeredModel({
      // `config` closed one brace too late: what followed it moved inside.
      '#late': {
        name: 'nekro_nxt_extension_define',
        args: { ...top, config: { ...CITY_CONFIG, testConfig: { city: '试运行市' }, verification: { tools: {} } } },
      },
      // Closed later still: even the required parameters moved, which the declared schema reports as missing.
      '#swallowed': {
        name: 'nekro_nxt_extension_define',
        args: { code: top.code, config: { ...CITY_CONFIG, plugin: top.plugin, name: top.name, purpose: top.purpose } },
      },
      '#prefix': {
        name: 'nekro_nxt_extension_define',
        args: { ...top, plugin: { kind: 'new', idPrefix: 'City1' } },
      },
    })
    const runtime = await createRuntime(model)
    try {
      const entity = await runtime.createAgentWithInternalChannel({
        displayName: '括号智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { dynamicCreation: true, extensionAutonomy: 'autonomous' },
      })
      await say(runtime, entity.channelId, '#late 做一个城市探针')
      await expect.poll(() => model.results.length, NOTICE_POLL).toBe(1)
      expect(model.results[0]).toContain('config 里出现了 testConfig、verification')
      expect(model.results[0]).toContain('少写了一个 }')

      await say(runtime, entity.channelId, '#swallowed 再试一次')
      await expect.poll(() => model.results.length, NOTICE_POLL).toBe(2)
      expect(model.results[1]).toContain('config 里出现了 plugin、name、purpose')
      expect(model.results[1]).not.toContain('missing required property')

      // Other argument problems read one line each, with the path, instead of the raw validator dump.
      await say(runtime, entity.channelId, '#prefix 换个前缀')
      await expect.poll(() => model.results.length, NOTICE_POLL).toBe(3)
      expect(model.results[2]).toContain('plugin.idPrefix：')
      expect(model.results[2]).not.toContain('"code":')
      expect(runtime.repository.listAuthoringTasks(entity.agentId)).toEqual([])
    } finally {
      await runtime.dispose()
    }
  })

  it('sends an upgrade built as a new extension back to revise at define, run and save (#135)', async () => {
    const host = `return { inject: ['tools'], apply(ctx) { ${PROBE_TOOL} } }`
    const define = (name: string) => ({
      name: 'nekro_nxt_extension_define',
      args: { plugin: { kind: 'new', idPrefix: 'dupe' }, name, purpose: '重做一遍。', code: { host } },
    })
    const model = new TriggeredModel({ '#same': define('治理探针'), '#other': define('另一个探针') })
    const runtime = await createRuntime(model)
    try {
      const { extensionId, v1 } = await importBoth(runtime)
      const entity = await runtime.createAgentWithInternalChannel({
        displayName: '重做智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { dynamicCreation: true, extensionAutonomy: 'autonomous' },
      })
      await runtime.extensions.install({ extensionId, revisionId: v1.id })
      await runtime.extensionActions.perform(
        { kind: 'enable', extensionId, agentId: entity.agentId },
        { kind: 'console' },
      )
      await say(runtime, entity.channelId, '#same 重新做一个治理探针')
      await expect.poll(() => model.results.length, NOTICE_POLL).toBe(1)
      expect(model.results[0]).toContain('已经有扩展「治理探针」')
      expect(model.results[0]).toContain('nekro_nxt_extension_revise')
      expect(runtime.repository.listAuthoringTasks(entity.agentId)).toEqual([])

      // Under another name it is defined, but its tool still clashes with the enabled version's.
      await say(runtime, entity.channelId, '#other 换个名字')
      await expect.poll(() => runtime.repository.listAuthoringTasks(entity.agentId).length, NOTICE_POLL).toBe(1)
      const task = runtime.repository.listAuthoringTasks(entity.agentId)[0]!
      const attempt = runtime.repository.listAuthoringAttempts(task.id).at(-1)!
      const sessionId = runtime.repository.getEpisode(task.episodeId)!.dshSessionId!
      await expect.poll(() => runtime.host.sessionStatus(sessionId), NOTICE_POLL).toBe('idle')
      const run = await runtime.host.runDynamicPackage(sessionId, task.pluginKey, attempt.runnerPackageId!, 'run')
      expect(run).toMatchObject({ ok: false })
      const message = run.ok ? '' : run.message
      expect(message).toContain('工具 gov_probe 已经由一个启用中的扩展提供')
      expect(message).not.toContain('to REPLACE')

      // Saving it under the enabled extension's name would add a second extension, not a new version.
      const tools = new ExtensionGovernanceTools(runtime)
      await expect(
        tools.act(entity.agentId, entity.channelId, { kind: 'save', taskId: task.id, name: '治理探针' }),
      ).rejects.toThrow('已经有扩展「治理探针」')
      expect(
        runtime.repository.listExtensions().filter((extension) => extension.displayName === '治理探针'),
      ).toHaveLength(1)
    } finally {
      await runtime.dispose()
    }
  })

  it('loads a revise task’s candidate again when it is gone from this conversation (#135)', async () => {
    const model = new TriggeredModel({
      '#revise': { name: 'nekro_nxt_extension_revise', args: { extension: '治理探针' } },
    })
    const runtime = await createRuntime(model)
    try {
      const { extensionId, v1 } = await importBoth(runtime)
      const entity = await runtime.createAgentWithInternalChannel({
        displayName: '修改智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { dynamicCreation: true, extensionAutonomy: 'autonomous' },
      })
      await runtime.extensions.install({ extensionId, revisionId: v1.id })
      await say(runtime, entity.channelId, '#revise 改一下治理探针')
      await expect
        .poll(() => runtime.repository.listAuthoringTasks(entity.agentId)[0]?.kind, NOTICE_POLL)
        .toBe('revise')
      const opened = runtime.repository.listAuthoringTasks(entity.agentId)[0]!
      const sessionId = runtime.repository.getEpisode(opened.episodeId)!.dshSessionId!
      await expect.poll(() => runtime.host.sessionStatus(sessionId), NOTICE_POLL).toBe('idle')
      await runtime.host.undefineDynamicPlugin(sessionId, opened.pluginKey)

      await say(runtime, entity.channelId, '#revise 接着改')
      await expect.poll(() => model.results.length, NOTICE_POLL).toBe(2)
      expect(model.results[1]).toContain('它的候选不在了，已经重新载入')
      const task = runtime.repository.listAuthoringTasks(entity.agentId)[0]!
      expect(task.id).toBe(opened.id)
      expect(task.pluginKey).not.toBe(opened.pluginKey)
      expect(runtime.host.dynamicInventory(sessionId).map((row) => row.pluginId)).toContain(task.pluginKey)
    } finally {
      await runtime.dispose()
    }
  })
})

/** Answers with the agent configuration it runs with, so a candidate and the enabled version can be told apart. */
const CITY_TOOL = `harness.registerTool(ctx, harness.defineTool({
  name: 'city_probe',
  description: '城市探针',
  parameters: {},
  output: { schema: { type: 'string' }, render(_args, value) { return [{ type: 'text', text: value }] } },
  execute() { return 'city=' + ctx.config().city },
}))`

const CITY_CONFIG = {
  agent: {
    schema: {
      type: 'object' as const,
      dict: { city: { type: 'string' as const, meta: { description: '城市', default: '默认市' } } },
    },
  },
}

const ASK_CITY = { name: 'city_probe', args: {} }

let cityMessage = 0

/** Posts a message and waits until the agent's turn has ended. */
const say = async (runtime: NekroRuntime, channelId: ChannelId, text: string) => {
  await runtime.internalChannel.postMessage({
    channelId,
    clientEventId: `city-${++cityMessage}`,
    parts: [{ type: 'text', text: `${text} [m${cityMessage}]` }],
  })
}

/** Waits for the next city_probe answer and returns it. */
const nextCity = async (model: TriggeredModel, runtime: NekroRuntime, channelId: ChannelId) => {
  const before = model.results.length
  await say(runtime, channelId, '#ask-city 现在是哪个城市？')
  await expect.poll(() => model.results.length, NOTICE_POLL).toBeGreaterThan(before)
  return /city=([^"\\]+)/u.exec(model.results.at(-1)!)?.[1]
}

/** Runs the task's latest candidate in its conversation and waits until it can be saved. */
const runCandidate = async (runtime: NekroRuntime, agentId: AgentId) => {
  const task = runtime.repository.listAuthoringTasks(agentId)[0]!
  const attempt = runtime.repository.listAuthoringAttempts(task.id).at(-1)!
  const sessionId = runtime.repository.getEpisode(task.episodeId)!.dshSessionId!
  await expect.poll(() => runtime.host.sessionStatus(sessionId), NOTICE_POLL).toBe('idle')
  await expect(
    runtime.host.runDynamicPackage(sessionId, task.pluginKey, attempt.runnerPackageId!, 'run'),
  ).resolves.toMatchObject({ ok: true, status: 'running' })
  await expect.poll(() => runtime.repository.getAuthoringTask(task.id)?.status, NOTICE_POLL).toBe('ready')
  return { task, sessionId }
}

const runningCandidates = (runtime: NekroRuntime, sessionId: string) =>
  runtime.host.dynamicInventory(sessionId).filter((row) => row.activeRun !== undefined)

const importCityLine = async (runtime: NekroRuntime) => {
  const content = materializeImportedRevision({
    manifest: {
      schemaVersion: 7,
      requires: { sdk: 10 },
      extensionId: 'ext_CITYLINE',
      revisionId: 'xrv_CITYLINEONE',
      entrypoints: { host: 'source/host.ts' },
      permissions: { permissions: [], networkOrigins: [] },
      contributions: [{ kind: 'tool', name: 'city_probe', description: '城市探针' }],
      config: CITY_CONFIG,
    },
    sources: { host: `export default ({ harness }) => ({ inject: ['tools'], apply(ctx) { ${CITY_TOOL} } })` },
  })
  return runtime.extensionService.importRevision({
    extension: { id: content.manifest.extensionId, slug: 'city-line', displayName: '城市线', description: '' },
    revision: {
      id: content.manifest.revisionId,
      contentDigest: content.contentDigest,
      payloadDigest: content.payloadDigest,
    },
    manifest: content.manifest,
    sources: content.sources,
  })
}

const DEFINE_CITY = {
  name: 'nekro_nxt_extension_define',
  args: {
    plugin: { kind: 'new', idPrefix: 'city' },
    name: '城市探针',
    purpose: '回答当前配置的城市。',
    code: { host: `return { inject: ['tools'], apply(ctx) { ${CITY_TOOL} } }` },
    config: CITY_CONFIG,
    testConfig: { city: '试运行市' },
  },
}

describe('candidates after saving', () => {
  it('gives the enabled version its tools once the saved candidate is enabled in the same conversation', async () => {
    const model = new TriggeredModel({ '#define-city': DEFINE_CITY, '#ask-city': ASK_CITY })
    const runtime = await createRuntime(model)
    try {
      const entity = await runtime.createAgentWithInternalChannel({
        displayName: '城市智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { dynamicCreation: true, extensionAutonomy: 'autonomous' },
      })
      await say(runtime, entity.channelId, '#define-city 做一个城市探针。')
      await expect.poll(() => runtime.repository.listAuthoringTasks(entity.agentId).length, NOTICE_POLL).toBe(1)
      const { task, sessionId } = await runCandidate(runtime, entity.agentId)
      await expect(nextCity(model, runtime, entity.channelId)).resolves.toBe('试运行市')

      const saved = await runtime.extensionActions.perform(
        { kind: 'save', taskId: task.id, name: '城市探针', slug: 'city-probe' },
        { kind: 'console' },
      )
      // Saving alone leaves the candidate running: it is still what the agent tries out.
      expect(runningCandidates(runtime, sessionId)).toHaveLength(1)
      await runtime.extensionActions.perform(
        { kind: 'enable', extensionId: saved.extensionId!, agentId: entity.agentId, values: { city: '正式市' } },
        { kind: 'console' },
      )
      expect(runningCandidates(runtime, sessionId)).toEqual([])
      await expect(nextCity(model, runtime, entity.channelId)).resolves.toBe('正式市')

      await runtime.extensionActions.perform(
        {
          kind: 'configure',
          extensionId: saved.extensionId!,
          layer: 'agent',
          agentId: entity.agentId,
          values: { city: '新市' },
          credentials: {},
        },
        { kind: 'console' },
      )
      await expect(nextCity(model, runtime, entity.channelId)).resolves.toBe('新市')
    } finally {
      await runtime.dispose()
    }
  }, 60_000)

  it('brings the enabled version back after a revise is saved and switched to', async () => {
    const model = new TriggeredModel({
      '#revise-city': { name: 'nekro_nxt_extension_revise', args: { extension: '城市线' } },
      '#ask-city': ASK_CITY,
    })
    const runtime = await createRuntime(model)
    try {
      const { extension, revision } = await importCityLine(runtime)
      const entity = await runtime.createAgentWithInternalChannel({
        displayName: '修改城市智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { dynamicCreation: true, extensionAutonomy: 'autonomous' },
      })
      await runtime.extensions.install({ extensionId: extension.id, revisionId: revision.id })
      await runtime.extensionActions.perform(
        { kind: 'enable', extensionId: extension.id, agentId: entity.agentId, values: { city: '正式市' } },
        { kind: 'console' },
      )
      await expect(nextCity(model, runtime, entity.channelId)).resolves.toBe('正式市')

      await say(runtime, entity.channelId, '#revise-city 改一下城市线。')
      await expect
        .poll(() => runtime.repository.listAuthoringTasks(entity.agentId)[0]?.kind, NOTICE_POLL)
        .toBe('revise')
      const revise = runtime.repository.listAuthoringTasks(entity.agentId)[0]!
      model.triggers['#change-city'] = {
        name: 'nekro_nxt_extension_define',
        args: {
          plugin: { kind: 'existing', pluginId: revise.pluginKey },
          name: '城市线',
          purpose: '回答当前配置的城市，并说明来自第二版。',
          code: { host: `export default ({ harness }) => ({ inject: ['tools'], apply(ctx) { ${CITY_TOOL} } }) // v2` },
          codeFormat: 'module',
          config: CITY_CONFIG,
        },
      }
      await say(runtime, entity.channelId, '#change-city 按说明改。')
      await expect.poll(() => runtime.repository.listAuthoringAttempts(revise.id).length, NOTICE_POLL).toBe(2)
      const { task, sessionId } = await runCandidate(runtime, entity.agentId)
      // While the revise is open its candidate stands in for the enabled version, with the candidate's defaults.
      await expect(nextCity(model, runtime, entity.channelId)).resolves.toBe('默认市')

      const saved = await runtime.extensionActions.perform(
        { kind: 'save', taskId: task.id, description: '回答当前配置的城市。' },
        { kind: 'console' },
      )
      // A new version keeps the extension's name unless the save gives a new one.
      expect(runtime.repository.getExtension(extension.id)).toMatchObject({
        displayName: extension.displayName,
        description: '回答当前配置的城市。',
      })
      // Saving without enable keeps the old version running, and the receipt says so (#151).
      expect(saved.message).toContain('现在运行的还是 v1，切换后才会用上 v2。')
      const tools = new ExtensionGovernanceTools(runtime)
      expect(tools.unswitchedNewest(extension.id)).toEqual({ running: 'v1', newest: 'v2' })
      await runtime.extensionActions.perform(
        { kind: 'switch', extensionId: extension.id, revisionId: saved.revisionId! },
        { kind: 'console' },
      )
      expect(tools.unswitchedNewest(extension.id)).toBeUndefined()
      expect(runningCandidates(runtime, sessionId)).toEqual([])
      await expect(nextCity(model, runtime, entity.channelId)).resolves.toBe('正式市')
    } finally {
      await runtime.dispose()
    }
  }, 60_000)

  it('still mounts an extension whose tool names an open task’s candidate already uses', async () => {
    const model = new TriggeredModel({ '#define-city': DEFINE_CITY, '#ask-city': ASK_CITY })
    const runtime = await createRuntime(model)
    try {
      const { extension } = await importCityLine(runtime)
      const entity = await runtime.createAgentWithInternalChannel({
        displayName: '同名智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { dynamicCreation: true, extensionAutonomy: 'autonomous' },
      })
      await say(runtime, entity.channelId, '#define-city 做一个城市探针。')
      await expect.poll(() => runtime.repository.listAuthoringTasks(entity.agentId).length, NOTICE_POLL).toBe(1)
      const { task } = await runCandidate(runtime, entity.agentId)
      // The task is still open, so its candidate keeps the conversation; the conversation is handed off instead.
      await runtime.extensionActions.perform(
        { kind: 'enable', extensionId: extension.id, agentId: entity.agentId, values: { city: '正式市' } },
        { kind: 'console' },
      )
      expect(runtime.repository.getEpisode(task.episodeId)?.closeReason).toBe('incompatible-activation')
      await expect(nextCity(model, runtime, entity.channelId)).resolves.toBe('正式市')
    } finally {
      await runtime.dispose()
    }
  }, 60_000)
})

describe('trial configuration', () => {
  it('gives the host factory harness.config() with defaults and the task’s test values', async () => {
    const host = `const region = harness.config().region + '/' + harness.config().unit
return { inject: ['tools'], apply(ctx) { harness.registerTool(ctx, harness.defineTool({
  name: 'region_probe',
  description: '地区探针',
  parameters: {},
  output: { schema: { type: 'string' }, render(_args, value) { return [{ type: 'text', text: value }] } },
  execute() { return 'city=' + region },
})) } }`
    const model = new TriggeredModel({
      '#define-region': {
        name: 'nekro_nxt_extension_define',
        args: {
          plugin: { kind: 'new', idPrefix: 'region' },
          name: '地区探针',
          purpose: '回答本机配置的地区。',
          code: { host },
          config: {
            host: {
              schema: {
                type: 'object',
                dict: {
                  region: { type: 'string', meta: { description: '地区', default: '示例区' } },
                  unit: { type: 'string', meta: { description: '单位', default: '摄氏' } },
                },
              },
            },
          },
          testConfig: { region: '试运行区' },
        },
      },
      '#ask-region': { name: 'region_probe', args: {} },
    })
    const runtime = await createRuntime(model)
    try {
      const entity = await runtime.createAgentWithInternalChannel({
        displayName: '地区智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { dynamicCreation: true, extensionAutonomy: 'autonomous' },
      })
      await say(runtime, entity.channelId, '#define-region 做一个地区探针。')
      await expect.poll(() => runtime.repository.listAuthoringTasks(entity.agentId).length, NOTICE_POLL).toBe(1)
      await runCandidate(runtime, entity.agentId)
      await say(runtime, entity.channelId, '#ask-region 现在是哪个地区？')
      await expect.poll(() => model.results.at(-1), NOTICE_POLL).toContain('city=试运行区/摄氏')
    } finally {
      await runtime.dispose()
    }
  }, 60_000)
})

describe('dynamic sandbox', () => {
  it('gives a candidate’s tools the web globals a saved extension has and tells its agent about a stray failure', async () => {
    const host = `return { inject: ['tools'], apply(ctx) { harness.registerTool(ctx, harness.defineTool({
  name: 'globals_probe',
  description: '全局探针',
  parameters: {},
  output: { schema: { type: 'string' }, render(_args, value) { return [{ type: 'text', text: value }] } },
  async execute() {
    const deadline = AbortSignal.any([AbortSignal.timeout(1), new AbortController().signal])
    await new Promise((resolve) => setTimeout(resolve, 20))
    const bytes = new Uint8Array(4)
    crypto.getRandomValues(bytes)
    const url = new URL('https://example.test/path?q=1')
    const controller = new AbortController()
    controller.abort()
    return 'globals=' + [crypto.randomUUID().length, bytes.length, url.searchParams.get('q'), new URLSearchParams({ a: '1' }).toString(), controller.signal.aborted, structuredClone({ n: [7] }).n[0], deadline.reason.name].join(',')
  },
})) } }`
    const model = new TriggeredModel({
      '#define-globals': {
        name: 'nekro_nxt_extension_define',
        args: {
          plugin: { kind: 'new', idPrefix: 'globe' },
          name: '全局探针',
          purpose: '试用沙箱里的全局。',
          code: { host },
        },
      },
      '#ask-globals': { name: 'globals_probe', args: {} },
    })
    const runtime = await createRuntime(model)
    try {
      const entity = await runtime.createAgentWithInternalChannel({
        displayName: '全局智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { dynamicCreation: true, extensionAutonomy: 'autonomous' },
      })
      await say(runtime, entity.channelId, '#define-globals 做一个全局探针。')
      await expect.poll(() => runtime.repository.listAuthoringTasks(entity.agentId).length, NOTICE_POLL).toBe(1)
      const { task } = await runCandidate(runtime, entity.agentId)
      await say(runtime, entity.channelId, '#ask-globals 试一下。')
      await expect.poll(() => model.results.at(-1), NOTICE_POLL).toContain('globals=36,4,1,a=1,true,7,TimeoutError')

      const stray = new Error('虚构的失败')
      stray.stack = `Error: 虚构的失败\n    at cordis-dyn-${task.pluginKey}.js:3:5`
      expect(handleStrayExtensionError(runtime, undefined, stray)).toBe(true)
      await expect
        .poll(() => [...model.notices].join('\n'), NOTICE_POLL)
        .toContain('出错的地方没有被 await 或 catch：虚构的失败')
      expect(handleStrayExtensionError(runtime, undefined, new Error('宿主自己的错误'))).toBe(false)
    } finally {
      await runtime.dispose()
    }
  }, 60_000)
})

describe('extension data across versions', () => {
  it('migrates stored data on switch, refuses to downgrade it and rolls back with the snapshot', async () => {
    const runtime = await createRuntime()
    try {
      const { extensionId, v1, v2 } = await importBoth(runtime)
      await runtime.extensions.install({ extensionId, revisionId: v1.id })
      storeRecord(runtime, extensionId, 'first', { name: '甲' })

      await runtime.extensionActions.perform({ kind: 'switch', extensionId, revisionId: v2.id }, { kind: 'console' })
      expect(storedValues(runtime, extensionId)).toEqual({ first: { title: '甲' } })
      expect(runtime.extensionData.dataVersion(extensionId)).toBe(2)
      expect(runtime.extensionData.listSnapshots(extensionId).map((snapshot) => snapshot.reason)).toEqual(['switch'])

      await expect(runtime.extensions.install({ extensionId, revisionId: v1.id })).rejects.toBeInstanceOf(
        ExtensionDataDowngradeError,
      )
      expect(runtime.repository.getHostInstallation(extensionId)?.extensionRevisionId).toBe(v2.id)

      const rolledBack = await runtime.extensionActions.perform({ kind: 'revert', extensionId }, { kind: 'console' })
      expect(rolledBack.revisionId).toBe(v1.id)
      expect(storedValues(runtime, extensionId)).toEqual({ first: { name: '甲' } })
      expect(runtime.extensionData.dataVersion(extensionId)).toBe(1)
    } finally {
      await runtime.dispose()
    }
  })

  it('previews and performs overwrite and replace migrations between lines, keeping a snapshot to undo', async () => {
    const runtime = await createRuntime()
    try {
      const { extensionId, v1 } = await importBoth(runtime)
      const branched = await runtime.extensionActions.perform(
        { kind: 'branch', revisionId: v1.id, name: '数据目标', slug: 'governance-target', copyData: false },
        { kind: 'console' },
      )
      const target = branched.extensionId!
      storeRecord(runtime, extensionId, 'shared-key', { name: '来源' })
      storeRecord(runtime, extensionId, 'only-source', { name: '只在来源' })
      storeRecord(runtime, target, 'shared-key', { name: '目标' })
      storeRecord(runtime, target, 'only-target', { name: '只在目标' })
      const plan = (mode: 'overwrite' | 'replace') => ({
        source: { kind: 'extension' as const, extensionId },
        targetExtensionId: target,
        mode,
        scope: { owners: 'all' as const, index: true, library: true },
      })

      const overwrite = runtime.extensionData.preview(plan('overwrite'))
      expect(overwrite.diff.storage).toEqual({ added: 1, overwritten: 1, removed: 0, unchanged: 0 })
      expect(overwrite.destructive).toBe(true)
      const replace = runtime.extensionData.preview(plan('replace'))
      expect(replace.diff.storage).toMatchObject({ added: 1, overwritten: 1, removed: 1 })
      expect(storedValues(runtime, target)).toEqual({
        'shared-key': { name: '目标' },
        'only-target': { name: '只在目标' },
      })

      const done = await runtime.extensionActions.perform(
        {
          kind: 'migrate-data',
          targetExtensionId: target,
          source: { kind: 'extension', extensionId },
          mode: 'replace',
        },
        { kind: 'console' },
      )
      expect(done.message).toContain('删除 1')
      expect(storedValues(runtime, target)).toEqual({
        'shared-key': { name: '来源' },
        'only-source': { name: '只在来源' },
      })
      const snapshot = runtime.extensionData.listSnapshots(target).find((entry) => entry.reason === 'migration')
      expect(snapshot).toBeDefined()
      runtime.extensionData.migrate({ ...plan('replace'), source: { kind: 'snapshot', snapshotId: snapshot!.id } })
      expect(storedValues(runtime, target)).toEqual({
        'shared-key': { name: '目标' },
        'only-target': { name: '只在目标' },
      })
    } finally {
      await runtime.dispose()
    }
  })
})

describe('extension autonomy', () => {
  it('checks the requester before exposing the local catalog through the agent tool', async () => {
    const runtime = await createRuntime()
    const context = new Context()
    try {
      const creator = await agentWithChannel(runtime, 'autonomous')
      const consumer = await agentWithChannel(runtime, 'autonomous')
      await saveSharedExtension(runtime, creator.agentId)
      const port = new ExtensionGovernanceTools(runtime)
      const requester = vi
        .spyOn(port, 'requesterAllowed')
        .mockReturnValue({ allowed: false, reason: '请管理员发起扩展管理请求。' })
      const episodeId = EpisodeIdSchema.parse('eps_CATALOGREQUEST')
      const unusedDefinition = () => {
        throw new Error('No definition expected in a catalog request.')
      }
      const list = extensionAgentTools({
        port: () => port,
        authoring: undefined,
        agentId: consumer.agentId,
        channelId: consumer.channelId,
        episodeId,
        sessionId: 'synthetic-catalog-session',
        define: unusedDefinition,
        restore: unusedDefinition,
        setReviseIntent: vi.fn(),
      }).find((tool) => tool.name === 'nekro_nxt_extension_list')!
      await context.plugin(SystemPrompt, { personaPrefix: '', includeHarnessIdentity: false })
      await context.plugin(ToolRuntime)
      context.tools.register(list)
      const execute = () =>
        context.tools.execute({
          callId: ToolCallId('catalog-request'),
          name: list.name,
          arguments: {},
          signal: new AbortController().signal,
        })
      const denied = await execute()
      expect(denied.isError).toBe(true)
      expect(JSON.stringify(denied.content)).toContain('请管理员')
      expect(JSON.stringify(denied.content)).not.toContain('shared-probe')
      expect(requester).toHaveBeenCalledWith(consumer.agentId, episodeId)
      requester.mockReturnValue({ allowed: true })
      const allowed = await execute()
      expect(allowed.isError).toBe(false)
      expect(JSON.stringify(allowed.content)).toContain('shared-probe')
    } finally {
      await context.fiber.dispose()
      await runtime.dispose()
    }
  })

  it('decides by autonomy, reach and risk, never by how often the agent asks', async () => {
    const runtime = await createRuntime()
    try {
      const { extensionId, v2 } = await importBoth(runtime)
      const manual = await agentWithChannel(runtime, 'manual')
      const confirm = await agentWithChannel(runtime, 'confirm')
      const autonomous = await agentWithChannel(runtime, 'autonomous')
      const agent = (entity: { readonly agentId: (typeof manual)['agentId']; readonly channelId: ChannelId }) =>
        ({ kind: 'agent', agentId: entity.agentId, channelId: entity.channelId }) as const
      const enable = (entity: typeof manual) => ({ kind: 'enable', extensionId, agentId: entity.agentId }) as const
      const assess = runtime.extensionActions.assess.bind(runtime.extensionActions)

      expect(assess(enable(manual), agent(manual)).decision).toBe('console')
      expect(assess(enable(confirm), agent(confirm)).decision).toBe('request')
      expect(assess(enable(autonomous), agent(autonomous)).decision).toBe('run')
      // Delegated management includes extensions made by others; publishing still needs approval.
      expect(assess({ kind: 'community-publish', extensionId, notes: '' }, agent(autonomous)).decision).toBe('request')
      await runtime.extensionActions.perform(enable(autonomous), { kind: 'console' })
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect(assess(enable(autonomous), agent(autonomous)).decision).toBe('run')
      }
      // Publishing and data migration always go through an administrator.
      expect(assess({ kind: 'community-publish', extensionId, notes: '' }, agent(autonomous)).decision).toBe('request')
      expect(
        assess(
          {
            kind: 'migrate-data',
            targetExtensionId: extensionId,
            source: { kind: 'extension', extensionId },
            mode: 'overwrite',
          },
          agent(autonomous),
        ).decision,
      ).toBe('request')
      // Switching moves every agent that uses the extension, so it needs confirmation once another agent uses it.
      await runtime.extensionActions.perform(enable(confirm), { kind: 'console' })
      expect(assess({ kind: 'switch', extensionId, revisionId: v2.id }, agent(autonomous)).decision).toBe('request')
      expect(assess(enable(autonomous), { kind: 'administrator', label: '管理员' }).decision).toBe('run')
      expect(assess(enable(autonomous), { kind: 'console' }).decision).toBe('run')
    } finally {
      await runtime.dispose()
    }
  })

  it('discovers another agent’s saved extension and enables or disables only itself with an audit trail', async () => {
    const runtime = await createRuntime()
    try {
      const creator = await agentWithChannel(runtime, 'autonomous')
      const consumer = await agentWithChannel(runtime, 'autonomous')
      const manual = await agentWithChannel(runtime, 'manual')
      const confirm = await agentWithChannel(runtime, 'confirm')
      const { extension, revision } = await saveSharedExtension(runtime, creator.agentId)
      const tools = new ExtensionGovernanceTools(runtime)
      expect(tools.list(manual.agentId)).toMatchObject({
        autonomy: 'manual',
        scope: 'related',
        extensions: [],
      })
      expect(JSON.stringify(tools.list(manual.agentId))).toContain('管理员')
      expect(() => tools.resolveExtension(manual.agentId, extension.id)).toThrow('可访问')
      for (const entity of [consumer, confirm]) {
        expect(tools.list(entity.agentId)).toMatchObject({
          scope: 'local',
          extensions: [
            {
              id: extension.id,
              slug: 'shared-probe',
              createdByYou: false,
              enabledForYou: false,
              installed: false,
              currentVersion: null,
              availableVersion: 'v1',
              enablement: {
                decision: entity === consumer ? 'run' : 'request',
              },
            },
          ],
        })
        expect(tools.resolveExtension(entity.agentId, extension.id).id).toBe(extension.id)
        expect(tools.resolveExtension(entity.agentId, extension.displayName).id).toBe(extension.id)
      }
      const enable = (agentId: AgentId) => ({ kind: 'enable', extensionId: extension.id, agentId }) as const
      expect(await tools.act(manual.agentId, manual.channelId, enable(manual.agentId))).toMatchObject({
        outcome: 'console',
      })
      await runtime.extensionActions.perform(enable(creator.agentId), { kind: 'console' })
      // A shared version switch affects the sole other consumer, even before this agent enables it.
      expect(
        await tools.act(consumer.agentId, consumer.channelId, {
          kind: 'switch',
          extensionId: extension.id,
          revisionId: revision.id,
        }),
      ).toMatchObject({ outcome: 'requested' })
      const denied = await tools.act(consumer.agentId, consumer.channelId, enable(creator.agentId))
      expect(denied.outcome).toBe('console')
      expect(denied.message).toContain('只能给自己')
      expect(await tools.act(consumer.agentId, consumer.channelId, enable(consumer.agentId))).toMatchObject({
        outcome: 'scheduled',
      })
      await expect
        .poll(
          () =>
            runtime.extensionRequests
              .list()
              .find((request) => request.agentId === consumer.agentId && request.kind === 'enable')?.status,
        )
        .toBe('completed')
      expect(runtime.repository.getActivation(consumer.agentId, extension.id)).toBeDefined()
      expect(tools.list(consumer.agentId)).toMatchObject({
        extensions: [{ enabledForYou: true, installed: true, currentVersion: 'v1' }],
      })
      expect(
        await tools.act(consumer.agentId, consumer.channelId, {
          kind: 'disable',
          extensionId: extension.id,
          agentId: creator.agentId,
        }),
      ).toMatchObject({ outcome: 'console' })
      expect(
        await tools.act(consumer.agentId, consumer.channelId, {
          kind: 'disable',
          extensionId: extension.id,
          agentId: consumer.agentId,
        }),
      ).toMatchObject({ outcome: 'scheduled' })
      await expect
        .poll(
          () =>
            runtime.extensionRequests
              .list()
              .find((request) => request.agentId === consumer.agentId && request.kind === 'disable')?.status,
        )
        .toBe('completed')
      expect(runtime.repository.getActivation(consumer.agentId, extension.id)).toBeUndefined()
      expect(runtime.repository.getActivation(creator.agentId, extension.id)).toBeDefined()
      const requested = await tools.act(confirm.agentId, confirm.channelId, enable(confirm.agentId))
      expect(requested.outcome).toBe('requested')
      expect(runtime.repository.getActivation(confirm.agentId, extension.id)).toBeUndefined()
      await runtime.extensionRequests.approve(requested.requestNumber!, { kind: 'console' })
      expect(runtime.extensionRequests.get(requested.requestNumber!)).toMatchObject({
        status: 'completed',
        decidedBy: '控制台管理员',
      })
      expect(runtime.repository.getActivation(confirm.agentId, extension.id)).toBeDefined()
    } finally {
      await runtime.dispose()
    }
  })

  it('reports missing shared or private configuration without exposing another agent’s settings or credentials', async () => {
    const runtime = await createRuntime()
    try {
      const creator = await agentWithChannel(runtime, 'autonomous')
      const consumer = await agentWithChannel(runtime, 'autonomous')
      const { extension, revision } = await saveSharedExtension(runtime, creator.agentId, {
        host: {
          schema: {
            type: 'object',
            dict: {
              endpoint: { type: 'string', meta: { required: true } },
              hostKey: { type: 'string', meta: { required: true, role: 'secret' } },
            },
          },
        },
        agent: {
          schema: {
            type: 'object',
            dict: {
              nickname: { type: 'string', meta: { required: true } },
              agentKey: { type: 'string', meta: { required: true, role: 'secret' } },
            },
          },
        },
      })
      const tools = new ExtensionGovernanceTools(runtime)
      const action = { kind: 'enable', extensionId: extension.id, agentId: consumer.agentId } as const
      expect(tools.list(consumer.agentId)).toMatchObject({
        extensions: [{ enablement: { decision: 'console' } }],
      })
      expect(JSON.stringify(tools.list(consumer.agentId))).toContain('本机配置')
      const missingConfig = await tools.act(consumer.agentId, consumer.channelId, action)
      expect(missingConfig.outcome).toBe('console')
      expect(missingConfig.message).toContain('本机配置')
      const hostKey = await runtime.credentials.save('fictional-shared-secret')
      const creatorKey = await runtime.credentials.save('fictional-creator-secret')
      await runtime.extensions.install({
        extensionId: extension.id,
        revisionId: revision.id,
        config: { endpoint: 'https://example.invalid', hostKey },
      })
      await runtime.extensions.activate({
        agentId: creator.agentId,
        extensionId: extension.id,
        revisionId: revision.id,
        config: { nickname: '虚构私有设置', agentKey: creatorKey },
      })
      runtime.repository.setExtensionStorageEntry({
        extensionId: extension.id,
        owner: creator.agentId,
        partition: 'agent',
        key: 'private',
        value: '虚构私有数据',
        updatedAt: 1,
        quotaBytes: 1024,
      })
      // With the shared configuration complete, what is missing is the agent's own: a required value it passes when
      // enabling, and its credential afterwards.
      const listed = tools.list(consumer.agentId)
      expect(listed).toMatchObject({
        extensions: [{ enablement: { decision: 'run', note: expect.stringContaining('nickname') as unknown } }],
      })
      await expect(runtime.extensionActions.perform(action, { kind: 'console' })).rejects.toThrow('启用前还要填写')
      await expect(tools.act(consumer.agentId, consumer.channelId, action)).rejects.toThrow('values')
      const serialized = JSON.stringify(listed)
      for (const privateValue of [
        hostKey,
        creatorKey,
        'fictional-shared-secret',
        'fictional-creator-secret',
        '虚构私有设置',
        '虚构私有数据',
      ])
        expect(serialized).not.toContain(privateValue)
      // The agent's own credential can only be filled once it is enabled, so it never blocks enabling.
      await runtime.extensions.activate({
        agentId: consumer.agentId,
        extensionId: extension.id,
        revisionId: revision.id,
        config: { nickname: '虚构使用者' },
      })
      expect(runtime.extensionActions.enablementProblem(consumer.agentId, extension.id)).toBeUndefined()
      expect(tools.list(consumer.agentId)).toMatchObject({
        extensions: [{ enablement: { note: expect.stringContaining('你自己的凭据') as unknown } }],
      })
      const consumerKey = await runtime.credentials.save('fictional-consumer-secret')
      await runtime.extensions.updateAgentConfig(consumer.agentId, extension.id, {
        nickname: '虚构使用者',
        agentKey: consumerKey,
      })
      expect(await tools.act(consumer.agentId, consumer.channelId, action)).toMatchObject({ outcome: 'scheduled' })
      await expect
        .poll(() => runtime.extensionRequests.list().find((request) => request.agentId === consumer.agentId)?.status)
        .toBe('completed')
      expect(runtime.repository.getActivation(creator.agentId, extension.id)?.config).toEqual({
        nickname: '虚构私有设置',
        agentKey: creatorKey,
      })
      expect(runtime.repository.getActivation(consumer.agentId, extension.id)?.config).toEqual({
        nickname: '虚构使用者',
        agentKey: consumerKey,
      })
      expect(
        runtime.repository.readExtensionDataset(extension.id, {
          owners: [consumer.agentId],
          index: false,
          library: false,
        }).storage,
      ).toEqual([])
      expect(JSON.stringify(tools.list(consumer.agentId))).not.toContain(consumerKey)
    } finally {
      await runtime.dispose()
    }
  })

  it('inspects configuration and state without exposing credentials or another agent’s settings', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'nxt-governance-logs-'))
    directories.push(root)
    const logs = await HostLogService.open({ dataRoot: root })
    const runtime = await createRuntime(undefined, logs)
    try {
      const creator = await agentWithChannel(runtime, 'autonomous')
      const consumer = await agentWithChannel(runtime, 'confirm')
      const { extension, revision } = await saveSharedExtension(
        runtime,
        creator.agentId,
        {
          host: {
            schema: {
              type: 'object',
              dict: {
                endpoint: { type: 'string', meta: { description: '服务地址', required: true } },
                hostKey: { type: 'string', meta: { description: '服务密钥', required: true, role: 'secret' } },
              },
            },
          },
          agent: {
            schema: {
              type: 'object',
              dict: {
                nickname: { type: 'string', meta: { description: '称呼', required: true, default: '虚构默认称呼' } },
                agentKey: { type: 'string', meta: { description: '个人密钥', role: 'secret' } },
              },
            },
          },
        },
        { host: { network: { mode: 'config', fields: ['endpoint'] } } },
      )
      const hostKey = await runtime.credentials.save('fictional-shared-secret')
      const creatorKey = await runtime.credentials.save('fictional-creator-secret')
      await runtime.extensions.install({
        extensionId: extension.id,
        revisionId: revision.id,
        config: { endpoint: 'https://service.example.test', hostKey },
        permissionApproval: {
          permissionDigest: hostPermissionRequirement(runtime.extensionService.revisionManifest(revision), undefined)
            .permissionDigest,
        },
      })
      await runtime.extensions.activate({
        agentId: creator.agentId,
        extensionId: extension.id,
        revisionId: revision.id,
        config: { nickname: '虚构私有设置', agentKey: creatorKey },
      })
      logs.write({
        level: 'error',
        message: '请求失败 token=fictional-log-token',
        source: { kind: 'extension', id: extension.id, name: '共享探针' },
        scope: { extensionId: extension.id },
      })
      logs.write({
        level: 'error',
        message: '虚构的创建者私有错误',
        source: { kind: 'extension', id: extension.id, name: '共享探针' },
        scope: { extensionId: extension.id, agentId: creator.agentId },
      })
      await logs.flush()

      const tools = new ExtensionGovernanceTools(runtime)
      const inspected = await tools.inspect(consumer.agentId, { kind: 'extension', reference: '共享探针' })
      expect(inspected).toMatchObject({
        extension: { id: extension.id, createdByYou: false },
        config: [
          { layer: 'host', key: 'endpoint', level: 'network', value: 'https://service.example.test' },
          { layer: 'host', key: 'hostKey', level: 'secret', set: true },
          { layer: 'agent', key: 'nickname', level: 'normal', default: '虚构默认称呼' },
          { layer: 'agent', key: 'agentKey', level: 'secret' },
        ],
        agentConfigNote: expect.any(String) as unknown,
        runtime: { installedVersion: 'v1', enabledFor: ['治理智能体'] },
        authority: {
          autonomy: 'confirm',
          requesters: 'everyone',
          actions: { enable: 'request', 'community-publish': 'request' },
        },
      })
      const shape = z
        .object({
          config: z.array(z.record(z.string(), z.unknown())),
          runtime: z.object({ recentLogs: z.array(z.object({ message: z.string() }).loose()) }).loose(),
        })
        .loose()
        .parse(inspected)
      expect(shape.config.find((field) => field['key'] === 'nickname')).not.toHaveProperty('value')
      expect(shape.config.find((field) => field['key'] === 'agentKey')).not.toHaveProperty('set')
      expect(shape.runtime.recentLogs.map((entry) => entry.message)).toEqual(['请求失败 token=[已隐藏]'])
      const serialized = JSON.stringify(inspected)
      for (const privateValue of [
        hostKey,
        creatorKey,
        'fictional-shared-secret',
        'fictional-creator-secret',
        'fictional-log-token',
        '虚构私有设置',
        '虚构的创建者私有错误',
      ])
        expect(serialized).not.toContain(privateValue)

      // Once enabled, the agent sees its own values and its own missing credential, still not the creator's.
      await runtime.extensions.activate({
        agentId: consumer.agentId,
        extensionId: extension.id,
        revisionId: revision.id,
        config: { nickname: '虚构使用者' },
      })
      const own = await tools.inspect(consumer.agentId, { kind: 'extension', reference: extension.id })
      expect(own).toMatchObject({
        config: [{}, {}, { key: 'nickname', value: '虚构使用者' }, { key: 'agentKey', set: false }],
        runtime: { enabledFor: expect.arrayContaining(['治理智能体', '你']) as unknown },
      })
      expect(JSON.stringify(own)).not.toContain('虚构私有设置')
      expect(JSON.stringify(own)).not.toContain(creatorKey)
    } finally {
      await runtime.dispose()
      await logs.close()
    }
  })

  it('takes test values for the candidate from the define tool and refuses credentials there', async () => {
    const host = `return { inject: ['tools'], apply(ctx) { ${PROBE_TOOL} } }`
    const config = {
      agent: {
        schema: {
          type: 'object',
          dict: {
            city: { type: 'string', meta: { description: '城市' } },
            apiKey: { type: 'string', meta: { description: 'API Key', role: 'secret' } },
          },
        },
      },
    }
    const define = (testConfig: Record<string, unknown>) => ({
      name: 'nekro_nxt_extension_define',
      args: {
        plugin: { kind: 'new', idPrefix: 'tcfg' },
        name: '测试配置探针',
        purpose: '验证测试配置。',
        code: { host },
        config,
        testConfig,
      },
    })
    const model = new ScriptedModel([define({ apiKey: 'fictional-agent-secret' }), define({ city: '虚构市' })])
    const runtime = await createRuntime(model)
    try {
      const entity = await runtime.createAgentWithInternalChannel({
        displayName: '配置智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { dynamicCreation: true, extensionAutonomy: 'autonomous' },
      })
      await runtime.internalChannel.postMessage({
        channelId: entity.channelId,
        clientEventId: 'test-config-request',
        parts: [{ type: 'text', text: '做一个查天气的扩展。' }],
      })
      await expect
        .poll(() => {
          const task = runtime.repository.listAuthoringTasks(entity.agentId)[0]
          return task === undefined ? undefined : runtime.authoringTestConfig.values(task.id).agentProvided
        }, NOTICE_POLL)
        .toEqual({ city: '虚构市' })
      const task = runtime.repository.listAuthoringTasks(entity.agentId)[0]!
      // The definition that carried a credential was refused before anything was defined.
      expect(runtime.repository.listAuthoringAttempts(task.id)).toHaveLength(1)
      expect(JSON.stringify(runtime.authoringTestConfig.values(task.id))).not.toContain('fictional-agent-secret')
      await expect(runtime.authoringTestConfig.setAgentValues(task.id, { apiKey: 'x' })).rejects.toThrow('是凭据')
      await expect(runtime.authoringTestConfig.setAgentValues(task.id, { unknown: 'x' })).rejects.toThrow(
        '没有这些字段',
      )
    } finally {
      await runtime.dispose()
    }
  })

  it('binds named credentials in test values, asking an administrator first when automatic use is off', async () => {
    const host = `return { inject: ['tools'], apply(ctx) { ${PROBE_TOOL} } }`
    const config = {
      agent: {
        schema: {
          type: 'object',
          dict: {
            apiKey: { type: 'string', meta: { description: 'API Key', role: 'secret' } },
            backupKey: { type: 'string', meta: { description: '备用 Key', role: 'secret' } },
          },
        },
      },
    }
    const model = new ScriptedModel([
      {
        name: 'nekro_nxt_extension_define',
        args: {
          plugin: { kind: 'new', idPrefix: 'cred' },
          name: '凭据探针',
          purpose: '验证凭据绑定。',
          code: { host },
          config,
          testConfig: { apiKey: { credential: '天气服务' }, backupKey: { credential: '备用天气' } },
        },
      },
    ])
    const runtime = await createRuntime(model)
    try {
      const entity = await runtime.createAgentWithInternalChannel({
        displayName: '凭据智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        // Manual autonomy still develops and test-runs; only the credential needs a yes.
        capabilities: { dynamicCreation: true, extensionAutonomy: 'manual' },
      })
      const guarded = await runtime.credentialLibrary.create({
        name: '天气服务',
        value: 'fictional-weather-key',
        domains: ['api.weather.test'],
        autoUse: false,
      })
      const open = await runtime.credentialLibrary.create({
        name: '备用天气',
        value: 'fictional-backup-key',
        domains: ['api.weather.test'],
        agentScope: { agentIds: [entity.agentId] },
      })
      await runtime.internalChannel.postMessage({
        channelId: entity.channelId,
        clientEventId: 'credential-binding-request',
        parts: [{ type: 'text', text: '做一个查天气的扩展。' }],
      })
      await expect
        .poll(() => runtime.extensionRequests.list('pending').find((request) => request.kind === 'use-credential'))
        .toBeDefined()
      const task = runtime.repository.listAuthoringTasks(entity.agentId)[0]!
      // The open credential is bound at once; the guarded one waits.
      expect(runtime.authoringTestConfig.values(task.id).agentProvided).toEqual({
        backupKey: `credential:named:${open.id}`,
      })
      const request = runtime.extensionRequests.list('pending').find((entry) => entry.kind === 'use-credential')!
      expect(request).toMatchObject({
        agentId: entity.agentId,
        summary: expect.stringContaining('天气服务') as unknown,
      })
      await runtime.extensionRequests.approve(request.number, { kind: 'console' })
      // The approval stays on the credential, for this agent only.
      expect(runtime.credentialLibrary.get(guarded.id)?.approvedAgentIds).toEqual([entity.agentId])
      expect(runtime.authoringTestConfig.values(task.id).agentProvided).toEqual({
        backupKey: `credential:named:${open.id}`,
        apiKey: `credential:named:${guarded.id}`,
      })
      const inspected = JSON.stringify(
        await new ExtensionGovernanceTools(runtime).inspect(entity.agentId, { kind: 'task', reference: task.id }),
      )
      expect(inspected).toContain('"credential":"天气服务"')
      expect(inspected).not.toContain('fictional-weather-key')

      // A credential that is not open to the agent, or does not exist, is refused with what to do.
      await runtime.credentialLibrary.update(open.id, { agentScope: { agentIds: [] } })
      const tools = new ExtensionGovernanceTools(runtime)
      await expect(tools.setTestConfig(task.id, { backupKey: { credential: '备用天气' } })).rejects.toThrow(
        '不对你开放',
      )
      await expect(tools.setTestConfig(task.id, { backupKey: { credential: '不存在' } })).rejects.toThrow(
        'nekro_nxt_credential_request',
      )
      await expect(tools.setTestConfig(task.id, { backupKey: 'fictional-typed-key' })).rejects.toThrow('是凭据')
    } finally {
      await runtime.dispose()
    }
  })

  it('lists credentials to the agent without values and wakes it once a requested one is added', async () => {
    const runtime = await createRuntime()
    try {
      const entity = await agentWithChannel(runtime, 'manual')
      const other = await agentWithChannel(runtime, 'manual')
      await runtime.credentialLibrary.create({
        name: '示例搜索',
        description: '搜索接口',
        value: 'fictional-search-key',
        domains: ['api.search.test'],
      })
      await runtime.credentialLibrary.create({
        name: '他人专用',
        value: 'fictional-private-key',
        usage: 'program',
        agentScope: { agentIds: [other.agentId] },
        autoUse: false,
      })
      // Linked accounts are listed by platform and login, with whether this agent's commands act as them.
      for (const [suffix, login] of [
        ['LISTED1', 'octo-fixture'],
        ['LISTED2', 'second-fixture'],
      ] as const) {
        runtime.repository.linkedAccounts.insertAccount({
          id: LinkedAccountIdSchema.parse(`acc_${suffix}`),
          platform: 'github',
          login,
          source: 'token',
          credentialRef: await runtime.credentials.save(`fictional-account-token-${suffix}`),
          createdAt: 1,
          updatedAt: 1,
        })
      }
      await runtime.linkedAccounts.prepare()
      const revision = runtime.repository.getAgent(entity.agentId)!.revision
      runtime.core.reviseAgent(entity.agentId, revision.id, {
        displayName: revision.displayName,
        persona: revision.persona,
        personaDocument: revision.personaDocument,
        model: revision.model,
        capabilities: {
          ...revision.capabilities,
          commandAccounts: [{ service: 'github', accountId: 'acc_LISTED1', usage: [] }],
        },
        imagePolicy: revision.imagePolicy,
        dynamicClientApprovalPolicy: revision.dynamicClientApprovalPolicy,
      })
      const tools = new ExtensionGovernanceTools(runtime)
      const listed = await tools.listCredentials(entity.agentId)
      expect(listed).toMatchObject({
        credentials: [
          {
            name: '示例搜索',
            description: '搜索接口',
            usage: 'request',
            domains: ['api.search.test'],
            availableToYou: true,
          },
          { name: '他人专用', usage: 'program', autoUse: false, availableToYou: false },
        ],
        accounts: [
          { platform: 'GitHub', login: 'octo-fixture', grantedToYou: true },
          { platform: 'GitHub', login: 'second-fixture', grantedToYou: false },
        ],
        modelProviders: [],
      })
      expect(await tools.listCredentials(other.agentId)).toMatchObject({
        accounts: [{ grantedToYou: false }, { grantedToYou: false }],
      })
      const serialized = JSON.stringify(listed)
      for (const hidden of [
        'fictional-search-key',
        'fictional-private-key',
        'fictional-account-token',
        'credential:local',
        'crd_',
        'acc_',
      ])
        expect(serialized).not.toContain(hidden)

      // An existing credential whose automatic use is off: asking files an approval request instead.
      const guarded = await runtime.credentialLibrary.create({
        name: '受控搜索',
        value: 'fictional-guarded-key',
        usage: 'program',
        envName: 'SEARCH_KEY',
        autoUse: false,
      })
      expect(await tools.listCredentials(entity.agentId)).toMatchObject({
        credentials: expect.arrayContaining([
          expect.objectContaining({ name: '受控搜索', needsApproval: true, envName: 'SEARCH_KEY' }),
        ]) as unknown,
      })
      const asked = z
        .object({ requested: z.boolean(), requestNumber: z.number() })
        .loose()
        .parse(
          tools.requestCredential(entity.agentId, entity.channelId, {
            name: '受控搜索',
            purpose: '命令里查资料',
            domains: [],
            usage: 'program',
          }),
        )
      expect(asked.requested).toBe(true)
      expect(runtime.extensionRequests.get(asked.requestNumber)).toMatchObject({
        kind: 'use-credential',
        status: 'pending',
      })
      await runtime.extensionRequests.approve(asked.requestNumber, { kind: 'console' })
      expect(runtime.credentialLibrary.commandCredentials(entity.agentId).map(({ record }) => record.id)).toEqual([
        guarded.id,
      ])
      expect(runtime.credentialLibrary.commandCredentials(other.agentId)).toEqual([])

      const notify = vi.spyOn(runtime.host, 'notifyAgent')
      expect(
        tools.requestCredential(entity.agentId, entity.channelId, {
          name: '示例搜索',
          purpose: '查资料',
          domains: [],
          usage: 'request',
        }),
      ).toMatchObject({ requested: false })
      expect(
        tools.requestCredential(entity.agentId, entity.channelId, {
          name: '天气服务',
          purpose: '查天气',
          domains: ['api.weather.test'],
          usage: 'request',
        }),
      ).toMatchObject({ requested: true })
      const [pending] = runtime.credentialRequests.list()
      expect(pending).toMatchObject({ name: '天气服务', agentId: entity.agentId, channelId: entity.channelId })
      expect(pending?.route).toBe(
        `/settings/credentials?add=1&name=${encodeURIComponent('天气服务')}&request=${pending?.id}&usage=request&purpose=${encodeURIComponent('查天气')}&domains=api.weather.test`,
      )
      const added = await runtime.credentialLibrary.create({
        name: '天气服务',
        value: 'fictional-weather-key',
        domains: ['api.weather.test'],
      })
      runtime.credentialRequests.fulfil(added.name)
      expect(runtime.credentialRequests.list()).toEqual([])
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: entity.agentId, channelId: entity.channelId }),
      )
    } finally {
      await runtime.dispose()
    }
  })

  it('allows shared code management while requesting approval before copying private data', async () => {
    const runtime = await createRuntime()
    try {
      const creator = await agentWithChannel(runtime, 'autonomous')
      const consumer = await agentWithChannel(runtime, 'autonomous')
      const { extension, revision } = await saveSharedExtension(runtime, creator.agentId)
      const tools = new ExtensionGovernanceTools(runtime)
      const prepared = await tools.prepareRevise(consumer.agentId, { extension: extension.id })
      expect(prepared).toMatchObject({ extensionId: extension.id, baseRevisionId: revision.id })
      const actor = { kind: 'agent', agentId: consumer.agentId } as const
      const branch = {
        kind: 'branch',
        revisionId: revision.id,
        name: '共享分支',
        slug: 'shared-branch',
        copyData: false,
      } as const
      expect(runtime.extensionActions.assess(branch, actor).decision).toBe('run')
      runtime.repository.setExtensionStorageEntry({
        extensionId: extension.id,
        owner: creator.agentId,
        partition: 'agent',
        key: 'private',
        value: '虚构私有数据',
        updatedAt: 1,
        quotaBytes: 1024,
      })
      const branched = await tools.act(consumer.agentId, consumer.channelId, branch)
      expect(branched.outcome).toBe('done')
      const branchId = runtime.repository.getExtensionBySlug('shared-branch')!.id
      expect(
        runtime.repository.readExtensionDataset(branchId, { owners: 'all', index: false, library: false }).storage,
      ).toEqual([])
      const request = await tools.act(consumer.agentId, consumer.channelId, {
        ...branch,
        name: '数据分支',
        slug: 'shared-data-branch',
        copyData: true,
      })
      expect(request.outcome).toBe('requested')
      expect(runtime.repository.getExtensionBySlug('shared-data-branch')).toBeUndefined()
      expect(runtime.extensionRequests.get(request.requestNumber!)?.status).toBe('pending')
    } finally {
      await runtime.dispose()
    }
  })

  it('changes an extension’s name and description by the agent’s autonomy', async () => {
    const runtime = await createRuntime()
    try {
      const creator = await agentWithChannel(runtime, 'autonomous')
      const careful = await agentWithChannel(runtime, 'confirm')
      const manual = await agentWithChannel(runtime, 'manual')
      const { extension } = await saveSharedExtension(runtime, creator.agentId)
      const tools = new ExtensionGovernanceTools(runtime)
      const rename = { kind: 'edit-info', extensionId: extension.id, name: '看懂视频' } as const

      expect((await tools.act(manual.agentId, manual.channelId, rename)).outcome).toBe('console')
      const request = await tools.act(careful.agentId, careful.channelId, rename)
      expect(request.outcome).toBe('requested')
      expect(runtime.repository.getExtension(extension.id)?.displayName).toBe(extension.displayName)

      const done = await tools.act(creator.agentId, creator.channelId, {
        ...rename,
        description: '发来视频，智能体能说出里面发生了什么。',
      })
      expect(done).toMatchObject({ outcome: 'done', message: `已把「${extension.displayName}」改名为「看懂视频」。` })
      expect(runtime.repository.getExtension(extension.id)).toMatchObject({
        slug: extension.slug,
        displayName: '看懂视频',
        description: '发来视频，智能体能说出里面发生了什么。',
      })
      // Leaving the name out keeps it.
      await runtime.extensionActions.perform(
        { kind: 'edit-info', extensionId: extension.id, description: '新的说明。' },
        { kind: 'console' },
      )
      expect(runtime.repository.getExtension(extension.id)).toMatchObject({
        displayName: '看懂视频',
        description: '新的说明。',
      })
    } finally {
      await runtime.dispose()
    }
  })

  it('posts a request, carries it out on approval and answers only where it was approved', async () => {
    const runtime = await createRuntime()
    try {
      const { extensionId } = await importBoth(runtime)
      const entity = await agentWithChannel(runtime, 'confirm')
      const actor = { kind: 'agent', agentId: entity.agentId, channelId: entity.channelId } as const
      const action = { kind: 'enable', extensionId, agentId: entity.agentId } as const
      const requests = runtime.extensionRequests
      const asked = requests.create({ action, actor, assessment: runtime.extensionActions.assess(action, actor) })
      expect(asked.status).toBe('pending')
      // Asking again for the same thing keeps the one request.
      expect(
        requests.create({ action, actor, assessment: runtime.extensionActions.assess(action, actor) }).number,
      ).toBe(asked.number)
      // Notices keep the channel's pacing between messages, so they may take a few seconds to go out.
      await expect
        .poll(() => runtime.repository.findOutboundByNoticeKey(`ext-request:${asked.number}:asked`), NOTICE_POLL)
        .toBeDefined()

      const port = new ExtensionCommandPort(runtime)
      const platform = {
        source: 'platform' as const,
        connectionId: runtime.internalConnectionId,
        platformUserId: 'member-1',
        displayName: '群友',
      }
      await expect(
        port.ext(
          { subcommand: 'approve', target: String(asked.number) },
          { channelId: entity.channelId, agentId: entity.agentId, identity: platform, administrator: false },
        ),
      ).rejects.toThrow('只有 NekroNXT 管理员')
      const message = await port.ext(
        { subcommand: 'approve', target: `#${asked.number}` },
        { channelId: entity.channelId, agentId: entity.agentId, identity: platform, administrator: true },
      )
      expect(message).toBe(`已同意请求 #${asked.number}：已给治理智能体启用「治理探针」。`)
      expect(runtime.repository.getActivation(entity.agentId, extensionId)).toBeDefined()
      expect(requests.get(asked.number)).toMatchObject({ status: 'completed', decidedBy: '群友' })
      // The command's reply already told the channel; no second notice is posted there.
      expect(runtime.repository.findOutboundByNoticeKey(`ext-request:${asked.number}:done`)).toBeUndefined()

      // Approved from the console, the console has the answer; the channel is not told.
      const disable = { kind: 'disable', extensionId, agentId: entity.agentId } as const
      const second = requests.create({
        action: disable,
        actor,
        assessment: runtime.extensionActions.assess(disable, actor),
      })
      await expect(requests.approve(second.number, { kind: 'console' })).resolves.toMatchObject({
        message: expect.stringContaining('停用') as unknown,
      })
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(runtime.repository.findOutboundByNoticeKey(`ext-request:${second.number}:done`)).toBeUndefined()
      await expect(requests.approve(asked.number, { kind: 'console' })).rejects.toThrow('已经被处理')
    } finally {
      await runtime.dispose()
    }
  })

  it('wakes the agent with the outcome when its request is approved after its turn ended (#138)', async () => {
    const model = new TriggeredModel({})
    const runtime = await createRuntime(model)
    try {
      const { extensionId } = await importBoth(runtime)
      const entity = await runtime.createAgentWithInternalChannel({
        displayName: '等待智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { extensionAutonomy: 'confirm' },
      })
      await say(runtime, entity.channelId, '先打个招呼')
      await expect
        .poll(() => runtime.repository.getActiveEpisode(entity.channelId, entity.agentId)?.dshSessionId, NOTICE_POLL)
        .toBeDefined()
      const sessionId = runtime.repository.getActiveEpisode(entity.channelId, entity.agentId)!.dshSessionId!
      await expect.poll(() => runtime.host.sessionStatus(sessionId), NOTICE_POLL).toBe('idle')

      const actor = { kind: 'agent', agentId: entity.agentId, channelId: entity.channelId } as const
      const action = { kind: 'enable', extensionId, agentId: entity.agentId } as const
      const asked = runtime.extensionRequests.create({
        action,
        actor,
        assessment: runtime.extensionActions.assess(action, actor),
      })
      await runtime.extensionRequests.approve(asked.number, { kind: 'console' })
      // Nobody speaks again: the outcome itself starts the agent's next turn.
      await expect
        .poll(() => [...model.notices].some((notice) => notice.includes(`扩展请求 #${asked.number}`)), NOTICE_POLL)
        .toBe(true)

      // An agent with no live conversation cannot be woken; the host says so instead of dropping it silently.
      const idle = await agentWithChannel(runtime, 'confirm')
      const idleActor = { kind: 'agent', agentId: idle.agentId, channelId: idle.channelId } as const
      const idleAction = { kind: 'enable', extensionId, agentId: idle.agentId } as const
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const unheard = runtime.extensionRequests.create({
        action: idleAction,
        actor: idleActor,
        assessment: runtime.extensionActions.assess(idleAction, idleActor),
      })
      await runtime.extensionRequests.approve(unheard.number, { kind: 'console' })
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`扩展请求 #${unheard.number} 的结果没有送到智能体`))
      warn.mockRestore()
    } finally {
      await runtime.dispose()
    }
  })

  it('links a passed review to the public page and says the report needs the publisher signed in (#131)', async () => {
    const runtime = await createRuntime()
    try {
      const { extensionId } = await importBoth(runtime)
      const entity = await agentWithChannel(runtime, 'autonomous')
      const actor = { kind: 'agent', agentId: entity.agentId, channelId: entity.channelId } as const
      const action = { kind: 'community-publish', extensionId, notes: '首发。' } as const
      const requests = runtime.extensionRequests
      const publish = (releaseId: string) =>
        requests.recordAutonomous({
          action,
          actor,
          assessment: runtime.extensionActions.assess(action, actor),
          result: {
            message: '已发布。',
            extensionId,
            releaseId,
            pageUrl: 'https://community.example/extensions/ext_fixture',
          },
        })
      const passed = publish('rel_passed')
      const flagged = publish('rel_flagged')
      const reportUrl = (releaseId: string) => `https://community.example/me/releases/${releaseId}`
      vi.spyOn(runtime.community, 'review').mockImplementation((releaseId) =>
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The watcher reads only these fields.
        Promise.resolve({
          status: releaseId === 'rel_passed' ? 'passed' : 'flagged',
          reportUrl: reportUrl(releaseId),
          rating: null,
          deterministic: [],
          ai: null,
        } as unknown as Awaited<ReturnType<typeof runtime.community.review>>),
      )
      await requests.watchReviews()
      const noticeText = (number: number) => {
        const part = runtime.repository.findOutboundByNoticeKey(`ext-request:${number}:review`)?.intent.parts[0]
        return part?.type === 'text' ? part.text : undefined
      }
      await expect
        .poll(() => noticeText(passed.number), NOTICE_POLL)
        .toContain('https://community.example/extensions/ext_fixture')
      await expect
        .poll(() => noticeText(flagged.number), NOTICE_POLL)
        .toContain(`审查报告（登录社区账号后查看）：${reportUrl('rel_flagged')}`)
    } finally {
      await runtime.dispose()
    }
  })

  it('asks an administrator before installing from the community and installs only the release asked for', async () => {
    const runtime = await createRuntime()
    try {
      const entity = await agentWithChannel(runtime, 'autonomous')
      const tools = new ExtensionGovernanceTools(runtime)
      const detail = (releaseId: string, permissions: { key: string; level: string; label: string }[]) =>
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Install reads only these fields.
        ({
          id: 'ext_COMMUNITYFIXTURE',
          displayName: '天气卡片',
          publisher: { handle: 'fixture-author' },
          latest: { id: releaseId, number: 3, permissions, reviewStatus: 'passed', rating: { score: 4.3 } },
        }) as unknown as Awaited<ReturnType<typeof runtime.community.getExtension>>
      const network = [{ key: 'network', level: 'elevated', label: '访问网络', layer: 'agent' }]
      const getExtension = vi.spyOn(runtime.community, 'getExtension').mockResolvedValue(detail('rel_first', network))
      const install = {
        kind: 'community-install',
        communityExtensionId: 'ext_COMMUNITYFIXTURE',
        agentId: entity.agentId,
        reason: '群里想看天气',
      } as const

      await expect(tools.act(entity.agentId, entity.channelId, install)).resolves.toMatchObject({
        outcome: 'requested',
      })
      const [request] = runtime.extensionRequests.list('pending')
      expect(request?.summary).toBe('从社区安装「天气卡片」 #3（@fixture-author，审查通过，评分 4.3）')
      await expect
        .poll(
          () => runtime.repository.findOutboundByNoticeKey(`ext-request:${request!.number}:asked`)?.intent.parts,
          NOTICE_POLL,
        )
        .toEqual([
          expect.objectContaining({
            text: expect.stringMatching(/访问网络.*理由：群里想看天气/) as unknown,
          }),
        ])

      // A newer release appeared before the approval: nothing is installed.
      getExtension.mockResolvedValue(detail('rel_second', network))
      await expect(runtime.extensionRequests.approve(request!.number, { kind: 'console' })).rejects.toThrow(
        '已经有了新的发布',
      )

      // High-risk permissions are not the agent's to ask for at all.
      getExtension.mockResolvedValue(detail('rel_third', [{ key: 'commands', level: 'high', label: '运行命令' }]))
      await expect(tools.act(entity.agentId, entity.channelId, install)).resolves.toMatchObject({
        outcome: 'console',
      })
    } finally {
      await runtime.dispose()
    }
  })

  it('checks a publish before asking and shows the administrator what goes out (#121)', async () => {
    const runtime = await createRuntime()
    try {
      const entity = await agentWithChannel(runtime, 'autonomous')
      const { extension } = await saveSharedExtension(
        runtime,
        entity.agentId,
        {
          host: {
            schema: { type: 'object', dict: { endpoint: { type: 'string', meta: { description: '服务地址' } } } },
          },
        },
        { host: { network: { mode: 'config', fields: ['endpoint'] } } },
      )
      const unused = () => {
        throw new Error('No definition expected in a publish.')
      }
      const action = extensionAgentTools({
        port: () => new ExtensionGovernanceTools(runtime),
        authoring: undefined,
        agentId: entity.agentId,
        channelId: entity.channelId,
        episodeId: EpisodeIdSchema.parse('eps_PUBLISHCHECK'),
        sessionId: 'synthetic-publish-session',
        define: unused,
        restore: unused,
        setReviseIntent: vi.fn(),
      }).find((tool) => tool.name === 'nekro_nxt_extension_action')!
      const publish = (args: Record<string, unknown>) =>
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The action tool reads no execution context.
        action.execute({ action: 'publish', extension: extension.id, ...args }, {} as never)

      await expect(publish({})).rejects.toThrow('publish 要在 notes 里写这次更新了什么')
      await expect(publish({ notes: '  ' })).rejects.toThrow('publish 要在 notes 里写这次更新了什么')
      await expect(publish({ notes: '首发。', summary: '长'.repeat(161) })).rejects.toThrow(
        'summary 是一句话简介，最多 160 字。',
      )
      await expect(publish({ notes: '首发。', tags: Array.from({ length: 9 }, () => '标签') })).rejects.toThrow(
        'tags 最多 8 个',
      )
      await expect(publish({ notes: '首发。', sourceUrl: 'ftp://example.com/source' })).rejects.toThrow(
        'sourceUrl 要写完整的 https 链接。',
      )
      await expect(publish({ notes: '首发。', sourceUrl: 'http://example.com/source' })).rejects.toThrow(
        'sourceUrl 要写完整的 https 链接。',
      )
      await expect(publish({ notes: '首发。', tags: ['超'.repeat(21)] })).rejects.toThrow('每个 1 到 20 字')
      // Not signed in: nothing is asked of an administrator who cannot make it work.
      await expect(publish({ notes: '首发。' })).rejects.toThrow(
        '这台 NekroNXT 还没有登录社区，请管理员先在「社区 → 账号」登录。',
      )
      // Withdrawing needs the same sign-in.
      await expect(
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The action tool reads no execution context.
        action.execute({ action: 'withdraw', releaseId: 'rel_fixture' }, {} as never),
      ).rejects.toThrow('还没有登录社区')
      expect(runtime.extensionRequests.list('pending')).toEqual([])

      vi.spyOn(runtime.community, 'signedIn').mockReturnValue(true)
      await expect(
        publish({
          notes: '首次发布，支持查询虚构城市的天气。',
          summary: '查询虚构城市的天气。',
          description: '## 用法\n\n问「示例市天气」。',
          tags: ['天气'],
        }),
      ).resolves.toMatchObject({ outcome: 'requested' })
      const [request] = runtime.extensionRequests.list('pending')
      expect(request?.summary).toMatch(/^把「共享探针」v\d+ 发布到社区$/u)
      const noticeText = () => {
        const part = runtime.repository.findOutboundByNoticeKey(`ext-request:${request!.number}:asked`)?.intent.parts[0]
        return part?.type === 'text' ? part.text : undefined
      }
      await expect.poll(noticeText, NOTICE_POLL).toContain('更新说明：首次发布，支持查询虚构城市的天气。')
      expect(noticeText()).toContain('简介：查询虚构城市的天气。')
      expect(noticeText()).toContain('同时更新介绍、标签（天气）')
      // A first release shows every permission it asks for.
      expect(noticeText()).toContain('新增权限：')
      const payload = z.object({ action: z.object({ listing: z.unknown() }).passthrough() }).parse(request?.payload)
      expect(payload.action.listing).toEqual({
        summary: '查询虚构城市的天气。',
        description: '## 用法\n\n问「示例市天气」。',
        tags: ['天气'],
      })

      // Against a release that already asked for the same, nothing is new.
      const actor = { kind: 'agent', agentId: entity.agentId, channelId: entity.channelId } as const
      const publishAction = { kind: 'community-publish', extensionId: extension.id, notes: '第二次。' } as const
      const first = runtime.extensionActions.assess(publishAction, actor)
      expect(first.added.length).toBeGreaterThan(0)
      expect(first.level).toBe('normal')
      vi.spyOn(runtime.communitySync, 'cachedItem').mockReturnValue(
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The assessment reads only the newest release's permissions.
        { latest: { permissions: first.added } } as unknown as ReturnType<typeof runtime.communitySync.cachedItem>,
      )
      expect(runtime.extensionActions.assess(publishAction, actor).added).toEqual([])
    } finally {
      await runtime.dispose()
    }
  })

  it('tells the agent why an approved publish failed in words it can act on (#121)', async () => {
    const runtime = await createRuntime()
    try {
      const entity = await agentWithChannel(runtime, 'autonomous')
      const { extension } = await saveSharedExtension(runtime, entity.agentId)
      vi.spyOn(runtime.community, 'signedIn').mockReturnValue(true)
      const outcome = await new ExtensionGovernanceTools(runtime).act(entity.agentId, entity.channelId, {
        kind: 'community-publish',
        extensionId: extension.id,
        notes: '首发。',
      })
      expect(outcome.outcome).toBe('requested')
      // Signed out again before the approval.
      vi.spyOn(runtime.community, 'status').mockResolvedValue({
        communityUrl: 'https://community.example',
        environment: null,
        account: null,
        signedInAt: null,
        updatesAvailable: 0,
      })
      const told = vi.spyOn(runtime.host, 'notifyAgent').mockReturnValue(true)
      await expect(runtime.extensionRequests.approve(outcome.requestNumber!, { kind: 'console' })).rejects.toThrow(
        '还没有登录社区',
      )
      expect(told).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining(
            '已同意，但执行失败：这台 NekroNXT 还没有登录社区，请管理员先在「社区 → 账号」登录。看一下原因再决定怎么处理。',
          ) as unknown,
        }),
      )
    } finally {
      await runtime.dispose()
    }
  })

  it('says after an install which configuration the agent fills and which waits for a person (#121)', async () => {
    const source = await createRuntime()
    const runtime = await createRuntime()
    try {
      const creator = await agentWithChannel(source, 'autonomous')
      const { extension, revision } = await saveSharedExtension(
        source,
        creator.agentId,
        {
          host: {
            schema: {
              type: 'object',
              dict: {
                endpoint: { type: 'string', meta: { description: '服务地址', required: true } },
                hostKey: { type: 'string', meta: { description: '服务密钥', required: true, role: 'secret' } },
              },
            },
          },
          agent: {
            schema: {
              type: 'object',
              dict: {
                nickname: { type: 'string', meta: { description: '称呼', required: true } },
                greeting: { type: 'string', meta: { description: '问候语', default: '你好' } },
                agentKey: { type: 'string', meta: { description: '个人密钥', required: true, role: 'secret' } },
              },
            },
          },
        },
        { host: { network: { mode: 'config', fields: ['endpoint'] } } },
      )
      const exported = await createExtensionRevisionExport(source, extension.id, revision.id)
      const entity = await agentWithChannel(runtime, 'autonomous')
      vi.spyOn(runtime.community, 'getExtension').mockResolvedValue(
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Install reads only these fields.
        {
          id: extension.id,
          displayName: '共享探针',
          publisher: { handle: 'fixture-author' },
          latest: { id: 'rel_01shared', number: 1, permissions: [], reviewStatus: 'passed', rating: null },
        } as unknown as Awaited<ReturnType<typeof runtime.community.getExtension>>,
      )
      vi.spyOn(runtime.community, 'downloadRelease').mockResolvedValue(exported.body)
      const outcome = await new ExtensionGovernanceTools(runtime).act(entity.agentId, entity.channelId, {
        kind: 'community-install',
        communityExtensionId: extension.id,
        agentId: entity.agentId,
        reason: '群里想试试',
      })
      expect(outcome.outcome).toBe('requested')
      const result = await runtime.extensionRequests.approve(outcome.requestNumber!, { kind: 'console' })
      expect(result.message).toContain('已从社区安装「共享探针」')
      expect(result.message).toContain('你可以自己填：「称呼」（nickname，必填）')
      expect(result.message).toContain('要绑定凭据：「个人密钥」（agentKey，必填）')
      expect(result.message).toContain('服务密钥')
      expect(result.message).toContain('nekro_nxt_credential_request')
      expect(result.message).toContain('你可以填，但要管理员确认：「服务地址」（endpoint，必填）')
      // Fields with a default are not listed.
      expect(result.message).not.toContain('greeting')
      // An agent that may change nothing itself leaves every field to an administrator.
      const manual = await agentWithChannel(runtime, 'manual')
      const guidance = runtime.extensionActions.configGuidance(manual.agentId, extension.id)
      expect(guidance).toContain('要管理员在后台填写：「称呼」（nickname，必填）')
      expect(guidance).not.toContain('你可以自己填')
    } finally {
      await runtime.dispose()
      await source.dispose()
    }
  })

  it('supersedes an older pending request for the same thing and lets the agent withdraw its own', async () => {
    const runtime = await createRuntime()
    try {
      const { extensionId } = await importBoth(runtime)
      const entity = await agentWithChannel(runtime, 'confirm')
      const actor = { kind: 'agent', agentId: entity.agentId, channelId: entity.channelId } as const
      const requests = runtime.extensionRequests
      const ask = (action: Parameters<typeof requests.create>[0]['action']) =>
        requests.create({ action, actor, assessment: runtime.extensionActions.assess(action, actor) })
      const enable = ask({ kind: 'enable', extensionId, agentId: entity.agentId })
      // Disabling the same extension for the same agent is a newer answer to the same question.
      const disable = ask({ kind: 'disable', extensionId, agentId: entity.agentId })
      expect(requests.get(enable.number)).toMatchObject({
        status: 'superseded',
        result: { message: `已被请求 #${disable.number} 取代` },
      })
      await expect(requests.approve(enable.number, { kind: 'console' })).rejects.toThrow(
        `请求 #${enable.number} 已被请求 #${disable.number} 取代`,
      )
      await expect
        .poll(
          () => runtime.repository.findOutboundByNoticeKey(`ext-request:${disable.number}:asked`)?.intent.parts,
          NOTICE_POLL,
        )
        .toEqual([expect.objectContaining({ text: expect.stringContaining(`（取代 #${enable.number}）`) as unknown })])

      expect(() => requests.withdraw(disable.number, AgentIdSchema.parse('agt_someoneelse'))).toThrow('不是你发起的')
      expect(requests.withdraw(disable.number, entity.agentId)).toMatchObject({
        status: 'withdrawn',
        result: { message: '发起方已撤回' },
      })
      await expect(requests.approve(disable.number, { kind: 'console' })).rejects.toThrow('发起方已撤回')

      // Configuration changes single fields: a newer request replaces an older one only when it covers every field.
      const configure = (values: Record<string, string>) =>
        ask({ kind: 'configure', extensionId, layer: 'agent', agentId: entity.agentId, values, credentials: {} })
      const city = configure({ city: '甲市' })
      const unit = configure({ unit: '摄氏' })
      expect(requests.get(city.number)).toMatchObject({ status: 'pending' })
      const both = configure({ city: '乙市', unit: '华氏' })
      expect(requests.get(city.number)).toMatchObject({ status: 'superseded' })
      expect(requests.get(unit.number)).toMatchObject({ status: 'superseded' })
      expect(requests.get(both.number)).toMatchObject({ status: 'pending' })
    } finally {
      await runtime.dispose()
    }
  })

  it('lets an autonomous agent enable for itself after its turn and reports how it ended', async () => {
    const runtime = await createRuntime()
    try {
      const { extensionId } = await importBoth(runtime)
      const entity = await agentWithChannel(runtime, 'autonomous')
      const tools = new ExtensionGovernanceTools(runtime)
      const outcome = await tools.act(entity.agentId, entity.channelId, {
        kind: 'enable',
        extensionId,
        agentId: entity.agentId,
      })
      // Enabling changes what is mounted for the agent, so it lands at the agent's safe gap instead of blocking it.
      expect(outcome.outcome).toBe('scheduled')
      await expect.poll(() => runtime.repository.getActivation(entity.agentId, extensionId)).toBeDefined()
      await expect
        .poll(() => runtime.extensionRequests.list().find((request) => request.agentId === entity.agentId)?.status)
        .toBe('completed')
    } finally {
      await runtime.dispose()
    }
  })

  it('settles a waiting request once the agent carries out the same action on its own', async () => {
    const runtime = await createRuntime()
    try {
      const { extensionId } = await importBoth(runtime)
      const entity = await agentWithChannel(runtime, 'confirm')
      const actor = { kind: 'agent', agentId: entity.agentId, channelId: entity.channelId } as const
      const action = { kind: 'enable', extensionId, agentId: entity.agentId } as const
      const requests = runtime.extensionRequests
      const asked = requests.create({ action, actor, assessment: runtime.extensionActions.assess(action, actor) })
      const done = requests.recordAutonomous({
        action: { ...action, reason: '群友想试试' },
        actor,
        assessment: runtime.extensionActions.assess(action, actor),
        result: { message: '已启用。' },
      })
      expect(requests.get(asked.number)).toMatchObject({
        status: 'completed',
        result: { message: `智能体已自主完成（#${done.number}）` },
      })
      await expect(requests.approve(asked.number, { kind: 'console' })).rejects.toThrow('已经被处理')
    } finally {
      await runtime.dispose()
    }
  })

  it('expires requests after a day and rejects with a reason', async () => {
    const runtime = await createRuntime()
    try {
      const { extensionId } = await importBoth(runtime)
      const entity = await agentWithChannel(runtime, 'confirm')
      let now = 1_000
      const requests = new ExtensionRequestService(runtime, () => now)
      const actor = { kind: 'agent', agentId: entity.agentId, channelId: entity.channelId } as const
      const action = { kind: 'enable', extensionId, agentId: entity.agentId } as const
      const assessment = runtime.extensionActions.assess(action, actor)
      const disable = { kind: 'disable', extensionId, agentId: entity.agentId } as const
      const rejected = requests.create({
        action: disable,
        actor,
        assessment: runtime.extensionActions.assess(disable, actor),
      })
      requests.reject(rejected.number, { kind: 'console' }, '先别启用')
      expect(requests.get(rejected.number)).toMatchObject({ status: 'rejected', decidedBy: '控制台管理员' })
      // Filed after the rejection, so there is nothing pending for it to supersede.
      const stale = requests.create({ action, actor, assessment })
      now += EXTENSION_REQUEST_TTL_MS + 1
      expect(requests.get(stale.number)?.status).toBe('expired')
      await expect(requests.approve(stale.number, { kind: 'console' })).rejects.toThrow('已过期')
    } finally {
      await runtime.dispose()
    }
  })
})

describe('administrators', () => {
  it('claims with a one-time code from chat and gives up the code after five wrong tries', async () => {
    const runtime = await createRuntime()
    try {
      const port = new ExtensionCommandPort(runtime)
      const entity = await agentWithChannel(runtime, 'manual')
      const identity = (platformUserId: string) => ({
        source: 'platform' as const,
        connectionId: runtime.internalConnectionId,
        platformUserId,
        displayName: `成员 ${platformUserId}`,
      })
      const context = (platformUserId: string) => ({
        channelId: entity.channelId,
        agentId: entity.agentId,
        identity: identity(platformUserId),
        administrator: runtime.administrators.isAdministrator(runtime.internalConnectionId, platformUserId),
      })
      await expect(port.admin({ action: 'list' }, context('member-1'))).rejects.toThrow('只有 NekroNXT 管理员')
      await expect(port.admin({ action: 'claim', value: '000000' }, context('member-1'))).rejects.toThrow('已失效')

      const { code } = runtime.administrators.createClaimCode()
      const wrong = code === '000000' ? '111111' : '000000'
      for (let attempt = 0; attempt < 5; attempt += 1) {
        await expect(port.admin({ action: 'claim', value: wrong }, context('member-2'))).rejects.toThrow('不正确')
      }
      await expect(port.admin({ action: 'claim', value: code }, context('member-2'))).rejects.toThrow('已失效')

      const fresh = runtime.administrators.createClaimCode()
      expect(await port.admin({ action: 'claim', value: fresh.code }, context('member-1'))).toContain(
        '已成为 NekroNXT 管理员',
      )
      expect(runtime.administrators.isAdministrator(runtime.internalConnectionId, 'member-1')).toBe(true)
      expect(await port.admin({ action: 'list' }, context('member-1'))).toContain('成员 member-1')
      runtime.administrators.remove(runtime.internalConnectionId, 'member-1')
      expect(runtime.administrators.isAdministrator(runtime.internalConnectionId, 'member-1')).toBe(false)
    } finally {
      await runtime.dispose()
    }
  })
})

describe('community sync', () => {
  it('tells same, ahead, behind and diverged lines apart by lineage and owns lines published from here', async () => {
    const runtime = await createRuntime()
    try {
      const { extensionId, v1, v2 } = await importBoth(runtime)
      await runtime.extensions.install({ extensionId, revisionId: v2.id })
      const communityUrl = 'https://community.example.test'
      let latest: { id: string; revisionId: string; parentRevisionId: string | null; ancestry: string[] } = {
        id: 'rel_01one',
        revisionId: v1.id,
        parentRevisionId: null,
        ancestry: [],
      }
      let attention = -1
      const community: SyncCommunity = {
        communityUrl,
        status: () => Promise.resolve({ account: { handle: 'demo-author' } }),
        mine: () => Promise.resolve([]),
        setAttention: (count: number) => {
          attention = count
        },
        checkUpdates: (items) =>
          Promise.resolve(
            new Map(
              items.map((item) => [
                item.extensionId,
                {
                  found: true,
                  delisted: false,
                  delistedReason: null,
                  releaseWithdrawn: false,
                  latest: CommunityReleaseSchema.parse({
                    ...latest,
                    reviewStatus: 'passed',
                    rating: null,
                    permissions: [],
                    packageSize: 1,
                    requiresSdk: 10,
                    notes: '',
                    createdAt: 1,
                    number: 1,
                  }),
                  addedPermissions: [],
                },
              ]),
            ),
          ),
      }
      const sync = new CommunitySyncService({
        repository: runtime.repository,
        community,
        lineage: runtime.extensionService,
      })
      sync.recordInstall(v1, { releaseId: 'rel_01one', number: 1, publisherHandle: 'demo-author' })
      const status = async () => (await sync.check()).items[0]?.status
      let changes = 0
      sync.subscribe(() => {
        changes += 1
      })

      expect(await status()).toBe('local-ahead')
      expect(attention).toBe(0)
      latest = { id: 'rel_01two', revisionId: v2.id, parentRevisionId: v1.id, ancestry: [v1.id] }
      expect(await status()).toBe('same')
      latest = { id: 'rel_01three', revisionId: 'xrv_REMOTETHREE', parentRevisionId: v2.id, ancestry: [v2.id, v1.id] }
      expect(await status()).toBe('remote-ahead')
      expect(attention).toBe(1)
      expect(sync.pending().map((item) => item.extensionId)).toEqual([extensionId])
      latest = { id: 'rel_01other', revisionId: 'xrv_REMOTEOTHER', parentRevisionId: v1.id, ancestry: [v1.id] }
      expect(await status()).toBe('diverged')
      sync.dismiss(extensionId, 'rel_01other')
      expect(sync.pending()).toEqual([])
      expect((await sync.check()).items[0]?.dismissed).toBe(true)
      expect(attention).toBe(0)
      expect(sync.pending()).toEqual([])
      // Every check and the dismissal told the listeners, so attention is recomputed without waiting.
      expect(changes).toBe(6)

      expect(runtime.repository.getExtensionCommunityLink(extensionId, communityUrl)?.role).toBe('subscriber')
      sync.recordPublish(v2, { releaseId: 'rel_01mine', number: 4, publisherHandle: 'demo-author' })
      expect(runtime.repository.getExtensionCommunityLink(extensionId, communityUrl)?.role).toBe('owner')
      // A later install of the same line does not take ownership away.
      sync.recordInstall(v2, { releaseId: 'rel_01mine', number: 4, publisherHandle: 'demo-author' })
      expect(runtime.repository.getExtensionCommunityLink(extensionId, communityUrl)?.role).toBe('owner')
    } finally {
      await runtime.dispose()
    }
  })
})

describe('community sync freshness', () => {
  it('reuses the last check while it is younger than the asked age and checks again once it is older', async () => {
    const runtime = await createRuntime()
    try {
      let now = 1_000_000
      let checks = 0
      const sync = new CommunitySyncService({
        repository: runtime.repository,
        community: {
          communityUrl: 'https://community.example.test',
          status: () => Promise.resolve({ account: null }),
          mine: () => Promise.resolve([]),
          setAttention: () => undefined,
          checkUpdates: () => {
            checks += 1
            return Promise.resolve(new Map())
          },
        },
        lineage: runtime.extensionService,
        now: () => now,
      })
      const hour = 60 * 60_000

      // Nothing checked yet: any age asks the community.
      expect((await sync.current(hour)).checkedAt).toBe(1_000_000)
      expect(checks).toBe(1)
      now += hour - 1
      expect((await sync.current(hour)).checkedAt).toBe(1_000_000)
      expect(checks).toBe(1)
      now += 1
      expect((await sync.current(hour)).checkedAt).toBe(1_000_000 + hour)
      expect(checks).toBe(2)
      // Without an age the last check is reused however old it is.
      now += 10 * hour
      expect((await sync.current()).checkedAt).toBe(1_000_000 + hour)
      expect(checks).toBe(2)
    } finally {
      await runtime.dispose()
    }
  })
})

describe('turn requester', () => {
  /** A runtime with one group channel whose turn opened on `event`; `mbr_admin` is an administrator. */
  const portFor = (
    event: { senderMemberId?: string; facts?: Record<string, unknown>; kind?: string; channelId?: string },
    options: { trigger?: ChannelTurnTrigger; missingIdentity?: boolean; internal?: boolean; agentId?: string } = {},
  ) => {
    const fake = {
      repository: {
        getEpisode: () => ({
          agentId: options.agentId ?? 'agt_fixture',
          dshSessionId: 'session_fixture',
          channelId: 'chn_group',
          lastAdmittedEventId: 'evt_last',
        }),
        getChannelEvent: (eventId: string) =>
          eventId === 'evt_trigger'
            ? { channelId: 'chn_group', kind: 'message-created', ...event }
            : { channelId: 'chn_group', senderMemberId: 'mbr_admin' },
        getChannel: () => ({
          id: 'chn_group',
          kind: options.internal ? 'internal' : 'group',
          connectionId: 'con_fixture',
        }),
        getAgent: () => ({ revision: { capabilities: { extensionRequesters: 'admins' } } }),
      },
      internalConnectionId: 'con_internal',
      host: { turnTrigger: () => options.trigger ?? { kind: 'channel-event', eventId: 'evt_trigger' } },
      core: {
        resolveChannelMemberIdentity: (_connection: string, _channel: string, memberId: string) =>
          options.missingIdentity
            ? undefined
            : {
                platformUserId: memberId === 'mbr_admin' ? 'user-admin' : 'user-member',
              },
      },
      administrators: { isAdministrator: (_connection: string, user?: string) => user === 'user-admin' },
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- requester() reads only these members.
    return new ExtensionGovernanceTools(fake as unknown as NekroRuntime)
  }
  const requester = (event: Parameters<typeof portFor>[0]) =>
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The fake runtime ignores both ids.
    portFor(event).requester('agt_fixture' as AgentId, 'eps_fixture' as never)

  it('answers for the member the agent waited for when a finished wait opened the turn (#147)', () => {
    const wait = (memberId: string) => ({ facts: { responseWait: { memberId, cause: 'quiet', waitedSeconds: 20 } } })
    expect(requester(wait('mbr_admin'))).toEqual({ kind: 'admin' })
    expect(requester(wait('mbr_other'))).toEqual({ kind: 'member', memberId: 'mbr_other' })
    expect(requester({ senderMemberId: 'mbr_admin' })).toEqual({ kind: 'admin' })
    // A scheduled job has nobody behind it.
    expect(requester({ kind: 'control', facts: { extensionJob: { jobId: 'job_fixture' } } })).toEqual({ kind: 'self' })
  })

  it('does not borrow administrator authority from the latest Admission cursor or an arbitrary internal channel', () => {
    expect(requester({ senderMemberId: 'mbr_other' })).toEqual({ kind: 'member', memberId: 'mbr_other' })
    expect(
      portFor({}, { internal: true }).requester(
        AgentIdSchema.parse('agt_fixture'),
        EpisodeIdSchema.parse('eps_fixture'),
      ),
    ).toEqual({ kind: 'unknown' })
    expect(requester({ facts: { extensionJob: { jobId: 'job_fixture' } } })).toEqual({ kind: 'unknown' })
    expect(requester({ facts: { consoleAnchor: true } })).toEqual({ kind: 'admin' })
  })

  it('fails closed for missing, foreign or unresolvable sources and permits explicit self work', () => {
    const agentId = AgentIdSchema.parse('agt_fixture')
    const episodeId = EpisodeIdSchema.parse('eps_fixture')
    for (const port of [
      portFor({ senderMemberId: 'mbr_admin' }, { trigger: { kind: 'unknown' } }),
      portFor({ senderMemberId: 'mbr_admin' }, { agentId: 'agt_other' }),
      portFor({ senderMemberId: 'mbr_admin', channelId: 'chn_other' }),
      portFor({ senderMemberId: 'mbr_admin' }, { missingIdentity: true }),
      portFor({}),
    ]) {
      expect(port.requester(agentId, episodeId)).toEqual({ kind: 'unknown' })
      expect(port.requesterAllowed(agentId, episodeId).allowed).toBe(false)
    }
    const self = portFor({}, { trigger: { kind: 'self' } })
    expect(self.requester(agentId, episodeId)).toEqual({ kind: 'self' })
    expect(self.requesterAllowed(agentId, episodeId).allowed).toBe(true)
  })
})

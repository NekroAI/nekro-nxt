import { CommandRegistrations } from './commands/registrations.js'
import { CommandDefinitionSchema, configSecretKeys, EXTENSION_OUTBOUND_SDK_LEVEL } from '@nekro-nxt/contracts'
import type { Context } from '@deepseek-ai/cordis'
import { type Fiber } from '@deepseek-ai/cordis'
import type { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { AdapterRegistry, type AdapterHostContributionV2 } from '@nekro-nxt/adapter-sdk'
import { JsonValueSchema, parseJsonValue, type JsonValue } from '@nekro-nxt/contracts'
import { canonicalJson, type AgentRevisionRecord } from '@nekro-nxt/core'
import {
  layerConfigSchema,
  manifestAdapter,
  type ExtensionBuildArtifact,
  type ExtensionCaller,
  type ExtensionManifest,
  type LoadedExtension,
  type MountedAttachment,
  type Revision,
} from '@nekro-nxt/extension-runtime'
import {
  type ExtensionHostContext,
  type ExtensionHostEnvironment,
  type ExtensionJsonValue,
  type ExtensionPluginDefinition,
  type ExtensionPluginFactory,
  type ExtensionRpcHandler,
  type ExtensionToolDefinition,
  type NxtHostLayerService,
  type NxtHostService,
  type NxtInboundHandler,
  type NxtOutboundHandler,
  type NxtJobHandler,
  type NxtDataMigration,
  type NxtDataMigrationHandler,
} from '@nekro-nxt/extension-sdk'
import { createHash, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import { defineDshToolFromUnknown, parseDshToolDefinition } from './dsh-interop/unsafe.js'
import { isolatePrivateExtensionServices } from './extension-context.js'
import type { HostLogSink, HostLogWriter } from './logs/service.js'
import { bindLogOwner, withLogOwner } from './logs/bridge.js'
import { extensionLogger } from './extension-logger.js'
import {
  agentConfigWithHostFields,
  configWithPlaceholders,
  NXT_HOST_SERVICE_NAME,
  supportsCredentialPlaceholders,
} from './extension-host-service.js'
import { withToolImages, type ToolImageResolver } from './extension-tool-images.js'
import { bindExtensionTool, type ToolProgressSink } from './extension-tool-context.js'
import type { SessionRegistry } from './session-registry.js'

export class ExtensionSessionMountError extends Error {
  constructor(
    readonly extensionId: Revision['extensionId'],
    cause: unknown,
  ) {
    super('无法加载智能体扩展。', { cause })
  }
}

const PERSISTENT_EXTENSION_HOST_SERVICES = new Set(['tools', NXT_HOST_SERVICE_NAME])

type AgentId = AgentRevisionRecord['agentId']

interface PersistentExtensionContext extends ExtensionHostContext {
  get(service: string): ToolRuntime | NxtHostService | undefined
}

const persistentExtensionContext = (
  context: Context,
  nxt: NxtHostService | undefined,
  config: JsonValue,
  tools: {
    readonly sdk: number
    readonly images: ToolImageResolver | undefined
    readonly progress: ToolProgressSink | undefined
  },
): PersistentExtensionContext => ({
  tools: {
    register: (tool) => {
      const bound = bindExtensionTool(tool, { sdk: tools.sdk, progress: tools.progress })
      return context.tools.register(
        parseDshToolDefinition(tools.images === undefined ? bound : withToolImages(bound, tools.images)),
      )
    },
  },
  ...(nxt === undefined ? {} : { nxt }),
  config: () => config,
  get: (service: string) => (service === 'tools' ? context.tools : service === NXT_HOST_SERVICE_NAME ? nxt : undefined),
})

/** Builds the Session-bound `nxt` of one agent attachment; the Server composition root owns the backends. */
export type PersistentNxtFactory = (input: {
  readonly sdk: number
  readonly agentId: AgentId
  readonly revision: Revision
  /** The agent's configuration. */
  readonly config: JsonValue
  /** The host configuration; secrets declared in `config.host` resolve from it. */
  readonly hostConfig: JsonValue
  readonly sessionId: string
  readonly context: Context
}) => NxtHostService

/** How pictures in one Session's extension Tool results reach the model. */
export type PersistentToolImagesFactory = (input: {
  readonly revision: Revision
  readonly sessionId: string
}) => ToolImageResolver

/** Shows the progress an extension Tool reports for one call of a Session on the channel timeline. */
export type PersistentToolProgress = (
  sessionId: string,
  callId: string,
  update: Parameters<ToolProgressSink>[1],
) => void

/** Builds the host instance's `nxt`, handed to the Host factory once per installation. */
export type PersistentHostNxtFactory = (input: {
  readonly revision: Revision
  readonly config: JsonValue
  /** `requires.sdk` of the Revision; newer `nxt` interfaces check it. */
  readonly sdk: number
}) => NxtHostLayerService

/** Connects the MCP servers an attachment declares inside its Session context; disposed with that context. */
export type PersistentMcpMount = (input: {
  readonly agentId: AgentId
  readonly revision: Revision
  readonly config: JsonValue
  readonly hostConfig: JsonValue
  readonly sessionId: string
  readonly context: Context
}) => Promise<void>

/**
 * Takes out a Session's dynamic candidates whose task is finished and was saved into this extension, before the
 * extension mounts there. A candidate registers its tools in the agent scope, where the enabled version cannot register
 * the same names beside it; from now on the enabled version, with its own configuration, is what the agent uses.
 */
export type ReleaseFinishedCandidates = (extensionId: Revision['extensionId']) => Promise<void>

/** Publishes a validated adapter to the product Registry and mounts its connections. */
export interface PersistentAdapterPort {
  register(owner: string, contribution: AdapterHostContributionV2): Promise<{ dispose(): Promise<void> }>
  mountConnections(adapterKey: string): Promise<void>
}

interface Attachment {
  commands: CommandRegistrations
  commandsReady: boolean
  readonly agentId: AgentId
  readonly config: JsonValue
  readonly fibers: Map<string, Fiber>
  readonly mounting: Map<string, Promise<void>>
  active: boolean
}

interface Instance {
  readonly commands: CommandRegistrations
  readonly sdk: number
  readonly logger?: HostLogWriter
  readonly revision: Revision
  readonly config: JsonValue
  /** What mount code reads from `ctx.config()`: the stored agent configuration over the host's, as code sees them. */
  readonly configView: (config: JsonValue) => JsonValue
  readonly plugin?: ExtensionPluginDefinition
  readonly handlers: Map<string, ExtensionRpcHandler>
  readonly inbound?: NxtInboundHandler
  readonly outbound?: NxtOutboundHandler
  readonly job?: NxtJobHandler
  readonly attachments: Map<AgentId, Attachment>
  active: boolean
}

export interface PersistentInboundHandler {
  readonly agentId: AgentId
  readonly revision: Revision
  readonly config: JsonValue
  readonly hostConfig: JsonValue
  readonly handler: NxtInboundHandler
}

export interface PersistentOutboundHandler {
  readonly agentId: AgentId
  readonly revision: Revision
  readonly config: JsonValue
  readonly hostConfig: JsonValue
  readonly handler: NxtOutboundHandler
}

const ExtensionHostFactorySchema = z.custom<ExtensionPluginFactory<ExtensionHostEnvironment>>(
  (value) => typeof value === 'function',
  'Extension Host default export must be a function.',
)

const ExtensionHostModuleSchema = z.object({ default: ExtensionHostFactorySchema }).passthrough()

const ExtensionPluginDefinitionSchema = z
  .object({
    inject: z.array(z.string()).optional(),
    apply: z.custom<ExtensionPluginDefinition['apply']>(
      (value) => typeof value === 'function',
      'Extension Host plugin apply must be a function.',
    ),
  })
  .passthrough()

export const adapterDescriptorDigest = (contribution: AdapterHostContributionV2): string =>
  createHash('sha256')
    .update(canonicalJson(JsonValueSchema.parse(JSON.parse(JSON.stringify(contribution.descriptor)))))
    .digest('hex')

const unavailableHostNxt = (): NxtHostLayerService => {
  const unavailable = (): never => {
    throw new Error('This Host does not provide the nxt Service.')
  }
  return {
    http: { fetch: unavailable },
    secrets: { get: unavailable, placeholder: unavailable },
    storage: { get: unavailable, set: unavailable, delete: unavailable, list: unavailable },
    render: { svg: unavailable },
    parse: { html: unavailable, feed: unavailable },
    assets: { list: unavailable, get: unavailable, release: unavailable, read: unavailable, stat: unavailable },
    image: { info: unavailable },
    files: {
      write: unavailable,
      read: unavailable,
      stat: unavailable,
      delete: unavailable,
      fromAsset: unavailable,
      toAsset: unavailable,
      fromUrl: unavailable,
      cache: { get: unavailable, put: unavailable, delete: unavailable },
    },
    media: { probe: unavailable, frames: unavailable, audio: unavailable, convert: unavailable },
    commands: { run: unavailable, profiles: unavailable },
    speech: { transcribe: unavailable },
    index: { upsert: unavailable, delete: unavailable, query: unavailable, count: unavailable },
    models: { list: unavailable, complete: unavailable },
  }
}

/**
 * Live Extensions of this Host (扩展形态统一 §3): one host instance per installed Extension, whose Host factory ran
 * once, plus the agent attachments mounted in every Session of each agent the Extension is enabled for.
 */
export class PersistentExtensionMounts {
  readonly #sessions: SessionRegistry<unknown>
  readonly #toolImages: PersistentToolImagesFactory | undefined
  readonly #toolProgress: PersistentToolProgress | undefined
  readonly #instances = new Map<Revision['extensionId'], Instance>()
  /** Extensions whose factory is running; a second load for the same Extension is rejected before it starts. */
  readonly #loading = new Set<Revision['extensionId']>()
  readonly #pending = new Set<Promise<unknown>>()
  #disposal: Promise<void> | undefined
  readonly #nxt: PersistentNxtFactory | undefined
  readonly #hostNxt: PersistentHostNxtFactory | undefined
  readonly #mcp: PersistentMcpMount | undefined
  readonly #adapters: PersistentAdapterPort | undefined
  readonly #logs: HostLogSink | undefined
  readonly #logName: ((revision: Revision) => string) | undefined
  readonly #migrationStorage: ((revision: Revision) => NxtDataMigration['storage']) | undefined
  /**
   * Extensions a revise candidate stands in for, per Session: the candidate registers the same tools, so the saved
   * version stays out of that Session until the candidate stops or the Session ends.
   */
  readonly #yielded = new Map<string, Set<Revision['extensionId']>>()
  /** Per Session with dynamic creation, see {@link ReleaseFinishedCandidates}. */
  readonly #finishedCandidates = new Map<string, ReleaseFinishedCandidates>()

  constructor(
    sessions: SessionRegistry<unknown>,
    options: {
      readonly logs?: HostLogSink
      readonly logName?: (revision: Revision) => string
      readonly nxt?: PersistentNxtFactory
      readonly hostNxt?: PersistentHostNxtFactory
      readonly mcp?: PersistentMcpMount
      readonly adapters?: PersistentAdapterPort
      readonly toolImages?: PersistentToolImagesFactory
      readonly toolProgress?: PersistentToolProgress
      /** Storage a `harness.migrateData` handler rewrites during a version switch. */
      readonly migrationStorage?: (revision: Revision) => NxtDataMigration['storage']
    } = {},
  ) {
    this.#sessions = sessions
    this.#migrationStorage = options.migrationStorage
    this.#logs = options.logs
    this.#logName = options.logName
    this.#toolImages = options.toolImages
    this.#toolProgress = options.toolProgress
    this.#nxt = options.nxt
    this.#hostNxt = options.hostNxt
    this.#mcp = options.mcp
    this.#adapters = options.adapters
  }

  commandHandlers(agentId: AgentId) {
    return [...this.#instances.values()]
      .filter((instance) => instance.active)
      .flatMap((instance) => {
        const attachment = instance.attachments.get(agentId)
        return attachment?.active === true && attachment.commandsReady
          ? attachment.commands.list().map((command) => ({ ...command, agentId, revision: instance.revision }))
          : []
      })
  }

  /** Due-job handler of an Extension attached to the agent, if it registered one. */
  jobHandler(
    agentId: AgentId,
    extensionId: Revision['extensionId'],
  ):
    | {
        readonly revision: Revision
        readonly config: JsonValue
        readonly hostConfig: JsonValue
        readonly handler: NxtJobHandler
      }
    | undefined {
    const instance = this.#instances.get(extensionId)
    const attachment = instance?.attachments.get(agentId)
    return instance?.job === undefined || attachment?.active !== true
      ? undefined
      : { revision: instance.revision, config: attachment.config, hostConfig: instance.config, handler: instance.job }
  }

  /** Inbound hooks of the Extensions attached to the agent, in stable Extension order. */
  inboundHandlers(agentId: AgentId): readonly PersistentInboundHandler[] {
    return [...this.#instances.values()]
      .filter((instance) => instance.active && instance.inbound !== undefined)
      .sort((left, right) => left.revision.extensionId.localeCompare(right.revision.extensionId))
      .flatMap((instance) => {
        const attachment = instance.attachments.get(agentId)
        return attachment?.active === true && instance.inbound !== undefined
          ? [
              {
                agentId,
                revision: instance.revision,
                config: attachment.config,
                hostConfig: instance.config,
                handler: instance.inbound,
              },
            ]
          : []
      })
  }

  /** Outbound handlers of the Extensions attached to the agent, in stable Extension order; the caller orders them. */
  outboundHandlers(agentId: AgentId): readonly PersistentOutboundHandler[] {
    return [...this.#instances.values()]
      .filter((instance) => instance.active && instance.outbound !== undefined)
      .sort((left, right) => left.revision.extensionId.localeCompare(right.revision.extensionId))
      .flatMap((instance) => {
        const attachment = instance.attachments.get(agentId)
        return attachment?.active === true && instance.outbound !== undefined
          ? [
              {
                agentId,
                revision: instance.revision,
                config: attachment.config,
                hostConfig: instance.config,
                handler: instance.outbound,
              },
            ]
          : []
      })
  }

  /** Runs the Host factory once and registers the Extension's adapter; the result is the live host instance. */
  async load(input: {
    readonly revision: Revision
    readonly manifest: ExtensionManifest
    readonly artifact: ExtensionBuildArtifact
    readonly config: JsonValue
  }): Promise<LoadedExtension> {
    if (this.#disposal) throw new Error('Extension mounts are disposed.')
    const { extensionId } = input.revision
    if (this.#instances.has(extensionId) || this.#loading.has(extensionId)) {
      throw new Error('这个扩展已经在本机运行。')
    }
    this.#loading.add(extensionId)
    const pending = this.#load(input)
    this.#pending.add(pending)
    try {
      return await pending
    } catch (error) {
      this.#logs?.write({
        level: 'error',
        message: `扩展加载失败：${error instanceof Error ? error.message : String(error)}`,
        source: {
          kind: 'extension',
          id: extensionId,
          name: this.#logName?.(input.revision) ?? '扩展',
          version: input.revision.id,
        },
        scope: { extensionId, revisionId: input.revision.id },
        details: { error },
      })
      throw error
    } finally {
      this.#pending.delete(pending)
      this.#loading.delete(extensionId)
    }
  }

  async #load(input: {
    readonly revision: Revision
    readonly manifest: ExtensionManifest
    readonly artifact: ExtensionBuildArtifact
    readonly config: JsonValue
  }): Promise<LoadedExtension> {
    const { revision, manifest, artifact, config } = input
    const commands = new CommandRegistrations()
    const source = {
      kind: 'extension' as const,
      id: revision.extensionId,
      name: this.#logName?.(revision) ?? '扩展',
      version: revision.id,
    }
    const scope = { extensionId: revision.extensionId, revisionId: revision.id }
    const logger = this.#logs?.logger(source, scope)
    logger?.info('正在加载扩展。')
    const handlers = new Map<string, ExtensionRpcHandler>()
    const expectedAdapter = manifestAdapter(manifest)
    const placeholders = supportsCredentialPlaceholders({ mode: 'activation', sdk: manifest.requires?.sdk ?? 7 })
    const configView = (layer: 'host' | 'agent', value: JsonValue) =>
      configWithPlaceholders(value, {
        ownerKey: revision.extensionId,
        secretKeys: configSecretKeys(layerConfigSchema(manifest, layer)),
        placeholders,
      })
    const hostConfigView = configView('host', config)
    let inbound: NxtInboundHandler | undefined
    let outbound: NxtOutboundHandler | undefined
    let job: NxtJobHandler | undefined
    let migration: NxtDataMigrationHandler | undefined
    let plugin: ExtensionPluginDefinition | undefined
    let adapter: AdapterHostContributionV2 | undefined
    if (artifact.hostEntry) {
      let factoryOpen = true
      const loaded = ExtensionHostModuleSchema.parse(
        await import(`${pathToFileURL(artifact.hostEntry).href}?build=${artifact.buildKey}`),
      )
      const whileFactoryOpen = (name: string) => {
        if (!factoryOpen) throw new Error(`${name} 必须在 factory 阶段注册，不能在每个 Session 中注册。`)
      }
      let factoryResult: unknown
      try {
        const factory = (environment: ExtensionHostEnvironment) =>
          this.#logs
            ? withLogOwner({ sink: this.#logs, source, scope }, () => loaded.default(environment))
            : loaded.default(environment)
        factoryResult = await factory({
          logger: extensionLogger(this.#logs, source, scope, manifest.requires?.sdk ?? 7),
          harness: {
            registerCommand: commands.register,
            defineTool: <Args extends Record<string, ExtensionJsonValue>, Output extends ExtensionJsonValue>(
              options: ExtensionToolDefinition<Args, Output>,
            ): ExtensionToolDefinition<Args, Output> => {
              const definition = defineDshToolFromUnknown(options)
              return Object.assign(options, definition)
            },
            registerTool: (context: ExtensionHostContext, tool: ExtensionToolDefinition) =>
              context.tools.register(tool),
            handle: (method: string, handler: ExtensionRpcHandler) => {
              whileFactoryOpen('harness.handle')
              const normalized = method.trim()
              if (!normalized || typeof handler !== 'function') throw new TypeError('Invalid Extension Host handler.')
              if (handlers.has(normalized)) throw new Error(`界面数据接口重复注册：${normalized}`)
              handlers.set(normalized, handler)
              // The host instance owns the handler; nothing retracts it before the instance is disposed.
              return () => undefined
            },
            registerAdapter: (contribution: AdapterHostContributionV2) => {
              whileFactoryOpen('harness.registerAdapter')
              if (expectedAdapter === undefined) throw new Error('扩展清单没有声明适配器，不能注册适配器。')
              if (adapter !== undefined) throw new Error('一个扩展只能注册一个适配器。')
              adapter = contribution
              return () => undefined
            },
            onInbound: (handler: NxtInboundHandler) => {
              whileFactoryOpen('harness.onInbound')
              if (typeof handler !== 'function') throw new TypeError('harness.onInbound 需要一个处理函数。')
              if (inbound !== undefined) throw new Error('一个扩展只能注册一个入站处理函数。')
              inbound = handler
              return () => {
                inbound = undefined
              }
            },
            onOutbound: (handler: NxtOutboundHandler) => {
              whileFactoryOpen('harness.onOutbound')
              if ((manifest.requires?.sdk ?? 7) < EXTENSION_OUTBOUND_SDK_LEVEL) {
                throw new Error(
                  `使用 harness.onOutbound 的扩展需要声明 requires.sdk 为 ${EXTENSION_OUTBOUND_SDK_LEVEL} 或更高。`,
                )
              }
              if (typeof handler !== 'function') throw new TypeError('harness.onOutbound 需要一个处理函数。')
              if (outbound !== undefined) throw new Error('一个扩展只能注册一个出站处理函数。')
              outbound = handler
              return () => {
                outbound = undefined
              }
            },
            onJob: (handler: NxtJobHandler) => {
              whileFactoryOpen('harness.onJob')
              if (typeof handler !== 'function') throw new TypeError('harness.onJob 需要一个处理函数。')
              if (job !== undefined) throw new Error('一个扩展只能注册一个定时任务处理函数。')
              job = handler
              return () => {
                job = undefined
              }
            },
            migrateData: (handler: NxtDataMigrationHandler) => {
              whileFactoryOpen('harness.migrateData')
              if (typeof handler !== 'function') throw new TypeError('harness.migrateData 需要一个处理函数。')
              if (migration !== undefined) throw new Error('一个扩展只能注册一个数据迁移。')
              migration = handler
              return () => {
                migration = undefined
              }
            },
            config: () => hostConfigView,
          },
          config: hostConfigView,
          nxt: this.#hostNxt?.({ revision, config, sdk: manifest.requires?.sdk ?? 7 }) ?? unavailableHostNxt(),
        })
      } finally {
        factoryOpen = false
      }
      if (factoryResult !== undefined && factoryResult !== null) {
        const parsedPlugin = ExtensionPluginDefinitionSchema.parse(factoryResult)
        const forbiddenServices = parsedPlugin.inject?.filter(
          (service) => !PERSISTENT_EXTENSION_HOST_SERVICES.has(service),
        )
        if (forbiddenServices && forbiddenServices.length > 0) {
          throw new Error(`Extension Host requested unavailable Services: ${forbiddenServices.join(', ')}`)
        }
        plugin = {
          ...(parsedPlugin.inject === undefined ? {} : { inject: parsedPlugin.inject }),
          apply: parsedPlugin.apply,
        }
      }
    }

    commands.seal(
      manifest.contributions.filter((c) => c.kind === 'command').map((c) => CommandDefinitionSchema.strip().parse(c)),
    )

    let registered: { dispose(): Promise<void> } | undefined
    if (expectedAdapter !== undefined) {
      if (adapter === undefined) throw new Error('扩展清单声明了适配器，但 Host factory 没有注册适配器。')
      new AdapterRegistry().register(`candidate:${revision.id}`, adapter)
      if (adapter.descriptor.key !== expectedAdapter.key) throw new Error('适配器实际注册的 key 与扩展清单不一致。')
      if (adapterDescriptorDigest(adapter) !== expectedAdapter.descriptorDigest) {
        throw new Error('适配器描述符与扩展清单不一致。')
      }
      if (!this.#adapters) throw new Error('当前宿主不能加载适配器。')
      registered = await this.#adapters.register(`extension:${revision.extensionId}`, adapter)
      try {
        await this.#adapters.mountConnections(expectedAdapter.key)
      } catch (error) {
        await registered.dispose().catch(() => undefined)
        throw error
      }
    }

    const instance: Instance = {
      commands,
      sdk: manifest.requires?.sdk ?? 7,
      ...((manifest.requires?.sdk ?? 7) >= 9 && logger !== undefined ? { logger } : {}),
      revision,
      config,
      configView: (value) => agentConfigWithHostFields(hostConfigView, configView('agent', value)),
      ...(plugin === undefined ? {} : { plugin }),
      handlers,
      ...(inbound === undefined ? {} : { inbound }),
      ...(outbound === undefined ? {} : { outbound }),
      ...(job === undefined ? {} : { job }),
      attachments: new Map(),
      active: true,
    }
    this.#instances.set(revision.extensionId, instance)
    logger?.info('扩展已加载。')
    return {
      ...(expectedAdapter === undefined ? {} : { adapterKey: expectedAdapter.key }),
      attach: (agentId, agentConfig) => this.#attach(instance, agentId, agentConfig),
      call: (method, value, caller) => this.#call(instance, method, value, caller),
      ...(migration === undefined
        ? {}
        : {
            migrateData: async (from: number, to: number) => {
              const storage = this.#migrationStorage?.(revision)
              if (!storage) throw new Error('当前宿主不能迁移扩展数据。')
              logger?.info(`正在把数据从第 ${from} 版迁移到第 ${to} 版。`)
              const handler = migration!
              const run = () => handler({ from, to, storage })
              await (this.#logs ? withLogOwner({ sink: this.#logs, source, scope }, run) : run())
              logger?.info('数据迁移完成。')
            },
          }),
      ...(registered === undefined
        ? {}
        : {
            releaseAdapter: async () => {
              await registered?.dispose()
              registered = undefined
            },
          }),
      dispose: async () => {
        logger?.info('正在停止扩展。')
        instance.active = false
        if (this.#instances.get(revision.extensionId) === instance) this.#instances.delete(revision.extensionId)
        const failures: unknown[] = []
        for (const attachment of [...instance.attachments.values()]) {
          try {
            await this.#detach(instance, attachment)
          } catch (error) {
            failures.push(error)
          }
        }
        await commands.dispose()
        handlers.clear()
        try {
          await registered?.dispose()
        } catch (error) {
          failures.push(error)
        }
        if (failures.length) logger?.error('扩展停止失败。', { errors: failures })
        else logger?.info('扩展已停止。')
        if (failures.length === 1) throw failures[0]
        if (failures.length > 1) throw new AggregateError(failures, '扩展停止失败。')
      },
    }
  }

  async #call(instance: Instance, method: string, input: JsonValue, caller: ExtensionCaller): Promise<JsonValue> {
    if (!instance.active) throw new Error('这个扩展当前没有在本机运行。')
    const handler = instance.handlers.get(method)
    if (!handler) throw new Error(`界面数据接口未注册：${method}`)
    const source = {
      kind: 'extension' as const,
      id: instance.revision.extensionId,
      name: this.#logName?.(instance.revision) ?? '扩展',
      version: instance.revision.id,
    }
    const scope = {
      extensionId: instance.revision.extensionId,
      revisionId: instance.revision.id,
      operationId: `rpc:${randomUUID()}`,
    }
    const logger = this.#logs?.logger(source, scope)
    const started = performance.now()
    logger?.debug('扩展请求开始。', { method })
    try {
      const invoke = () => handler(input, caller)
      const value = this.#logs ? await withLogOwner({ sink: this.#logs, source, scope }, invoke) : await invoke()
      const result = parseJsonValue(JSON.parse(JSON.stringify(value)))
      logger?.debug('扩展请求完成。', { method, durationMs: Math.round(performance.now() - started) })
      return result
    } catch (error) {
      logger?.error(`扩展请求 ${method} 失败：${error instanceof Error ? error.message : String(error)}`, {
        method,
        error,
        durationMs: Math.round(performance.now() - started),
      })
      throw error
    }
  }

  async #attach(instance: Instance, agentId: AgentId, config: JsonValue): Promise<MountedAttachment> {
    if (!instance.active) throw new Error('这个扩展当前没有在本机运行。')
    if (instance.attachments.has(agentId)) throw new Error('这个扩展已经挂载给该智能体。')
    const attachment: Attachment = {
      commands: instance.commands.fork(),
      commandsReady: false,
      agentId,
      config,
      fibers: new Map(),
      mounting: new Map(),
      active: true,
    }
    instance.attachments.set(agentId, attachment)
    try {
      await Promise.all(
        [...this.#sessions.records()].flatMap((record) => {
          const context = record.handle?.agent.ctx ?? record.toolContext
          return context && record.revision.agentId === agentId
            ? [this.#mountInSession(instance, attachment, record.sessionId, context)]
            : []
        }),
      )
      attachment.commandsReady = true
    } catch (error) {
      try {
        await this.#detach(instance, attachment)
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Extension mount and cleanup failed.')
      }
      throw error
    }
    return {
      pauseCommands: async () => {
        attachment.commandsReady = false
        await attachment.commands.dispose()
        return () => {
          if (attachment.active && instance.active) {
            attachment.commands = instance.commands.fork()
            attachment.commandsReady = true
          }
        }
      },
      dispose: () => this.#detach(instance, attachment),
    }
  }

  /** Takes the extension's attachment out of one Session while a revise candidate of it runs there. */
  async yieldInSession(sessionId: string, extensionId: Revision['extensionId']): Promise<void> {
    for (const known of [...this.#yielded.keys()]) {
      if (this.#sessions.get(known) === undefined) this.#yielded.delete(known)
    }
    const yielded = this.#yielded.get(sessionId) ?? new Set()
    yielded.add(extensionId)
    this.#yielded.set(sessionId, yielded)
    const instance = this.#instances.get(extensionId)
    if (!instance) return
    for (const attachment of instance.attachments.values()) {
      await attachment.mounting.get(sessionId)
      const fiber = attachment.fibers.get(sessionId)
      if (fiber === undefined) continue
      attachment.fibers.delete(sessionId)
      await fiber.dispose()
    }
  }

  /** Connects a Session's dynamic candidates; the returned function disconnects them when the Session ends. */
  connectCandidates(sessionId: string, release: ReleaseFinishedCandidates): () => void {
    this.#finishedCandidates.set(sessionId, release)
    return () => {
      if (this.#finishedCandidates.get(sessionId) === release) this.#finishedCandidates.delete(sessionId)
    }
  }

  /** Puts the attachment back into the Session once the revise candidate is gone. */
  async resumeInSession(sessionId: string, extensionId: Revision['extensionId']): Promise<void> {
    const yielded = this.#yielded.get(sessionId)
    if (!yielded?.delete(extensionId)) return
    if (yielded.size === 0) this.#yielded.delete(sessionId)
    const record = this.#sessions.get(sessionId)
    const handle = [...this.#sessions.handles()].find(([id]) => id === sessionId)?.[1]
    const instance = this.#instances.get(extensionId)
    if (record === undefined || handle === undefined || !instance?.active) return
    const attachment = instance.attachments.get(record.revision.agentId)
    if (attachment?.active === true) await this.#mountInSession(instance, attachment, sessionId, handle.agent.ctx)
  }

  /** Mounts every attachment of the agent into a Session that just started. */
  async mountIntoSession(agentId: AgentId, sessionId: string, agentContext: Context): Promise<void> {
    for (const instance of this.#instances.values()) {
      const attachment = instance.attachments.get(agentId)
      if (instance.active && attachment?.active === true) {
        try {
          await this.#mountInSession(instance, attachment, sessionId, agentContext)
        } catch (cause) {
          throw new ExtensionSessionMountError(instance.revision.extensionId, cause)
        }
      }
    }
  }

  async #mountInSession(
    instance: Instance,
    attachment: Attachment,
    sessionId: string,
    agentContext: Context,
  ): Promise<void> {
    if (!attachment.active || attachment.fibers.has(sessionId)) return
    const releaseFinished = this.#finishedCandidates.get(sessionId)
    if (releaseFinished !== undefined && !attachment.mounting.has(sessionId)) {
      // Releasing a finished revise candidate resumes this extension in the Session, which may mount it already.
      await releaseFinished(instance.revision.extensionId)
      if (!attachment.active || attachment.fibers.has(sessionId)) return
    }
    if (this.#yielded.get(sessionId)?.has(instance.revision.extensionId) === true) return
    const inFlight = attachment.mounting.get(sessionId)
    if (inFlight) return inFlight
    const mounting = (async () => {
      const plugin = instance.plugin
      const wantsNxt = plugin?.inject?.includes(NXT_HOST_SERVICE_NAME) === true
      const nxtFactory = this.#nxt
      if (wantsNxt && nxtFactory === undefined) throw new Error('This Host does not provide the nxt Service.')
      const extensionContext = isolatePrivateExtensionServices(agentContext)
      const apply = plugin?.apply.bind(plugin)
      const extensionPlugin = {
        // The host implements nxt.prompt on this fiber. The extension still only sees the SDK facade.
        ...(plugin?.inject === undefined
          ? {}
          : { inject: plugin.inject.map((service) => (service === NXT_HOST_SERVICE_NAME ? 'systemPrompt' : service)) }),
        apply: async (context: Context) => {
          const scope = {
            extensionId: instance.revision.extensionId,
            revisionId: instance.revision.id,
            agentId: attachment.agentId,
            sessionId,
            channelId: this.#sessions.get(sessionId)?.channelId,
          }
          const source = {
            kind: 'extension' as const,
            id: instance.revision.extensionId,
            name: this.#logName?.(instance.revision) ?? '扩展',
            version: instance.revision.id,
          }
          if (this.#logs)
            bindLogOwner(context, this.#logs, source, {
              ...scope,
              ...(scope.channelId === undefined ? { channelId: undefined } : {}),
            })
          const nxt =
            wantsNxt && nxtFactory !== undefined
              ? nxtFactory({
                  sdk: instance.sdk,
                  agentId: attachment.agentId,
                  revision: instance.revision,
                  config: attachment.config,
                  hostConfig: instance.config,
                  sessionId,
                  context,
                })
              : undefined
          const images = this.#toolImages?.({ revision: instance.revision, sessionId })
          const progress = this.#toolProgress
          const view = persistentExtensionContext(context, nxt, instance.configView(attachment.config), {
            sdk: instance.sdk,
            images,
            progress: progress === undefined ? undefined : (callId, update) => progress(sessionId, callId, update),
          })
          const run = () => apply?.({ ...view, logger: extensionLogger(this.#logs, source, scope, instance.sdk) })
          if (this.#logs)
            await withLogOwner(
              {
                sink: this.#logs,
                source,
                scope: {
                  extensionId: instance.revision.extensionId,
                  revisionId: instance.revision.id,
                  agentId: attachment.agentId,
                  sessionId,
                },
              },
              run,
            )
          else await run()
          await this.#mcp?.({
            agentId: attachment.agentId,
            revision: instance.revision,
            config: attachment.config,
            hostConfig: instance.config,
            sessionId,
            context,
          })
        },
      }
      const fiber = extensionContext.plugin(extensionPlugin)
      try {
        await fiber
      } catch (error) {
        await fiber.dispose()
        throw error
      }
      if (!attachment.active) {
        await fiber.dispose()
        return
      }
      attachment.fibers.set(sessionId, fiber)
      fiber.ctx.effect(
        () => () => {
          attachment.fibers.delete(sessionId)
        },
        'nekro-nxt: Extension session mount',
      )
    })().finally(() => attachment.mounting.delete(sessionId))
    attachment.mounting.set(sessionId, mounting)
    return mounting
  }

  async #detach(instance: Instance, attachment: Attachment): Promise<void> {
    if (!attachment.active) return
    attachment.active = false
    attachment.commandsReady = false
    if (instance.attachments.get(attachment.agentId) === attachment) instance.attachments.delete(attachment.agentId)
    await attachment.commands.dispose()
    await Promise.allSettled([...attachment.mounting.values()])
    const fibers = [...attachment.fibers.values()]
    attachment.fibers.clear()
    const results = await Promise.allSettled(fibers.map((fiber) => fiber.dispose()))
    const failures = results.filter((result) => result.status === 'rejected').map((result): unknown => result.reason)
    if (failures.length) throw new AggregateError(failures, 'Extension Session disposal failed.')
  }

  dispose(): Promise<void> {
    this.#disposal ??= this.#dispose()
    return this.#disposal
  }

  async #dispose(): Promise<void> {
    await Promise.allSettled([...this.#pending])
    const results = await Promise.allSettled(
      [...this.#instances.values()].flatMap((instance) => {
        instance.active = false
        return [...instance.attachments.values()].map((attachment) => this.#detach(instance, attachment))
      }),
    )
    this.#instances.clear()
    const failures = results.filter((result) => result.status === 'rejected').map((result): unknown => result.reason)
    if (failures.length) throw new AggregateError(failures, 'Extension disposal failed.')
  }
}

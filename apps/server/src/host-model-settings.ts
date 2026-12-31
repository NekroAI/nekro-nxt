import {
  getLlmProviderRemovalImpact,
  LlmProviderRemovalConflict,
  type LlmProviderRemovalCoordinator,
  type RemovalImpact,
} from './llm-provider-removal.js'
import {
  llmTestFailureMessage,
  type LlmProviderConnection,
  type LlmProviderTestResult,
  type LlmProviderTestResults,
} from './llm-provider-test-results.js'
import { HOST_DSH_PACKAGE_VERSIONS, DSH_BUILTIN_EXTENSION_ROSTER, DSH_SETTINGS_OWNER } from './dsh-roster.js'
import { Context, type Plugin } from '@deepseek-ai/cordis'
import CredentialProvider, {
  credentialRef,
  type CredentialInfo,
  type CredentialKey,
  type CredentialRecord,
  type CredentialRecordEntry,
  type CredentialRecordInfo,
  type CredentialRef,
  type ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'
import { createUserMessage, LlmRuntime, type LlmAdapter } from '@deepseek-ai/dsh-llm'
import * as DeepSeekApiKey from '@deepseek-ai/dsh-llm-deepseek-api-key'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { type SettingsPathOp } from '@deepseek-ai/dsh-settings'
import {
  type DshCredentialView,
  type DshPluginCatalogEntry,
  type DshSettingsNamespaceView,
  type DshSettingsPathOperation,
} from '@nekro-nxt/contracts'
import { z } from 'zod'
import { describeSubscriptionFailure } from './subscription-failures.js'
export class LlmProviderRemovalResultUnknown extends Error {
  constructor(cause: unknown) {
    super('供应商已移除，但页面没能刷新，请重新打开查看。', { cause })
  }
}

export interface AvailableLlmModel {
  readonly provider: string
  readonly providerName: string
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly inputModalities?: readonly string[]
  /** Tokens the model reads at most, from the resolved route; absent when the adapter does not say. */
  readonly contextWindow?: number
  /** Selectable thinking levels, least to most; absent when the model offers no choice. */
  readonly reasoning?: {
    readonly efforts: readonly { readonly id: string; readonly name: string }[]
    readonly defaultEffort?: string
  }
}

const JsonObjectSchema = z.record(z.string(), z.unknown())

const SerializedSchemaNodeSchema = z
  .object({
    type: z.unknown().optional(),
    meta: z.object({ role: z.unknown().optional(), default: z.unknown().optional() }).passthrough().optional(),
    inner: z.unknown().optional(),
    dict: JsonObjectSchema.optional(),
    list: z.array(z.unknown()).optional(),
  })
  .passthrough()

const SerializedSchemaEnvelopeSchema = z
  .object({
    uid: z.number(),
    refs: JsonObjectSchema,
  })
  .passthrough()

export function isDshSettingsSchemaWireSafe(serialized: unknown): boolean {
  const envelopeResult = SerializedSchemaEnvelopeSchema.safeParse(serialized)
  if (!envelopeResult.success) return false
  const envelope = envelopeResult.data
  const nodeCache = new WeakMap<object, z.infer<typeof SerializedSchemaNodeSchema>>()
  const resolveNode = (reference: unknown): z.infer<typeof SerializedSchemaNodeSchema> | undefined => {
    const candidate = typeof reference === 'number' ? envelope.refs[String(reference)] : reference
    if (typeof candidate !== 'object' || candidate === null) return undefined
    const cached = nodeCache.get(candidate)
    if (cached) return cached
    const result = SerializedSchemaNodeSchema.safeParse(candidate)
    if (!result.success) return undefined
    nodeCache.set(candidate, result.data)
    return result.data
  }
  const visited = new WeakMap<object, number>()
  let safe = true
  const visit = (reference: unknown, redactorCanReach: boolean): void => {
    const node = resolveNode(reference)
    if (!node || !safe) return
    const bit = redactorCanReach ? 1 : 2
    const previous = visited.get(node) ?? 0
    if ((previous & bit) !== 0) return
    visited.set(node, previous | bit)
    if (node.meta?.role === 'secret') {
      if (!redactorCanReach || Object.prototype.hasOwnProperty.call(node.meta, 'default')) safe = false
    }
    const type = typeof node.type === 'string' ? node.type : ''
    if (node.dict) {
      const supported = redactorCanReach && type === 'object'
      for (const child of Object.values(node.dict)) visit(child, supported)
    }
    if (node.inner !== undefined) {
      const supported = redactorCanReach && (type === 'dict' || type === 'array' || type === 'transform')
      visit(node.inner, supported)
    }
    for (const child of node.list ?? []) visit(child, redactorCanReach && (type === 'union' || type === 'intersect'))
  }
  visit(envelope.uid, true)
  return safe
}

export interface ConfigurableLlmProviderView {
  readonly provider: string
  readonly displayName: string
  readonly settingsNs: string
  readonly settingsPath: readonly string[]
  readonly settingsRevision: number
  readonly declared: boolean
  readonly active: boolean
  readonly configured: boolean
  readonly baseURL?: string
  readonly api?: string
  readonly credential?: { readonly configured: boolean; readonly source?: string; readonly writable: boolean }
  readonly models: readonly LlmModelView[]
  readonly modelsCustomized: boolean
  readonly discoverable: boolean
  /** Absent when this host does not record connection tests. */
  readonly lastTest?: LlmProviderTestResult | null
  /** Present when the provider can sign in with a subscription account instead of an API key. */
  readonly subscription?: { readonly label: string; readonly active: boolean; readonly accountLabel: string | null }
}

export type LlmModelModality = 'text' | 'image'

export interface LlmModelView {
  readonly id: string
  readonly name: string
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly inputModalities?: readonly LlmModelModality[]
  /** Thinking levels this host's model list declares for the model. */
  readonly reasoningEfforts?: readonly string[]
  /** Wire values of the declared levels that differ from the default (the level's own id; nothing for `off`). */
  readonly reasoningEffortValues?: Readonly<Record<string, string | null>>
}

export interface LlmProviderSettingsView {
  readonly writable: boolean
  readonly protocols: readonly string[]
  readonly providers: readonly ConfigurableLlmProviderView[]
}

export interface WebSearchCapabilityStatus {
  readonly unavailableReason?: string
  readonly provider: 'deepseek-official'
  readonly available: boolean
  readonly credentialConfigured: boolean
  readonly credentialReference: string
  readonly maxUsesPerCall: number
  readonly maxResultsPerCall: number
  readonly timeoutMs: number
}

export interface SaveLlmProviderInput {
  readonly provider: string
  readonly expectedRevision: number
  readonly apiKey?: string
  readonly displayName?: string
  readonly baseURL?: string | null
  readonly api?: string
  readonly models?: readonly {
    readonly id: string
    readonly name?: string
    readonly contextWindow?: number
    readonly maxTokens?: number
    readonly inputModalities?: readonly LlmModelModality[]
    /**
     * Thinking levels to declare, least to most. Without levels a `llm-pi-ai` model drops its declared levels and
     * serves what the installed catalog says about it.
     */
    readonly reasoningEfforts?: readonly string[]
    /**
     * Wire value per declared level; `null` sends nothing and only suits `off`. A level left out keeps the value the
     * model already has, or else its default (the level's own id; nothing for `off`).
     */
    readonly reasoningEffortValues?: Readonly<Record<string, string | null>>
  }[]
}

export type SaveLlmProviderModel = NonNullable<SaveLlmProviderInput['models']>[number]

export interface TestLlmProviderInput {
  readonly provider: string
  readonly model: string
  readonly settingsNs?: string
  readonly apiKey?: string
  readonly baseURL?: string | null
  readonly api?: string
  readonly models?: SaveLlmProviderInput['models']
}

const DRAFT_LLM_CREDENTIAL_REF = 'NEKRO_NXT_DRAFT_API_KEY'

// The built-in adapter appends /v1/messages. Only translate known paths on the official HTTPS origin.
const deepSeekMessagesBase = (value: string): string => {
  const url = new URL(value)
  if (url.origin !== 'https://api.deepseek.com' || url.username || url.password || url.search || url.hash) return value
  const path = url.pathname.replace(/\/+$/u, '')
  return ['', '/v1', '/chat/completions', '/v1/chat/completions', '/v1/messages', '/anthropic/v1/messages'].includes(
    path,
  )
    ? 'https://api.deepseek.com/anthropic'
    : value
}

class DraftLlmCredentialProvider extends CredentialProvider {
  readonly apiKey: string | undefined

  constructor(context: Context, config: { readonly apiKey?: string }) {
    super(context)
    this.apiKey = config.apiKey
  }

  async resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    await Promise.resolve()
    return ref === DRAFT_LLM_CREDENTIAL_REF && this.apiKey
      ? { value: this.apiKey, source: 'nekro-nxt-draft' }
      : undefined
  }

  async describe(ref: CredentialRef): Promise<CredentialInfo> {
    await Promise.resolve()
    return {
      configured: ref === DRAFT_LLM_CREDENTIAL_REF && Boolean(this.apiKey),
      source: 'nekro-nxt-draft',
      writable: false,
    }
  }

  set(): Promise<void> {
    return Promise.reject(new Error('Test credentials are read-only.'))
  }

  unset(): Promise<void> {
    return Promise.reject(new Error('Test credentials are read-only.'))
  }

  async readRecord(): Promise<CredentialRecord | undefined> {
    await Promise.resolve()
    return undefined
  }

  async describeRecord(): Promise<CredentialRecordInfo> {
    await Promise.resolve()
    return { configured: false, writable: false }
  }

  async listRecords(): Promise<readonly CredentialRecordEntry[]> {
    await Promise.resolve()
    return []
  }

  modifyRecord(
    key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    void key
    void mutate
    return Promise.reject(new Error('Test credentials do not store grants.'))
  }

  async deleteRecord(): Promise<void> {
    await Promise.resolve()
  }
}

/** A `llm-pi-ai` model's reasoningEfforts dict: level id → wire value, `null` sending nothing. */
const ReasoningEffortsDictSchema = z.record(z.string(), z.string().nullable())

const ConfiguredLlmModelSchema = z
  .object({
    id: z.string(),
    name: z.string().optional(),
    contextWindow: z.number().optional(),
    maxTokens: z.number().optional(),
    input: z.array(z.string()).optional(),
    inputModalities: z.array(z.string()).optional(),
    reasoningEfforts: z.union([z.literal(false), ReasoningEffortsDictSchema]).optional(),
  })
  .passthrough()

/**
 * Each DSH model adapter names the per-model modality list differently. Only adapters listed here expose an editable
 * model catalog through product settings.
 */
const MODEL_MODALITY_FIELD: Readonly<Record<string, 'input' | 'inputModalities'>> = {
  'llm-pi-ai': 'input',
  'llm-deepseek': 'inputModalities',
}

const normalizeModalities = (value: readonly string[] | undefined): readonly LlmModelModality[] | undefined => {
  if (value === undefined) return undefined
  const known = value.filter((modality): modality is LlmModelModality => modality === 'text' || modality === 'image')
  return known.length === 0 ? undefined : [...new Set(known)]
}

/** What DSH sends for a level nobody named a wire value for: the level's own id, and nothing for `off`. */
const defaultReasoningWire = (level: string): string | null => (level === 'off' ? null : level)

/** The `llm-pi-ai` reasoningEfforts dict for the declared levels, over the values the model already has. */
const reasoningEffortsEntry = (
  id: string,
  levels: readonly string[],
  values: Readonly<Record<string, string | null>> | undefined,
  stored: unknown,
): Record<string, string | null> => {
  const unique = [...new Set(levels)]
  if (!unique.some((level) => level !== 'off')) throw new Error(`模型 ${id} 至少要有一个关闭以外的思考档位。`)
  const parsed = ReasoningEffortsDictSchema.safeParse(stored)
  const previous: Readonly<Record<string, string | null>> = parsed.success ? parsed.data : {}
  return Object.fromEntries(
    unique.map((level) => {
      const given = values !== undefined && Object.hasOwn(values, level) ? values[level] : undefined
      const kept = Object.hasOwn(previous, level) ? previous[level] : undefined
      const wire = given !== undefined ? given : kept !== undefined ? kept : defaultReasoningWire(level)
      if (wire === null && level !== 'off') throw new Error(`模型 ${id} 的思考档位 ${level} 需要填写上游参数值。`)
      return [level, typeof wire === 'string' ? wire.trim() || defaultReasoningWire(level) : wire]
    }),
  )
}

const modelView = (model: {
  readonly id: string
  readonly name?: string | undefined
  readonly contextWindow?: number | undefined
  readonly maxTokens?: number | undefined
  readonly inputModalities?: readonly string[] | undefined
  readonly reasoningEfforts?: false | Readonly<Record<string, string | null>> | undefined
}): LlmModelView => {
  const inputModalities = normalizeModalities(model.inputModalities)
  const declared = model.reasoningEfforts ? Object.entries(model.reasoningEfforts) : []
  const reasoningEfforts = declared.map(([level]) => level)
  const custom = declared.filter(([level, wire]) => wire !== defaultReasoningWire(level))
  return {
    id: model.id,
    name: model.name || model.id,
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
    ...(inputModalities === undefined ? {} : { inputModalities }),
    ...(reasoningEfforts.length === 0 ? {} : { reasoningEfforts }),
    ...(custom.length === 0 ? {} : { reasoningEffortValues: Object.fromEntries(custom) }),
  }
}

const LlmProviderProfileSchema = z
  .object({
    apiKeyEnv: z.unknown().optional(),
    displayName: z.unknown().optional(),
    baseURL: z.unknown().optional(),
    api: z.unknown().optional(),
    models: z.unknown().optional(),
    modelOverrides: z.unknown().optional(),
  })
  .passthrough()

const WebSearchSettingsSchema = z.object({ apiKeyEnv: z.unknown().optional() }).passthrough()

const readObjectPath = (value: unknown, pathSegments: readonly string[]): Record<string, unknown> | undefined => {
  let current: unknown = value
  for (const segment of pathSegments) {
    const result = JsonObjectSchema.safeParse(current)
    if (!result.success) return undefined
    current = result.data[segment]
  }
  const result = JsonObjectSchema.safeParse(current)
  return result.success ? result.data : undefined
}

const stringField = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

const credentialReferenceForProvider = (provider: string): string =>
  `${provider.toUpperCase().replaceAll('-', '_')}_API_KEY`
export class HostModelSettings {
  readonly #context: Context
  readonly #hasLlmSettings: boolean
  readonly #testResults: LlmProviderTestResults | undefined
  constructor(
    context: Context,
    hasSettings: boolean,
    readonly providerRemoval?: LlmProviderRemovalCoordinator,
    testResults?: LlmProviderTestResults,
  ) {
    this.#context = context
    this.#hasLlmSettings = hasSettings
    this.#testResults = testResults
  }
  registerLlmAdapter(providers: string[], adapter: LlmAdapter): () => void {
    return this.#context.llm.registerAdapter(providers, adapter)
  }

  async listAvailableLlmModels(): Promise<readonly AvailableLlmModel[]> {
    const groups = await Promise.all(
      this.#context.llm.listProviders().map(async (provider) =>
        Promise.all(
          (await this.#context.llm.listModels(provider.id)).map(async (model) => {
            // Thinking levels and the window live on the resolved route; resolving reads the loaded catalog only.
            const info = await this.#context.llm.resolveModelInfo(provider.id, model.id).catch(() => undefined)
            const reasoning = info?.reasoning
            const contextWindow = info?.context?.contextWindow
            return {
              provider: provider.id,
              providerName: provider.name,
              id: model.id,
              name: model.name,
              ...(model.description === undefined ? {} : { description: model.description }),
              ...(model.inputModalities === undefined ? {} : { inputModalities: [...model.inputModalities] }),
              ...(contextWindow === undefined ? {} : { contextWindow }),
              ...(reasoning === undefined || reasoning.efforts.length === 0
                ? {}
                : {
                    reasoning: {
                      efforts: reasoning.efforts.map((effort) => ({ id: String(effort.id), name: effort.name })),
                      ...(reasoning.defaultEffort === undefined
                        ? {}
                        : { defaultEffort: String(reasoning.defaultEffort) }),
                    },
                  }),
            }
          }),
        ),
      ),
    )
    return groups.flat()
  }

  async getLlmProviderSettings(): Promise<LlmProviderSettingsView> {
    if (!this.#hasLlmSettings) throw new Error('DSH model settings are not enabled.')
    const descriptors = new Map(
      this.#context.settings.describe({ redactSecrets: true }).map((descriptor) => [String(descriptor.ns), descriptor]),
    )
    const active = new Map(this.#context.llm.listProviders().map((provider) => [provider.id, provider]))
    const providers = await Promise.all(
      this.#context.llm.listConfigurableProviders().map(async (entry): Promise<ConfigurableLlmProviderView> => {
        const descriptor = descriptors.get(entry.settingsNs)
        if (!descriptor) throw new Error(`DSH settings namespace not registered: ${entry.settingsNs}`)
        const rawProfile = readObjectPath(descriptor.value, entry.settingsPath)
        const profile = rawProfile === undefined ? undefined : LlmProviderProfileSchema.parse(rawProfile)
        const configured = rawProfile !== undefined
        const apiKeyEnv = typeof profile?.apiKeyEnv === 'string' ? profile.apiKeyEnv : undefined
        const credential =
          apiKeyEnv === undefined ? undefined : await this.#context.credentials.describe(credentialRef(apiKeyEnv))
        const configuredModels = Array.isArray(profile?.models)
          ? profile.models.flatMap((candidate) => {
              const result = ConfiguredLlmModelSchema.safeParse(candidate)
              if (!result.success) return []
              const model = result.data
              return [modelView({ ...model, inputModalities: model.input ?? model.inputModalities })]
            })
          : []
        const liveModels = active.has(entry.provider) ? await this.#liveModels(entry.provider) : []
        // `value` merges adapter defaults; only the user layer says whether this host edited the model list.
        const userProfile = readObjectPath(descriptor.user, entry.settingsPath)
        const modelsCustomized = userProfile?.['models'] !== undefined || userProfile?.['modelOverrides'] !== undefined
        return {
          provider: entry.provider,
          displayName: entry.displayName,
          settingsNs: entry.settingsNs,
          settingsPath: [...entry.settingsPath],
          settingsRevision: descriptor.revision,
          declared: entry.declared === true,
          active: active.has(entry.provider),
          configured,
          ...(typeof profile?.baseURL === 'string' ? { baseURL: profile.baseURL } : {}),
          ...(typeof profile?.api === 'string' ? { api: profile.api } : {}),
          ...(credential === undefined
            ? {}
            : {
                credential: {
                  configured: credential.configured,
                  writable: credential.writable,
                  ...(credential.source === undefined ? {} : { source: credential.source }),
                },
              }),
          models: configuredModels.length > 0 ? configuredModels : liveModels,
          modelsCustomized,
          discoverable: await this.#hasModelDiscovery(entry.settingsNs),
          ...(this.#testResults === undefined
            ? {}
            : { lastTest: this.#testResults.latest(await this.#connectionOf(entry.provider, profile)) }),
        }
      }),
    )
    return { writable: this.#context.settings.writable, protocols: [...LlmPiAi.supportedProtocols()], providers }
  }

  /** Effective models served by an active route, including the capacity and modalities the adapter resolves. */
  async #liveModels(provider: string): Promise<readonly LlmModelView[]> {
    const models = await this.#context.llm.listModels(provider)
    return Promise.all(
      models.map(async (model) => {
        const resolved = await this.#context.llm.resolveModelInfo(provider, model.id).catch(() => undefined)
        return modelView({
          id: model.id,
          name: model.name,
          contextWindow: resolved?.context?.contextWindow,
          maxTokens: resolved?.defaultMaxTokens,
          inputModalities: resolved?.inputModalities ?? model.inputModalities,
        })
      }),
    )
  }

  /**
   * DSH has no public "is discovery registered" query. An empty request is rejected with NO_DISCOVERY before anything
   * else when no discovery is registered, and with INVALID_DISCOVERY before any network call when one is.
   */
  async #hasModelDiscovery(settingsNs: string): Promise<boolean> {
    try {
      await this.#context.llm.discoverModels(settingsNs, {})
      return true
    } catch (error) {
      return !(error instanceof Error && 'code' in error && Reflect.get(error, 'code') === 'NO_DISCOVERY')
    }
  }

  async getWebSearchCapabilityStatus(): Promise<WebSearchCapabilityStatus> {
    const fallback: WebSearchCapabilityStatus = {
      provider: 'deepseek-official',
      available: false,
      credentialConfigured: false,
      credentialReference: 'DEEPSEEK_API_KEY',
      maxUsesPerCall: 2,
      maxResultsPerCall: 5,
      timeoutMs: 60_000,
    }
    if (!this.#hasLlmSettings) return fallback
    const descriptor = this.#context.settings
      .describe({ redactSecrets: true })
      .find((candidate) => candidate.ns === 'web-search-deepseek')
    const valuesResult = WebSearchSettingsSchema.safeParse(descriptor?.value)
    const values = valuesResult.success ? valuesResult.data : undefined
    const credentialReference = typeof values?.apiKeyEnv === 'string' ? values.apiKeyEnv : fallback.credentialReference
    const credential = await this.#context.credentials.describe(credentialRef(credentialReference))
    const inlineSecretConfigured =
      descriptor?.secrets?.some((secret) => secret.set && secret.path.length === 1 && secret.path[0] === 'apiKey') ===
      true
    const credentialConfigured = credential.configured || inlineSecretConfigured
    return { ...fallback, available: credentialConfigured, credentialConfigured, credentialReference }
  }

  listDshPlugins(): readonly DshPluginCatalogEntry[] {
    const liveNamespaces = new Set(
      this.#hasLlmSettings
        ? this.#context.settings
            .describe({ redactSecrets: true })
            .filter((descriptor) => isDshSettingsSchemaWireSafe(descriptor.schema))
            .map((descriptor) => String(descriptor.ns))
        : [],
    )
    return DSH_BUILTIN_EXTENSION_ROSTER.map((entry) => {
      const expectedNamespaces = entry.settingsNamespaces ?? []
      return {
        packageName: entry.packageName,
        packageVersion: HOST_DSH_PACKAGE_VERSIONS[entry.packageName],
        origin: 'builtin',
        settingsNamespaces: expectedNamespaces.filter((ns) => liveNamespaces.has(ns)),
      }
    })
  }

  listDshSettings(): readonly DshSettingsNamespaceView[] {
    if (!this.#hasLlmSettings) return []
    return this.#context.settings
      .describe({ redactSecrets: true })
      .filter((descriptor) => isDshSettingsSchemaWireSafe(descriptor.schema))
      .map((descriptor) => this.#projectDshSettingsDescriptor(descriptor))
  }

  async mutateDshSettings(
    ns: string,
    expectedRevision: number,
    ops: readonly DshSettingsPathOperation[],
  ): Promise<DshSettingsNamespaceView> {
    if (!this.#hasLlmSettings) throw new Error('DSH settings are not enabled.')
    const branded = ns
    const before = this.#context.settings
      .describe({ redactSecrets: true })
      .find((candidate) => candidate.ns === branded)
    if (!before) throw new Error(`DSH settings namespace not found: ${ns}`)
    if (!isDshSettingsSchemaWireSafe(before.schema)) {
      throw new Error(`DSH settings namespace has an unredactable schema: ${ns}`)
    }
    await this.#context.settings.mutate(branded, ops, expectedRevision)
    const descriptor = this.#context.settings
      .describe({ redactSecrets: true })
      .find((candidate) => candidate.ns === branded)
    if (!descriptor) throw new Error(`DSH settings namespace unloaded after save: ${ns}`)
    return this.#projectDshSettingsDescriptor(descriptor)
  }

  async describeDshCredentials(refs: readonly string[]): Promise<Readonly<Record<string, DshCredentialView>>> {
    if (!this.#hasLlmSettings) return {}
    return Object.fromEntries(
      await Promise.all(
        refs.map(async (ref) => {
          const info = await this.#context.credentials.describe(credentialRef(ref))
          return [ref, info] as const
        }),
      ),
    )
  }

  async setDshCredential(ref: string, value: string): Promise<DshCredentialView> {
    if (!this.#hasLlmSettings) throw new Error('DSH credentials are not enabled.')
    const branded = credentialRef(ref)
    await this.#context.credentials.set(branded, value)
    return await this.#context.credentials.describe(branded)
  }

  async unsetDshCredential(ref: string): Promise<DshCredentialView> {
    if (!this.#hasLlmSettings) throw new Error('DSH credentials are not enabled.')
    const branded = credentialRef(ref)
    await this.#context.credentials.unset(branded)
    return await this.#context.credentials.describe(branded)
  }

  onDshSettingsChanged(listener: (ns: string, revision: number) => void): () => void {
    return this.#context.on('settings/document-updated', (ns, revision) => {
      listener(String(ns), revision)
    })
  }

  onDshCredentialChanged(listener: (ref: string) => void): () => void {
    return this.#context.on('credentials/reference-updated', (ref) => {
      listener(String(ref))
    })
  }

  #projectDshSettingsDescriptor(
    descriptor: ReturnType<Context['settings']['describe']>[number],
  ): DshSettingsNamespaceView {
    const ns = String(descriptor.ns)
    const owner = DSH_SETTINGS_OWNER.get(ns)
    return {
      ns,
      schema: descriptor.schema,
      resolved: descriptor.value,
      ...(descriptor.base === undefined ? {} : { base: descriptor.base }),
      ...(descriptor.user === undefined ? {} : { user: descriptor.user }),
      applies: descriptor.applies,
      secrets: (descriptor.secrets ?? []).map((secret) => ({ path: [...secret.path], set: secret.set })),
      revision: descriptor.revision,
      writable: this.#context.settings.writable,
      ...(owner === undefined
        ? {}
        : { owner: { packageName: owner, packageVersion: HOST_DSH_PACKAGE_VERSIONS[owner] } }),
    }
  }

  #providerRemovalBlockedReason(provider: string): string {
    const entry = this.#context.llm.listConfigurableProviders().find((candidate) => candidate.provider === provider)
    if (
      !entry ||
      entry.settingsNs !== 'llm-pi-ai' ||
      entry.settingsPath.length !== 2 ||
      entry.settingsPath[0] !== 'providers' ||
      entry.settingsPath[1] !== provider
    ) {
      return '内置供应商不能移除。'
    }
    const descriptor = this.#context.settings
      .describe({ redactSecrets: true })
      .find((candidate) => candidate.ns === entry.settingsNs)
    if (readObjectPath(descriptor?.base, entry.settingsPath) !== undefined) {
      return '这个供应商由启动参数启用，请先修改启动参数再移除。'
    }
    return ''
  }

  #providerConfigured(provider: string): boolean {
    const descriptor = this.#context.settings
      .describe({ redactSecrets: true })
      .find((candidate) => candidate.ns === 'llm-pi-ai')
    return readObjectPath(descriptor?.value, ['providers', provider]) !== undefined
  }

  async getLlmProviderRemovalImpact(provider: string): Promise<RemovalImpact> {
    if (!this.providerRemoval) throw new Error('Provider removal check is not configured.')
    const settings = await this.getLlmProviderSettings()
    return getLlmProviderRemovalImpact(
      this.providerRemoval.repository,
      settings,
      provider,
      this.#providerRemovalBlockedReason(provider),
    )
  }

  async removeLlmProvider(provider: string, expectedRevision: number): Promise<LlmProviderSettingsView> {
    if (!this.providerRemoval) throw new Error('Provider removal check is not configured.')
    const blockedReason = this.#providerRemovalBlockedReason(provider)
    if (blockedReason) throw new LlmProviderRemovalConflict(blockedReason)
    return this.providerRemoval.run(
      provider,
      () => this.#providerConfigured(provider),
      async () => {
        const impact = await this.getLlmProviderRemovalImpact(provider)
        if (impact.expectedRevision !== expectedRevision || impact.blockedReason) {
          throw new LlmProviderRemovalConflict(impact.blockedReason || '供应商配置已变化，请重新检查影响后确认。')
        }
        try {
          await this.#context.settings.mutate(
            'llm-pi-ai',
            [{ op: 'unset', path: ['providers', provider] }],
            expectedRevision,
          )
        } catch (error) {
          // Another provider's change between the check and this write moves the shared namespace on; the person
          // sees the same conflict as a changed provider instead of DSH's own wording.
          if (error instanceof Error && 'code' in error && error.code === 'SETTINGS_CONFLICT') {
            throw new LlmProviderRemovalConflict('供应商配置已变化，请重新检查影响后确认。')
          }
          throw error
        }
        try {
          this.#testResults?.forget(provider)
        } catch {
          // A stale result is retired anyway once a later configuration differs.
        }
        // Credentials may be shared. A failed response read does not undo this commit.
        try {
          return await this.getLlmProviderSettings()
        } catch (cause) {
          throw new LlmProviderRemovalResultUnknown(cause)
        }
      },
    )
  }

  async saveLlmProvider(input: SaveLlmProviderInput): Promise<LlmProviderSettingsView> {
    if (!this.#hasLlmSettings) throw new Error('DSH model settings are not enabled.')
    if (!/^[a-z][a-z0-9-]*$/u.test(input.provider)) throw new Error('供应商 ID 要以小写字母开头。')
    const directory = this.#context.llm.listConfigurableProviders()
    const entry = directory.find((candidate) => candidate.provider === input.provider)
    const settingsNs = entry?.settingsNs ?? 'llm-pi-ai'
    const settingsPath = entry?.settingsPath ?? ['providers', input.provider]
    const descriptor = this.#context.settings
      .describe({ redactSecrets: true })
      .find((candidate) => candidate.ns === settingsNs)
    if (!descriptor) throw new Error(`DSH settings namespace not registered: ${settingsNs}`)
    const rawCurrent = readObjectPath(descriptor.value, settingsPath)
    const current = rawCurrent === undefined ? undefined : LlmProviderProfileSchema.parse(rawCurrent)
    const credentialRefName =
      typeof current?.apiKeyEnv === 'string' ? current.apiKeyEnv : credentialReferenceForProvider(input.provider)
    const fields: Record<string, unknown> = {}
    if (input.displayName !== undefined) fields['displayName'] = input.displayName
    if (typeof input.baseURL === 'string') {
      fields['baseURL'] = settingsNs === 'llm-deepseek' ? deepSeekMessagesBase(input.baseURL) : input.baseURL
    }
    if (input.api !== undefined) fields['api'] = input.api
    if (input.models !== undefined) {
      fields['models'] = this.#modelEntries(
        settingsNs,
        input.models,
        current,
        readObjectPath(descriptor.base, settingsPath),
      )
    }
    if (input.apiKey !== undefined || typeof current?.apiKeyEnv === 'string') fields['apiKeyEnv'] = credentialRefName
    if (entry === undefined) {
      if (!input.displayName || !input.baseURL || !input.api || !input.models?.length) {
        throw new Error('自定义供应商需要名称、API 地址、协议和至少一个模型。')
      }
    }
    const ops: SettingsPathOp[] =
      current === undefined
        ? [{ op: 'set', path: settingsPath, value: fields }]
        : Object.entries(fields).map(([key, value]) => ({ op: 'set' as const, path: [...settingsPath, key], value }))
    if (input.baseURL === null) {
      if (entry?.declared) throw new Error('请填写自定义供应商的 API 地址。')
      if (readObjectPath(descriptor.user, settingsPath)?.['baseURL'] !== undefined) {
        ops.push({ op: 'unset', path: [...settingsPath, 'baseURL'] })
      }
    }
    if (ops.length === 0 && current === undefined) ops.push({ op: 'set', path: settingsPath, value: {} })
    // DSH refuses catalog overrides beside an explicit model list; the list now carries every customization.
    if (input.models !== undefined && current?.modelOverrides !== undefined) {
      ops.push({ op: 'unset', path: [...settingsPath, 'modelOverrides'] })
    }
    if (ops.length > 0) {
      try {
        await this.#context.settings.mutate(settingsNs, ops, input.expectedRevision)
      } catch (error) {
        if (
          error instanceof Error &&
          /needs an? (?:api|baseURL); the installed catalog does not describe/u.test(error.message)
        ) {
          throw new Error('新加的模型不在供应商自带的列表里，请在高级设置中填写 API 地址并选择协议。', { cause: error })
        }
        throw error
      }
    }
    if (input.apiKey !== undefined) {
      await this.#context.credentials.set(credentialRef(credentialRefName), input.apiKey)
    }
    return this.getLlmProviderSettings()
  }

  /**
   * Map product model rows onto the adapter's own model entries. Fields the product does not edit (for example a
   * DeepSeek model's prompt-update or image-budget hints) are kept from the current entry with the same id.
   */
  #modelEntries(
    settingsNs: string,
    models: NonNullable<SaveLlmProviderInput['models']>,
    current: z.infer<typeof LlmProviderProfileSchema> | undefined,
    base: Record<string, unknown> | undefined,
  ): Record<string, unknown>[] {
    const modalityField = MODEL_MODALITY_FIELD[settingsNs]
    if (modalityField === undefined) throw new Error('这个供应商的模型列表不能修改。')
    if (models.length === 0) throw new Error('模型列表至少需要一个模型。')
    const ids = models.map((model) => model.id.trim())
    if (ids.some((id) => id.length === 0)) throw new Error('模型 ID 不能为空。')
    if (new Set(ids).size !== ids.length) throw new Error('模型 ID 不能重复。')
    const existing = new Map<string, Record<string, unknown>>()
    for (const source of [base?.['models'], current?.models]) {
      if (!Array.isArray(source)) continue
      for (const entry of source) {
        const parsed = ConfiguredLlmModelSchema.safeParse(entry)
        if (parsed.success) existing.set(parsed.data.id, { ...parsed.data })
      }
    }
    return models.map((model) => {
      const id = model.id.trim()
      const entry: Record<string, unknown> = { ...existing.get(id), id }
      if (model.name !== undefined) entry['name'] = model.name
      if (model.contextWindow !== undefined) entry['contextWindow'] = model.contextWindow
      if (model.maxTokens !== undefined) entry['maxTokens'] = model.maxTokens
      const modalities = normalizeModalities(model.inputModalities)
      if (modalities !== undefined) entry[modalityField] = [...modalities]
      if (settingsNs === 'llm-pi-ai') {
        if (model.reasoningEfforts?.length) {
          entry['reasoningEfforts'] = reasoningEffortsEntry(
            id,
            model.reasoningEfforts,
            model.reasoningEffortValues,
            entry['reasoningEfforts'],
          )
        } else {
          // No declared levels: the installed catalog decides what the model offers.
          delete entry['reasoningEfforts']
        }
      }
      return entry
    })
  }

  /** Drop this host's model-list edits so a built-in provider serves its own catalog again. */
  async restoreLlmProviderModels(provider: string, expectedRevision: number): Promise<LlmProviderSettingsView> {
    if (!this.#hasLlmSettings) throw new Error('DSH model settings are not enabled.')
    const entry = this.#context.llm.listConfigurableProviders().find((candidate) => candidate.provider === provider)
    if (!entry) throw new Error(`未知模型供应商：${provider}`)
    if (entry.declared === true) throw new Error('自定义供应商没有可恢复的默认模型列表。')
    const descriptor = this.#context.settings
      .describe({ redactSecrets: true })
      .find((candidate) => candidate.ns === entry.settingsNs)
    if (!descriptor) throw new Error(`DSH settings namespace not registered: ${entry.settingsNs}`)
    const userProfile = readObjectPath(descriptor.user, entry.settingsPath)
    const ops: SettingsPathOp[] = (['models', 'modelOverrides'] as const)
      .filter((key) => userProfile?.[key] !== undefined)
      .map((key) => ({ op: 'unset', path: [...entry.settingsPath, key] }))
    if (ops.length > 0) await this.#context.settings.mutate(entry.settingsNs, ops, expectedRevision)
    return this.getLlmProviderSettings()
  }

  async discoverLlmProviderModels(input: {
    readonly provider?: string
    readonly settingsNs?: string
    readonly baseURL?: string
    readonly api?: string
    readonly apiKey?: string
  }): Promise<readonly SaveLlmProviderModel[]> {
    const settingsNs =
      input.settingsNs ??
      this.#context.llm.listConfigurableProviders().find((entry) => entry.provider === input.provider)?.settingsNs ??
      'llm-pi-ai'
    try {
      // Project the product contract explicitly; adapter-specific discovery fields must not reach the wire.
      return (await this.#context.llm.discoverModels(settingsNs, input)).map((model) => {
        const inputModalities = normalizeModalities(model.inputModalities)
        return {
          id: model.id,
          ...(model.name === undefined || model.name === '' ? {} : { name: model.name }),
          ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
          ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
          ...(inputModalities === undefined ? {} : { inputModalities }),
        }
      })
    } catch (error) {
      if (error instanceof Error && 'code' in error && Reflect.get(error, 'code') === 'NO_DISCOVERY') {
        throw new Error('此供应商不提供可用模型查询，请手动添加模型。', { cause: error })
      }
      throw error
    }
  }

  async testLlmProvider(input: TestLlmProviderInput): Promise<{ readonly provider: string; readonly model: string }> {
    const hasDraft =
      input.settingsNs !== undefined ||
      input.apiKey !== undefined ||
      input.baseURL !== undefined ||
      input.api !== undefined ||
      input.models !== undefined
    if (!hasDraft) {
      await this.#recordedProbe(await this.#savedConnection(input.provider), input.model, undefined, () =>
        this.#runLlmConnectionProbe(this.#context.llm, input.provider, input.model),
      )
      return { provider: input.provider, model: input.model }
    }
    if (!this.#hasLlmSettings) throw new Error('DSH model settings are not enabled.')
    const directoryEntry = this.#context.llm
      .listConfigurableProviders()
      .find((candidate) => candidate.provider === input.provider)
    const settingsNs = input.settingsNs ?? directoryEntry?.settingsNs ?? 'llm-pi-ai'
    const descriptor = this.#context.settings
      .describe({ redactSecrets: true })
      .find((candidate) => candidate.ns === settingsNs)
    if (!descriptor) throw new Error(`DSH settings namespace not registered: ${settingsNs}`)
    const settingsPath = directoryEntry?.settingsPath ?? ['providers', input.provider]
    const rawCurrent = readObjectPath(descriptor.value, settingsPath)
    const current = rawCurrent === undefined ? {} : LlmProviderProfileSchema.parse(rawCurrent)
    if (input.baseURL === null && (!directoryEntry || directoryEntry.declared)) {
      throw new Error('请填写自定义供应商的 API 地址。')
    }
    const draftAddress =
      input.baseURL === null
        ? stringField(readObjectPath(descriptor.base, settingsPath)?.['baseURL'])
        : (input.baseURL ?? stringField(current.baseURL))
    if (settingsNs === 'llm-deepseek' && directoryEntry !== undefined) {
      // The adapter owns the whole namespace, so the draft replaces fields of that one profile.
      const draft: Record<string, unknown> = { ...rawCurrent }
      if (draftAddress === undefined) delete draft['baseURL']
      else draft['baseURL'] = deepSeekMessagesBase(draftAddress)
      if (input.models !== undefined) {
        draft['models'] = this.#modelEntries(
          settingsNs,
          input.models,
          current,
          readObjectPath(descriptor.base, settingsPath),
        )
      }
      const storedRef = stringField(current.apiKeyEnv) ?? 'DEEPSEEK_API_KEY'
      const draftApiKey = input.apiKey ?? (await this.#context.credentials.resolve(credentialRef(storedRef)))?.value
      draft['apiKeyEnv'] = DRAFT_LLM_CREDENTIAL_REF
      const connection: LlmProviderConnection = {
        provider: input.provider,
        baseURL: stringField(draft['baseURL']),
        api: stringField(draft['api']),
        apiKey: draftApiKey,
      }
      await this.#recordedProbe(connection, input.model, draftApiKey, () =>
        this.#runDraftProbe(DeepSeekApiKey, draft, draftApiKey, input.provider, input.model),
      )
      return { provider: input.provider, model: input.model }
    }
    if (settingsNs !== 'llm-pi-ai') {
      // Other adapters cannot be rebuilt in isolation; a draft that keeps their saved connection tests the live route.
      const changesConnection =
        input.apiKey !== undefined ||
        (input.baseURL !== undefined && input.baseURL !== stringField(current.baseURL)) ||
        (input.api !== undefined && input.api !== stringField(current.api))
      if (changesConnection || directoryEntry === undefined) {
        throw new Error(`当前不支持测试此模型适配器：${settingsNs}`)
      }
      await this.#recordedProbe(await this.#savedConnection(input.provider), input.model, undefined, () =>
        this.#runLlmConnectionProbe(this.#context.llm, input.provider, input.model),
      )
      return { provider: input.provider, model: input.model }
    }
    const profile: Record<string, unknown> = { ...current }
    if (draftAddress === undefined) delete profile['baseURL']
    else profile['baseURL'] = draftAddress
    if (input.api !== undefined) profile['api'] = input.api
    if (input.models !== undefined) {
      profile['models'] = input.models.map(({ inputModalities, ...model }) => ({
        ...model,
        ...(inputModalities === undefined ? {} : { input: [...inputModalities] }),
      }))
    }

    const storedRef = typeof current['apiKeyEnv'] === 'string' ? current['apiKeyEnv'] : undefined
    const storedApiKey =
      input.apiKey === undefined && storedRef !== undefined
        ? (await this.#context.credentials.resolve(credentialRef(storedRef)))?.value
        : undefined
    const draftApiKey = input.apiKey ?? storedApiKey
    if (input.apiKey !== undefined || storedRef !== undefined) profile['apiKeyEnv'] = DRAFT_LLM_CREDENTIAL_REF
    const connection: LlmProviderConnection = {
      provider: input.provider,
      baseURL: stringField(profile['baseURL']),
      api: stringField(profile['api']),
      apiKey: draftApiKey,
    }

    await this.#recordedProbe(connection, input.model, draftApiKey, () =>
      // The saved section was already validated by DSH; this isolated plugin validates the merged draft again.
      this.#runDraftProbe(
        LlmPiAi,
        { providers: { [input.provider]: profile } },
        draftApiKey,
        input.provider,
        input.model,
      ),
    )
    return { provider: input.provider, model: input.model }
  }

  /** Probe a draft through its adapter in a throwaway runtime whose only credential is `apiKey`. */
  async #runDraftProbe(
    adapter: Plugin,
    config: Record<string, unknown>,
    apiKey: string | undefined,
    provider: string,
    model: string,
  ): Promise<void> {
    const draftContext = new Context()
    try {
      await draftContext.plugin(DraftLlmCredentialProvider, apiKey === undefined ? {} : { apiKey })
      await draftContext.plugin(LlmRuntime)
      await draftContext.plugin(adapter, config)
      await this.#runLlmConnectionProbe(draftContext.llm, provider, model)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      if (apiKey && message.includes(apiKey)) throw new Error('模型供应商连接测试失败。')
      throw cause
    } finally {
      await draftContext.fiber.dispose()
    }
  }

  /** The address, protocol and key the saved configuration of a provider uses. */
  async #savedConnection(provider: string): Promise<LlmProviderConnection | undefined> {
    if (!this.#testResults) return undefined
    return this.providerConnection(provider)
  }

  /**
   * The address, protocol and key a provider's saved configuration uses, for the few requests made outside DSH's
   * model calls, such as speech transcription.
   */
  async providerConnection(provider: string): Promise<LlmProviderConnection | undefined> {
    if (!this.#hasLlmSettings) return undefined
    const entry = this.#context.llm.listConfigurableProviders().find((candidate) => candidate.provider === provider)
    if (!entry) return undefined
    const descriptor = this.#context.settings
      .describe({ redactSecrets: true })
      .find((candidate) => candidate.ns === entry.settingsNs)
    const rawProfile = readObjectPath(descriptor?.value, entry.settingsPath)
    const profile = rawProfile === undefined ? undefined : LlmProviderProfileSchema.parse(rawProfile)
    return this.#connectionOf(provider, profile)
  }

  async #connectionOf(
    provider: string,
    profile: z.infer<typeof LlmProviderProfileSchema> | undefined,
  ): Promise<LlmProviderConnection> {
    const apiKeyEnv = stringField(profile?.apiKeyEnv)
    const apiKey =
      apiKeyEnv === undefined
        ? undefined
        : await this.#context.credentials
            .resolve(credentialRef(apiKeyEnv))
            .then((resolved) => resolved?.value)
            .catch(() => undefined)
    return { provider, baseURL: stringField(profile?.baseURL), api: stringField(profile?.api), apiKey }
  }

  /** Runs a probe and records its outcome for `connection`; recording never changes the probe's own result. */
  async #recordedProbe(
    connection: LlmProviderConnection | undefined,
    model: string,
    apiKey: string | undefined,
    probe: () => Promise<void>,
  ): Promise<void> {
    try {
      await probe()
    } catch (cause) {
      this.#recordTest(connection, { ok: false, model, message: llmTestFailureMessage(cause, apiKey) })
      throw cause
    }
    this.#recordTest(connection, { ok: true, model })
  }

  #recordTest(
    connection: LlmProviderConnection | undefined,
    result: { readonly ok: boolean; readonly model: string; readonly message?: string },
  ): void {
    if (!connection || !this.#testResults) return
    try {
      this.#testResults.record(connection, result)
    } catch {
      // A concurrent test of the same provider won the write; its result is at least as recent.
    }
  }

  async #runLlmConnectionProbe(llm: Pick<LlmRuntime, 'stream'>, provider: string, model: string): Promise<void> {
    let finished = false
    for await (const chunk of llm.stream({
      provider,
      model,
      system: '这是一次连接测试。请只回复 OK。',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'OK' }], source: { kind: 'user' } })],
      maxTokens: 16,
    })) {
      if (chunk.type !== 'finish') continue
      finished = true
      if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
        const code = chunk.reason.failure.code
        const refusal = describeSubscriptionFailure(chunk.reason.failure.message)
        if (refusal) throw new Error(refusal)
        if (code === 'AUTH' || code === 'MISSING_CREDENTIAL') throw new Error('认证失败，请更新 API 密钥。')
        if (code === 'QUOTA') throw new Error('供应商额度不足或订阅限制。')
        if (code === 'RATE_LIMIT') throw new Error('供应商限流，请稍后再试。')
        if (provider === 'deepseek-official' && code === 'HTTP_404') {
          throw new Error(
            'DeepSeek 找不到消息接口或模型。请核对模型 ID。使用官方服务时，将高级设置中的 API 地址留空。中转服务需要支持 Anthropic Messages。',
          )
        }
        throw new Error(`模型请求失败（${code}）：${chunk.reason.failure.message}`)
      }
    }
    if (!finished) throw new Error('供应商没有返回完整结果。')
  }
}

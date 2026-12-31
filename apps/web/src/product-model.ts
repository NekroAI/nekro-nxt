import type { HostQueryState } from './owned-host-query.js'
import type { AdapterConnectionDescriptor } from '@nekro-nxt/adapter-sdk'
import type {
  AddonAvailability,
  AddonStatus,
  ChannelRuntimePhase,
  ConsoleAudience,
  HostApiParams,
  HostApiRequest,
  HostApiResponse,
  AdapterActivityKey,
  ConfigSchemaDocument,
  ExtensionPanelAnchor,
  ExtensionPermissionRequirement,
  ExtensionPermissions,
  ExtensionProvide,
  ExtensionUiContributions,
  JsonValue,
  PromptDocumentV1,
  ResponseTimingSettings,
} from '@nekro-nxt/contracts'
import type { ExtensionJsonValue } from '@nekro-nxt/extension-sdk'
import type { DynamicPackageSummary } from './product-port.js'

export type AgentCompactionPolicy = HostApiResponse<'snapshot'>['agents'][number] extends { compaction?: infer P }
  ? NonNullable<P>
  : never
export type AgentCompactionChoice = AgentCompactionPolicy['inSession']
export const FOLLOW_COMPACTION: AgentCompactionPolicy = {
  inSession: { mode: 'follow' },
  newSession: { mode: 'follow' },
}
export type AgentSubConversationModels = NonNullable<
  HostApiResponse<'snapshot'>['agents'][number]['subConversationModels']
>
export type SubConversationModelCandidate = AgentSubConversationModels['candidates'][number]
export type AgentFallbackModel = NonNullable<HostApiResponse<'snapshot'>['agents'][number]['fallbackModels']>[number]
export const NO_SUB_CONVERSATION_MODELS: AgentSubConversationModels = { candidates: [] }
export type { ThemeChoice } from './theme-preference.js'
export type AgentRuntimeState = ChannelRuntimePhase

export const runtimeStateLabel = (phase: AgentRuntimeState): string =>
  ({
    idle: '空闲',
    thinking: '思考中',
    'using-tool': '使用工具',
    compacting: '压缩中',
    'waiting-input': '等待输入',
    unavailable: '不可用',
  })[phase]

export const CHANNEL_MESSAGE_INITIAL_PAGE_SIZE = 16
export const CHANNEL_MESSAGE_PAGE_SIZE = 24
export type DeliveryState = '已发送' | '发送中' | '部分发送' | '失败' | '结果未知'
export type ConnectionState = '已连接' | '正在连接' | '认证过期' | '已配置' | '已断开' | '异常'

export interface ImageUnderstandingPolicy {
  readonly history: {
    readonly mode: 'persistent-distinct'
    readonly detail: 'low' | 'auto' | 'high'
    readonly restoreAfterCompaction: {
      readonly recentMessages: number
      readonly maxImages: number
    }
    /** The most images one model request carries; absent means no limit. */
    readonly maxRequestImages?: number | undefined
  }
  readonly textModel:
    | { readonly mode: 'disabled' }
    | {
        readonly mode: 'auxiliary'
        readonly model: {
          readonly provider: string
          readonly model: string
          readonly reasoningEffort?: string | undefined
        }
        readonly maxTokens: number
      }
}

export const defaultImageUnderstandingPolicy = (): ImageUnderstandingPolicy => ({
  history: {
    mode: 'persistent-distinct',
    detail: 'auto',
    restoreAfterCompaction: { recentMessages: 32, maxImages: 12 },
  },
  textModel: { mode: 'disabled' },
})

export interface AgentSummary {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly state: AgentRuntimeState
  readonly model: string
  readonly modelRef?: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }
  readonly persona?: string
  readonly personaDocument: PromptDocumentV1
  readonly currentRevisionId?: string
  readonly channels: readonly string[]
  readonly extensionCount: number
  readonly capabilities: {
    readonly subagents: boolean
    readonly fileTools: boolean
    readonly webSearch: boolean
    readonly dynamicCreation: boolean
    readonly developmentShell: boolean
    readonly unrestrictedFileAccess: boolean
    readonly scheduledTasks: boolean
    readonly codeRun: boolean
    /** Network for commands and `run_code` programs. */
    readonly commandNetwork: boolean
    readonly communityFeedbackAuto: boolean
    /** Voice messages reach the agent with a transcript. */
    readonly acpHostTools?: boolean | undefined
    readonly voiceTranscription: boolean
    /** Looking up the user documentation on the community site. */
    readonly communityDocs: boolean
    /** Linked accounts this agent's commands act as; each names an account in 设置 → 关联账号. */
    readonly commandAccounts: CommandAccountGrant[]
    readonly extensionAutonomy: 'manual' | 'confirm' | 'autonomous'
    readonly extensionRequesters: 'everyone' | 'admins'
    readonly extensionConfigRequesters: 'everyone' | 'admins'
  }
  readonly imagePolicy: ImageUnderstandingPolicy
  readonly dynamicClientApprovalPolicy: 'manual' | 'automatic'
  /** Which model writes each kind of compaction summary. */
  readonly compaction: AgentCompactionPolicy
  /** Models it may open sub-conversations with, besides its main model. */
  readonly subConversationModels: AgentSubConversationModels
  /** Models it switches to, in order, when the main model fails. */
  readonly fallbackModels: readonly AgentFallbackModel[]
  /** Extra names that wake it in smart mode; its name always counts. */
  readonly aliases: readonly string[]
  /** Enabled extensions that process its messages before sending, in the order they run. */
  readonly outboundOrder: readonly string[]
  readonly imageDiagnostics: HostApiResponse<'snapshot'>['agents'][number]['imageDiagnostics']
  /** Non-versioned identity look; absent fields fall back to values derived from the id. */
  readonly appearance?: { readonly hue?: number; readonly avatarUrl?: string }
}

export interface ModelSummary {
  readonly provider: string
  readonly providerName: string
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly inputModalities?: readonly string[]
  /** Tokens the model reads at most; absent when the adapter does not say. */
  readonly contextWindow?: number
  /** Selectable thinking levels, least to most; absent when the model offers no choice. */
  readonly reasoning?: {
    readonly efforts: readonly { readonly id: string; readonly name: string }[]
    readonly defaultEffort?: string
  }
  /** How the route sends the images already in a conversation; absent from older hosts. */
  readonly requestImages?: 'uploaded' | 'resent' | 'unknown'
}

export interface ChannelSummary {
  readonly id: string
  readonly connectionId: string
  readonly name: string
  readonly customName?: string
  readonly platformName?: string
  readonly kind: 'internal' | 'group' | 'direct'
  readonly connectionName: string
  readonly agentId: string
  readonly trigger: string
  readonly runtimePhase: AgentRuntimeState
  readonly bindings: readonly {
    readonly id: string
    readonly agentId: string
    readonly triggerPolicy: 'always' | 'mentioned-or-replied' | 'smart' | 'command' | 'observe-only'
    /** Channel pause, independent of the response rule. */
    readonly paused: boolean
    readonly processingFeedback: 'auto' | 'off'
    readonly localAgentMessages: 'observe' | 'trigger'
    readonly activityTriggerOverrides: HostApiResponse<'snapshot'>['channels'][number]['bindings'][number]['activityTriggerOverrides']
    /** Missing keys use the defaults. */
    readonly responseTiming: ResponseTimingSettings
  }[]
  /** Other agents on this host that answer the same platform channel through another connection. */
  readonly localAgentIds: readonly string[]
  readonly unread: number
  readonly lastActivityAt?: number
  readonly lastMessage?: { readonly author: string; readonly text: string }
}

export interface ChannelRuntimeToolView {
  readonly callId: string
  readonly name: string
  readonly displayName: string
  readonly state: 'running' | 'succeeded' | 'failed'
  readonly inputPreview?: string
  readonly resultPreview?: string
  readonly wroteToChannel?: boolean
}

export interface ChannelRuntimeView {
  readonly channelId: string
  readonly agentId?: string
  readonly episodeId?: string
  readonly phase: AgentRuntimeState
  readonly summary: string
  readonly recovery?: HostApiResponse<'getChannelRuntime'>['recovery']
  /** A compaction under way, shown as its own row until the summary is written. */
  readonly compaction?: HostApiResponse<'getChannelRuntime'>['compaction']
  /** The last compaction started by hand that failed, until another one starts. */
  readonly compactionFailure?: HostApiResponse<'getChannelRuntime'>['compactionFailure']
  /** The conversation runs on a fallback model. */
  readonly modelFallback?: HostApiResponse<'getChannelRuntime'>['modelFallback']
  readonly pendingInjectCount: number
  readonly occupancy?: HostApiResponse<'getChannelRuntime'>['occupancy']
  readonly cache?: HostApiResponse<'getChannelRuntime'>['cache']
  readonly performance?: HostApiResponse<'getChannelRuntime'>['performance']
  readonly memory?: HostApiResponse<'getChannelRuntime'>['memory']
  readonly turns: HostApiResponse<'getChannelRuntime'>['turns']
}

export type ConversationPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'mention'; readonly memberId: string; readonly displayName: string }
  | { readonly type: 'image'; readonly assetId: string; readonly alt: string; readonly url: string }
  | { readonly type: 'file'; readonly assetId: string; readonly name: string; readonly url: string }
  | { readonly type: 'audio'; readonly assetId: string; readonly url: string }
  | { readonly type: 'quote'; readonly messageId: string }
  | {
      readonly type: 'rich'
      readonly adapterKey: string
      readonly kind: string
      readonly summary: string
      readonly title?: string
      readonly source?: string
      readonly targetUrl?: string
      readonly previewUrl?: string
      readonly preview?: string
      readonly extension?: ExtensionJsonValue
      readonly items?: readonly {
        readonly sender?: string
        readonly text?: string
        readonly card?: {
          readonly summary: string
          readonly title?: string
          readonly source?: string
          readonly targetUrl?: string
          readonly previewUrl?: string
        }
        readonly imageUrl?: string
        readonly imageName?: string
        readonly audioUrl?: string
        readonly fileUrl?: string
        readonly fileName?: string
        readonly fileMediaType?: string
      }[]
    }
  | { readonly type: 'unsupported'; readonly label: string }

export interface ConversationMessage {
  readonly id: string
  readonly channelId: string
  readonly author: string
  readonly role: 'member' | 'agent' | 'system'
  readonly activityKey?: AdapterActivityKey
  readonly body: string
  readonly parts: readonly ConversationPart[]
  readonly mentionedConnectionAccount: boolean
  readonly time: string
  readonly occurredAt?: number
  readonly delivery?: DeliveryState
  /** Administrator resolution of an unsettled delivery (retry or confirmed as delivered). */
  readonly deliveryResolution?: 'retry' | 'confirm-delivered'
  readonly origin?: 'admin-console' | 'command' | 'extension-notice'
  readonly audience?: ConsoleAudience
  readonly command?: NonNullable<HostApiResponse<'snapshot'>['messages'][number]['command']>
  /** A host notice about extension work: a request to confirm, or what an action did. */
  readonly extensionNotice?: { readonly requestNumber?: number | undefined }
  /** The sender is another agent on this host, speaking through its own account in the same group. */
  readonly localAgentId?: string
  /** What the agent's inbound hooks decided, when it differs from the default. */
  readonly inboundHook?: NonNullable<HostApiResponse<'snapshot'>['messages'][number]['inboundHook']>
  /** Extensions that changed the agent's message before it was sent, or appended it. */
  readonly outboundProcessing?: NonNullable<HostApiResponse<'snapshot'>['messages'][number]['outboundProcessing']>
  /** A scheduled task came due; shown as a notice instead of a member message. */
  readonly scheduledTask?: {
    readonly label: string
    readonly extensionName?: string | undefined
    readonly note?: string | undefined
  }
  /** The agent finished waiting for someone to finish speaking; shown as a notice. */
  readonly responseWait?: NonNullable<HostApiResponse<'snapshot'>['messages'][number]['responseWait']>
  readonly resources: readonly {
    readonly assetId: string
    readonly name: string
    readonly kind: 'image' | 'file' | 'audio'
    readonly url: string
  }[]
}

export interface ChannelHistoryState {
  readonly loaded: boolean
  readonly loading: boolean
  readonly loadingMore: boolean
  readonly hasMore: boolean
  readonly error: string
}

export interface ConnectionSummary {
  readonly configuration?: Readonly<Record<string, string | number | boolean>>
  readonly configuredSecrets?: readonly string[]
  readonly id: string
  /** Optional user-facing name; the Adapter name remains the platform identity. */
  readonly alias?: string
  readonly name: string
  /** User-facing Adapter name. The opaque key only joins Descriptor, Runtime, and Slot projections. */
  readonly adapter: string
  readonly adapterKey: string
  readonly userManaged: boolean
  readonly state: ConnectionState
  readonly accountReference: string
  readonly credentialConfigured: boolean
  readonly runtimeState: string
  readonly lastError: string
  readonly proactiveSend: boolean
  readonly activityCapabilities: HostApiResponse<'snapshot'>['connections'][number]['status']['activities']
  readonly activityTriggerDefaults: HostApiResponse<'snapshot'>['connections'][number]['activityTriggerDefaults']
  readonly processingFeedbackCapability?: HostApiResponse<'snapshot'>['connections'][number]['status']['processingFeedback']
  readonly channels: number
  readonly knownChannels: readonly { readonly id: string; readonly name: string; readonly kind: string }[]
  readonly lastEvent: string
  readonly receiveTest: string
  readonly sendTest: string
  readonly events: HostApiResponse<'listConnectionEvents'>['events']
  readonly eventsLoaded: boolean
  readonly eventsLoading: boolean
  readonly eventsHasMore: boolean
}

export interface ArchivedConnectionSummary {
  readonly id: string
  readonly adapterKey: string
  readonly alias?: string
  readonly adapter: string
  readonly channelCount: number
  readonly archivedAt: number
}

export interface LocalExtensionSummary {
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly revision: number
  /** What the latest saved record provides: agent abilities, pages, an adapter, MCP servers. */
  readonly provides: readonly ExtensionProvide[]
  /** 扩展包自带的图标：取正在使用的版本，没有时取最新一个带图标的版本。 */
  readonly iconUrl?: string
  readonly revisions: readonly {
    readonly id: string
    readonly revision: number
    readonly format?: 'current' | 'unavailable'
    readonly iconUrl?: string
    readonly createdAt: number
    /** Version number from the lineage: `v3`, or `v3·2` for a second save of the same generation. */
    readonly versionLabel: string
    readonly parentRevisionId?: string
    /** How the version got here: made by an agent, imported from a file, installed from the community, or branched. */
    readonly origin: 'authored' | 'file' | 'community' | 'branch'
    readonly authoringTaskId?: string
    readonly dataVersion: number
    /** Community releases this version is, installed or published from here. */
    readonly releases: readonly {
      readonly communityUrl: string
      readonly releaseId: string
      readonly number: number | null
      readonly publisherHandle: string
      readonly via: 'install' | 'publish'
    }[]
    readonly provides: readonly ExtensionProvide[]
    /** Whether this record can be enabled for agents. */
    readonly agentLayer: boolean
    readonly contributions: readonly string[]
    readonly clientBuilt: boolean
    readonly buildKey?: string
    /** Panels, tool views and message renderers this Revision contributes to the shell. */
    readonly ui: ExtensionUiContributions
    /** The host instance's configuration form. */
    readonly hostConfigSchema?: ConfigSchemaDocument
    /** Each enabled agent's configuration form. */
    readonly agentConfigSchema?: ConfigSchemaDocument
    readonly pages: HostApiResponse<'snapshot'>['hostUi']['pages']
    readonly verification?: {
      readonly verifiedAt: number
      readonly dshVersion: string
      readonly contractVersion: string
      readonly hostBuilt: boolean
      readonly clientBuilt: boolean
      readonly buildKey: string
      readonly toolInvocationCount: number
      readonly rpcMethods: readonly string[]
      readonly renderedPanels: readonly string[]
      readonly renderedToolViews: readonly string[]
      readonly renderedMessageRenderers: readonly string[]
      readonly permissions?: ExtensionPermissions
      /** Installing this record on the machine, against the current host grant. */
      readonly hostPermission?: ExtensionPermissionRequirement
      /** Enabling this record for an agent that has no grant yet. */
      readonly agentPermission?: ExtensionPermissionRequirement
    }
  }[]
  readonly createdByAgentId?: string
  readonly createdByAgent: string
  /** The version of another extension this one was branched from. */
  readonly branchOf?: {
    readonly extensionId: string
    readonly revisionId: string
    readonly displayName?: string | undefined
  }
  readonly dataVersion: number
  readonly openRevisionTaskId?: string
  readonly communityLinks: readonly { readonly communityUrl: string; readonly role: 'owner' | 'subscriber' }[]
  readonly activations: readonly {
    readonly agentId: string
    readonly agentName: string
    readonly revisionId: string
    readonly revision: number
    readonly activatedAt: number
    /** Configuration saved for this agent and extension, validated against the Revision's config schema. */
    readonly config: JsonValue
    /** Secret fields the Host stores for this Activation; their values never reach the client. */
    readonly configuredSecrets: readonly string[]
    /** Secret fields bound to a named credential, by field. */
    readonly boundCredentials: Readonly<Record<string, string>>
    /** Latest connection attempt of each declared MCP server. */
    readonly mcpServers?: HostApiResponse<'snapshot'>['extensions'][number]['activations'][number]['mcpServers']
    readonly runtime?: {
      readonly status: 'active' | 'restore-failed' | 'dispose-failed'
      readonly message?: string
      readonly observedAt: number
    }
  }[]
  /** Enable or disable requests still waiting for the agent's current reply to end, or failed with their reason. */
  readonly activationTransitions?: readonly {
    readonly agentId: string
    readonly target: 'enabled' | 'disabled'
    readonly state: 'waiting' | 'failed'
    readonly message?: string
  }[]
  /** An install or version switch still waiting for the agents using it to finish replying, or failed with its reason. */
  readonly installTransition?: {
    readonly revisionId: string
    readonly state: 'waiting' | 'failed'
    readonly message?: string
  }
  readonly contributions: readonly string[]
  readonly verification?: {
    readonly verifiedAt: number
    readonly dshVersion: string
    readonly contractVersion: string
    readonly hostBuilt: boolean
    readonly clientBuilt: boolean
    readonly buildKey: string
    readonly toolInvocationCount: number
    readonly rpcMethods: readonly string[]
    readonly renderedPanels: readonly string[]
    readonly renderedToolViews: readonly string[]
    readonly renderedMessageRenderers: readonly string[]
    readonly permissions?: ExtensionPermissions
    readonly hostPermission?: ExtensionPermissionRequirement
    readonly agentPermission?: ExtensionPermissionRequirement
  }
  readonly clientActivations: readonly {
    readonly agentId: string
    readonly revisionId: string
    readonly buildKey: string
  }[]
  readonly clientDiagnostics: readonly {
    readonly agentId: string
    readonly revisionId: string
    readonly status: 'loaded' | 'failed'
    readonly message?: string
    readonly observedAt: number
  }[]
  readonly installation?: {
    readonly revisionId: string
    readonly installedAt: number
    /** Host configuration without secret fields; `configuredSecrets` lists those the Host stores. */
    readonly config: JsonValue
    readonly configuredSecrets: readonly string[]
    readonly boundCredentials: Readonly<Record<string, string>>
    readonly runtime?: {
      readonly status: 'active' | 'restore-failed' | 'dispose-failed'
      readonly message?: string
      readonly observedAt: number
    }
  }
  readonly hostClientDiagnostic?: {
    readonly revisionId: string
    readonly status: 'loaded' | 'failed'
    readonly message?: string
    readonly observedAt: number
  }
  /** Installing the latest record on this machine, against the current host grant. */
  readonly hostPermission?: ExtensionPermissionRequirement
  /** Latest saved Revision id; not intended for display. */
  readonly revisionId?: string
}

/** Permission digests the user approved, by layer. */
export interface ExtensionApprovals {
  readonly host?: string
  readonly agent?: string
  /** Installing only: data copy to put back first, for a version that reads an older data format. */
  readonly restoreDataSnapshotId?: string
}

export interface DynamicApproval {
  readonly id: string
  readonly title: string
  readonly purpose: string
  readonly packageName: string
  readonly state: '等待批准' | '已批准' | '已拒绝'
}

export type ProductHostStatus = 'initializing' | 'ready' | 'stale' | 'error'

export interface ProductHostError {
  readonly code: 'network' | 'http' | 'invalid-snapshot' | 'sse' | 'unknown'
  readonly message: string
}

export interface ProductHostState {
  readonly status: ProductHostStatus
  readonly error: ProductHostError | null
  readonly lastSuccessfulAt: number | null
}

export interface ProductMetadataView {
  readonly displayName: string
  readonly organizationName: string
  readonly version: string
  readonly releaseId: string
  readonly repositoryUrl: string
  readonly licenseSpdx: string | null
  readonly dshVersion?: string | undefined
}

export interface SavedDynamicExtension {
  readonly extensionId: string
  readonly revisionId: string
}

export type CommandAccountUsage = 'read' | 'issues' | 'pull-requests' | 'push'

/** A linked account this agent's commands act as, one per platform (`service`). */
export interface CommandAccountGrant {
  readonly service: 'github'
  readonly accountId: string
  /** Guidance told to the agent; the token's own permissions are the only limit. */
  readonly usage: CommandAccountUsage[]
}

export interface CapabilityAvailability {
  readonly subagents: { readonly available: boolean }
  /** The add-ons these capabilities need; details are in `ProductState.addons`. */
  readonly githubCli?: AddonAvailability | undefined
  readonly codeRun?: AddonAvailability | undefined
  readonly verificationBrowser?: AddonAvailability | undefined
  readonly speechRecognition?: AddonAvailability | undefined
  /**
   * What the host can confine for commands beyond file writes; absent hosts confine writes only. `commands: false`
   * means commands only run with full access (Windows, #96).
   */
  readonly commandConfinement?:
    | { readonly childOutput?: boolean | undefined; readonly readScope: boolean; readonly networkControl: boolean }
    | undefined
  readonly webSearch: {
    readonly unavailableReason?: string | undefined
    readonly provider: string
    readonly available: boolean
    readonly credentialConfigured: boolean
    readonly credentialReference: string
    readonly maxUsesPerCall: number
    readonly maxResultsPerCall: number
    readonly timeoutMs: number
  }
}

export type ProductActionErrorCode = 'host-unavailable' | 'invalid-input' | 'missing-prerequisite'

export class ProductActionError extends Error {
  constructor(
    readonly code: ProductActionErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ProductActionError'
  }
}

export type PlatformUserFilter = Pick<HostApiParams<'listPlatformUsers'>, 'query' | 'adapterKey' | 'connectionId'>
export interface PlatformUserDirectory {
  readonly key: string
  readonly items: HostApiResponse<'listPlatformUsers'>['items']
  readonly total: number
  readonly nextCursor: string | undefined
  readonly loading: boolean
  readonly loadingMore: boolean
  readonly error: string
}
export const platformUserFilterKey = (input: PlatformUserFilter): string =>
  JSON.stringify([input.query ?? '', input.adapterKey ?? '', input.connectionId ?? ''])
export const emptyPlatformUserDirectory = (key = ''): PlatformUserDirectory => ({
  key,
  items: [],
  total: 0,
  nextCursor: undefined,
  loading: false,
  loadingMore: false,
  error: '',
})

export interface DshSettingsCatalog {
  readonly plugins: HostApiResponse<'dshPlugins'>['plugins']
  readonly namespaces: HostApiResponse<'dshSettings'>['namespaces']
}

export interface ProductState {
  readonly llmProvidersQuery: HostQueryState<HostApiResponse<'llmProviders'>>
  readonly dshCatalogQuery: HostQueryState<DshSettingsCatalog>
  loadLlmProviders(invalidate?: boolean): Promise<HostApiResponse<'llmProviders'>>
  replaceLlmProviders(data: HostApiResponse<'llmProviders'>): void
  loadDshCatalog(invalidate?: boolean): Promise<DshSettingsCatalog>
  cancelSettingsQueries(): void

  readonly platformUserDirectory: PlatformUserDirectory
  loadPlatformUserDirectory(input: PlatformUserFilter, older?: boolean): Promise<void>
  cancelPlatformUserDirectory(): void
  readonly host: ProductHostState
  readonly upgrade?: HostApiResponse<'snapshot'>['upgrade']
  readonly productMetadata: ProductMetadataView | undefined
  readonly connectionAdapters: readonly AdapterConnectionDescriptor[]
  readonly capabilityAvailability: CapabilityAvailability
  readonly communityFeedback?: HostApiResponse<'snapshot'>['communityFeedback']
  readonly models: readonly ModelSummary[]
  readonly agents: readonly AgentSummary[]
  readonly channels: readonly ChannelSummary[]
  readonly messagesByChannel: Readonly<Record<string, readonly ConversationMessage[]>>
  readonly channelHistory: Readonly<Record<string, ChannelHistoryState>>
  readonly channelRuntimes: Readonly<Record<string, ChannelRuntimeView>>
  readonly connections: readonly ConnectionSummary[]
  readonly archivedConnections: readonly ArchivedConnectionSummary[]
  readonly extensions: readonly LocalExtensionSummary[]
  readonly hostUi: HostApiResponse<'snapshot'>['hostUi']
  readonly platformUserFacets: HostApiResponse<'listPlatformUsers'>['facets']
  readonly platformUsersRevision: number
  readonly approvals: readonly DynamicApproval[]
  readonly dynamic: readonly DynamicPackageSummary[]
  readonly authoringTasks: HostApiResponse<'snapshot'>['authoringTasks']
  /** Open sub-conversations and the latest ended ones of each channel. */
  readonly subConversations: HostApiResponse<'snapshot'>['subConversations']
  /** 设置 → 附加功能, kept current by snapshot changes. */
  readonly addons: readonly AddonStatus[]
  /** Extension requests waiting for an administrator. */
  readonly extensionRequests: HostApiResponse<'snapshot'>['extensionRequests']
  readonly scheduledTasks: HostApiResponse<'snapshot'>['scheduledTasks']
  readonly notificationSettings: HostApiResponse<'snapshot'>['notificationSettings']
  readonly diagnosticNote: string
  refreshHost(): Promise<void>
  createAgent(input: {
    readonly name: string
    readonly persona: string
    readonly personaDocument: PromptDocumentV1
    readonly model: ModelSummary
    readonly capabilities: AgentSummary['capabilities']
    readonly imagePolicy?: ImageUnderstandingPolicy
    readonly reasoningEffort?: string
    readonly compaction?: AgentCompactionPolicy
    readonly subConversationModels?: AgentSubConversationModels
    readonly fallbackModels?: readonly AgentFallbackModel[]
    readonly aliases?: readonly string[]
  }): Promise<{ readonly agentId: string; readonly channelId: string }>
  reviseAgent(input: {
    readonly agentId: string
    readonly expectedCurrentRevisionId?: string
    readonly displayName: string
    readonly persona: string
    readonly personaDocument: PromptDocumentV1
    readonly model: ModelSummary
    readonly reasoningEffort?: string
    readonly imagePolicy: ImageUnderstandingPolicy
    readonly dynamicClientApprovalPolicy: 'manual' | 'automatic'
    readonly compaction?: AgentCompactionPolicy
    readonly subConversationModels?: AgentSubConversationModels
    readonly fallbackModels?: readonly AgentFallbackModel[]
    readonly aliases?: readonly string[]
  }): Promise<void>
  updateNotificationSettings(
    input: HostApiRequest<'updateNotificationSettings'>,
  ): Promise<HostApiResponse<'updateNotificationSettings'>>
  testBarkNotification(input: HostApiRequest<'testBarkNotification'>): Promise<void>
  testSystemNotification(): Promise<void>
  testWecomNotification(input: HostApiRequest<'testWecomNotification'>): Promise<void>
  testNtfyNotification(input: HostApiRequest<'testNtfyNotification'>): Promise<void>
  deleteAgent(
    agentId: string,
    expectedCurrentRevisionId: string,
    confirmationName: string,
    deleteAutoCreatedBuiltInChannels: boolean,
    deleteWorkspace?: boolean,
  ): Promise<void>
  createConnection(input: {
    readonly adapterKey: string
    readonly configuration: Readonly<Record<string, JsonValue>>
    readonly credentials: Readonly<Record<string, string>>
    readonly alias?: string
  }): Promise<{ readonly connectionId: string }>
  startConnectionLogin(input: {
    readonly adapterKey: string
    readonly alias?: string
    readonly connectionId?: string
  }): Promise<HostApiResponse<'startConnectionLogin'>>
  getConnectionLogin(loginId: string): Promise<HostApiResponse<'getConnectionLogin'>>
  cancelConnectionLogin(loginId: string): Promise<void>
  updateConnectionAlias(connectionId: string, alias: string): Promise<void>
  updateConnectionActivityTriggerDefaults(connectionId: string, activityKeys: readonly string[]): Promise<void>
  updateConnectionConfiguration(
    connectionId: string,
    configuration: Readonly<Record<string, string | number | boolean>>,
    credentials?: Readonly<Record<string, string | null>>,
  ): Promise<void>
  deleteConnection(connectionId: string, deleteChannelData: boolean): Promise<void>
  restoreConnection(connectionId: string): Promise<void>
  workTreeOrder: {
    readonly agentIds: readonly string[]
    readonly channelIdsByAgent: Readonly<Record<string, readonly string[]>>
    readonly unboundChannelIds: readonly string[]
  }
  channelListView: {
    readonly pinnedChannelIds: readonly string[]
    readonly collapsedGroupIds: readonly string[]
  }
  createInternalChannel(input: { readonly displayName: string }): Promise<{ readonly channelId: string }>
  createBinding(input: {
    readonly agentId: string
    readonly channelId: string
    readonly triggerPolicy: 'always' | 'mentioned-or-replied' | 'smart' | 'command' | 'observe-only'
    readonly processingFeedback?: 'auto' | 'off'
    readonly localAgentMessages?: 'observe' | 'trigger'
    readonly activityTriggerOverrides?: HostApiResponse<'snapshot'>['channels'][number]['bindings'][number]['activityTriggerOverrides']
    readonly responseTiming?: ResponseTimingSettings
  }): Promise<void>
  clearBinding(channelId: string): Promise<void>
  deleteChannel(channelId: string, expectedBoundAgentId: string | null): Promise<void>
  resetChannelContext(channelId: string, episodeId: string, mode: 'clear' | 'compact'): Promise<void>
  /** What 「彻底清除」 would remove from the channel, and why it cannot run now if so. */
  previewChannelHistoryPurge(channelId: string): Promise<HostApiResponse<'previewChannelHistoryPurge'>>
  /** Deletes the channel's messages, conversations and unused attachments; the channel and its binding stay. */
  purgeChannelHistory(
    channelId: string,
    expectedBoundAgentId: string | null,
  ): Promise<HostApiResponse<'purgeChannelHistory'>>
  /** Pauses or resumes every automatic response in the channel; the response rule is kept. */
  setChannelPaused(channelId: string, paused: boolean): Promise<void>
  putWorkTreeOrder(order: ProductState['workTreeOrder']): Promise<void>
  /** Saves the order in which the agent's outbound processors run. */
  putAgentOutboundOrder(agentId: string, extensionIds: readonly string[]): Promise<void>
  /** Shows the new pins and collapsed groups at once and puts them back if saving fails. */
  putChannelListView(view: ProductState['channelListView']): Promise<void>
  sendMessage(
    channelId: string,
    body: string,
    attachments?: readonly { assetId: string; name: string; partType: 'image' | 'file' }[],
    audience?: ConsoleAudience,
  ): Promise<void>
  loadChannelMessages(channelId: string, mode?: 'initial' | 'older' | 'latest'): Promise<void>
  loadChannelRuntime(channelId: string): Promise<void>
  renameChannel(channelId: string, displayName: string): Promise<void>
  setCapability(agentId: string, capability: keyof AgentSummary['capabilities'], enabled: boolean): Promise<void>
  setCapabilities(agentId: string, capabilities: Partial<AgentSummary['capabilities']>): Promise<void>
  runConnectionTest(id: string, direction: 'receive' | 'send', channelId?: string): Promise<void>
  loadConnectionEvents(connectionId: string, older?: boolean): Promise<void>
  resolveApproval(input: { requestId: string; agentId: string; approved: boolean }): Promise<void>
  stopAuthoringTask(taskId: string, expectedRevision: number): Promise<void>
  restoreAuthoringAttempt(taskId: string, attemptId: string, expectedRevision: number): Promise<void>
  deleteAuthoringTask(taskId: string): Promise<void>
  /** Resolves `false` only when a run let the agent sleep because the owning extension decided so. */
  scheduledTaskAction(taskId: string, action: 'pause' | 'resume' | 'run' | 'delete'): Promise<boolean>
  saveDynamicExtension(input: {
    readonly taskId: string
    readonly attemptId: string
    readonly name: string
    readonly slug: string
    readonly description: string
    readonly targetExtensionId?: string
  }): Promise<SavedDynamicExtension>
  /**
   * Enables or disables an extension for an agent. The approvals are the user's consent to exactly what the record
   * declares: `agent` for its agent-layer capabilities, `host` when enabling also installs or switches it on this
   * machine. The Host refuses the change when an approval it requires is missing.
   */
  setExtensionActive(
    id: string,
    agentId: string,
    enabled: boolean,
    revisionId?: string,
    approvals?: ExtensionApprovals,
  ): Promise<void>
  /**
   * Saves extension configuration: one agent's configuration when `agentId` is given (takes effect at the next safe
   * point), otherwise the host configuration of the installation.
   */
  updateExtensionConfig(input: {
    readonly extensionId: string
    readonly agentId?: string
    readonly config: JsonValue
    /** Write-only credential drafts; empty drafts keep the stored credential. */
    readonly secrets?: Readonly<Record<string, string>>
    /** Secret fields bound to named credentials; `null` removes a binding. */
    readonly credentialBindings?: Readonly<Record<string, string | null>>
  }): Promise<void>
  /** Installs (or switches) the extension on this machine; `null` uninstalls it and stops every agent's use. */
  /** Resolves `pending` when the switch waits for the agents using the extension; it then finishes in the background. */
  setHostExtensionInstalled(
    id: string,
    revisionId: string | null,
    approvals?: ExtensionApprovals,
  ): Promise<'done' | 'pending'>
  reportHostExtensionClientDiagnostic(input: {
    readonly extensionId: string
    readonly revisionId: string
    readonly status: 'loaded' | 'failed'
    readonly message?: string
  }): Promise<void>
  callExtensionClient(input: {
    readonly extensionId: string
    readonly revisionId: string
    /** Where the calling panel is shown; the Host checks it and tells the extension. */
    readonly anchor?: { readonly kind: ExtensionPanelAnchor; readonly id: string }
    readonly agentId?: string
    readonly method: string
    readonly value?: ExtensionJsonValue
  }): Promise<ExtensionJsonValue>
  reportExtensionClientDiagnostic(input: {
    readonly agentId: string
    readonly extensionId: string
    readonly revisionId: string
    readonly status: 'loaded' | 'failed'
    readonly message?: string
  }): Promise<void>
  listPlatformUsers(input?: {
    readonly query?: string
    readonly adapterKey?: string
    readonly connectionId?: string
    readonly cursor?: string
    readonly limit?: number
  }): Promise<HostApiResponse<'listPlatformUsers'>>
}

/** The one product projection for a Connection's primary user-facing label. */
export const connectionDisplayName = (connection: Pick<ConnectionSummary, 'alias' | 'name'>): string =>
  connection.alias?.trim() || connection.name

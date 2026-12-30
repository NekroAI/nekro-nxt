import { ANTIGRAVITY_ENGINE } from '@nekro-nxt/contracts'
import { SessionRouter, isAcpSession } from './antigravity/router.js'
import type { AcpLaunch } from './antigravity/transport.js'
import { CommandService, type RegisteredCommand } from './commands/service.js'
import { commandLogObserver } from './commands/logging.js'
import { RuntimeCompatibilityRegistry } from './runtime-compatibility.js'
import type { HostLogService } from './logs/service.js'
import type { DshSessionStorageRetirementReport, InboundHookDecisionRecord } from '@nekro-nxt/storage-sqlite'
import { LlmProviderRemovalCoordinator } from './llm-provider-removal.js'
import { LlmProviderTestResults } from './llm-provider-test-results.js'
import type { Context } from '@deepseek-ai/cordis'
import { BUILTIN_ADAPTER_CONTRIBUTIONS } from '@nekro-nxt/adapter-builtin-roster'
import {
  AdapterRegistry,
  type AdapterConnectionRuntime,
  type AdapterHostContributionV2,
  type AdapterLocalChannelPort,
  type AdapterTransportService,
  type RegisteredAdapterHandle,
} from '@nekro-nxt/adapter-sdk'
import { prepareDataRootMoveRollover } from './data-root-move.js'
import { ChannelRuntime, type ExtensionJobFiring, type InboundHookDecision } from '@nekro-nxt/channel-runtime'
import { adapterSupportsPart, isAdminConsoleOutbound, UNSUPPORTED_PART } from '@nekro-nxt/channel-runtime'
import { ExtensionOutboundProcessor, outboundOrderFor } from './extension-outbound.js'
import {
  AgentIdSchema,
  AssetIdSchema,
  ChannelIdSchema,
  CommandDefinitionSchema,
  ConnectionIdSchema,
  EpisodeIdSchema,
  configSecretKeys,
  hostLayerAsCapabilities,
  parseJsonValue,
  type ChannelMemberId,
  type JsonValue,
  DEFAULT_CHANNEL_CONTEXT_POLICY,
  DshNxtHostUiSchema,
  AuthoringTaskIdSchema,
  HostApiContracts,
  OutboundIntentIdSchema,
  EXTENSION_COMMAND_PROFILES,
  ExtensionIdSchema,
  ExtensionCommandProfileIdSchema,
  HostUiPageInstanceIdSchema,
  type AgentId,
  type ChannelId,
  type ConnectionId,
  type DshPluginPackageId,
  type ExtensionId,
  type ExtensionRevisionId,
} from '@nekro-nxt/contracts'
import type { AgentRevisionContent } from '@nekro-nxt/core'
import { AssetService, CoreService } from '@nekro-nxt/core'
import {
  AuthoringArtifactStore,
  DynamicAuthoringService,
  configSecretReferences,
  ExtensionBuilder,
  ExtensionLifecycleCoordinator,
  ExtensionService,
  ExtensionSourceStore,
  hostUiPermissionDigest,
  layerConfigSchema,
  type Revision,
} from '@nekro-nxt/extension-runtime'
import {
  ChannelHistoryPurgeBlockedError,
  completeDshSessionStoragePreparation,
  openMigratedCoreDatabase,
  prepareDshSessionStorage,
  SqliteCoreRepository,
  SqliteHostSecurityRepository,
  type ChannelHistoryPurgePreview,
  type CoreDatabase,
  type DshSessionStoragePreparation,
} from '@nekro-nxt/storage-sqlite'
import { randomUUID } from 'node:crypto'
import {
  ChannelHistoryPurgeRefusedError,
  HISTORY_PURGE_PREPARED_GRACE_MS,
  type ChannelHistoryPurgeOutcome,
  type ChannelHistoryPurgeView,
} from './channel-history-purge.js'
import { mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { monotonicFactory } from 'ulid'
import { createProductionAdapterTransport } from './adapter-transport.js'
import { AuthoringApplicationService } from './authoring-application.js'
import { ConnectionApplicationService } from './connection-application.js'
import { LocalCredentialStore } from './credentials.js'
import { redactInboundEvent } from './credential-redaction.js'
import { SecretRegistry } from './secret-registry.js'
import { CredentialLibrary, namedCredentialId } from './credentials-library.js'
import { CredentialRequests } from './credential-requests.js'
import { ModelProviderAccess, openModelOptions } from './model-provider-access.js'
import { GitBash } from './git-bash.js'
import { downloadMirror } from './product-updates.js'
import { GithubCli } from './github-cli.js'
import { createGithubPlatform } from './linked-accounts/github.js'
import { commandAccountsOf, LinkedAccountLibrary } from './linked-accounts/library.js'
import { LinkedAccountPlatforms } from './linked-accounts/platform.js'
import { CandidateVerifier } from './candidate-verifier.js'
import { VerificationBrowser } from './verification-browser.js'
import { DshPluginPackageInstaller } from './dsh-plugin-installer.js'
import type { PersistentAdapterPort } from './persistent-extension-mounts.js'
import { verifyImportedExtensionRevision } from './imported-extension-verifier.js'
import { AuthoringTestConfig } from './authoring-test-config.js'
import { createExtensionEgress } from './extension-egress.js'
import { ExtensionInboundHookGate } from './extension-inbound-hooks.js'
import { voiceTranscriptionAnnotator } from './voice-transcription.js'
import { ExtensionJobScheduler, scheduledJob, sqliteNxtJobs, syncDeclaredJobs } from './extension-jobs.js'
import { ScheduledTasks, type JobFireOutcome } from './scheduled-tasks.js'
import { CodeRunNode } from './code-run-node.js'
import { McpStatusRegistry } from './mcp-servers.js'
import {
  createNxtProductBackends,
  memoryNxtJobs,
  messagePartsText,
  memoryNxtStorage,
  previewPlatformResult,
  sqliteNxtStorage,
  type NxtProductFacts,
} from './extension-host-backends.js'
import { turnTriggerOf } from './turn-trigger.js'
import { memoryIndexEngine, sqliteIndexEngine } from './extension-index.js'
import { RetrievalRuntime } from './retrieval-runtime.js'
import {
  AddonRegistry,
  browserAddon,
  gitBashAddon,
  githubCliAddon,
  mediaAddon,
  nodeAddon,
  retrievalAddon,
  speechAddon,
  syncProgramEnvironment,
} from './addons.js'
import { CommandProfiles } from './command-profiles.js'
import { dataRootCommandConfinement } from './command-confinement.js'
import { ConfinedProgramRunner, createProgramSandbox } from './confined-program.js'
import { ExtensionFileStore } from './extension-files.js'
import { MediaFfmpeg } from './media-ffmpeg.js'
import { MediaToolkit } from './media-toolkit.js'
import { SpeechCloud } from './speech-cloud.js'
import { LocalSpeech } from './speech-local.js'
import { SpeechService } from './speech-service.js'
import {
  ExtensionLibrary,
  memoryLibraryRegistry,
  sqliteLibraryRegistry,
  type LibraryRegistry,
} from './extension-library.js'
import type { NxtPlatformResult } from '@nekro-nxt/extension-sdk'
import { createNxtHostService, type NxtServiceBackends } from './extension-host-service.js'
import { ChannelExtensionRuntimeHost, createChannelAsset, DshHostRuntime, type DshHostRuntimeOptions } from './index.js'
import { NotificationService, type WebPushSender } from './notifications.js'
import { AccessSettings } from './access-settings.js'
import { CommunityService } from './community.js'
import { communityDocs, type CommunityDocsPort } from './community-docs-tools.js'
import { ExtensionActionService } from './extension-governance/actions.js'
import { commandPrefix, ExtensionCommandPort, waitingRunCommands } from './extension-governance/commands.js'
import { ExtensionGovernanceTools } from './extension-governance/tool-port.js'
import { ExtensionConfigService } from './extension-governance/config-service.js'
import { AdministratorService } from './extension-governance/administrators.js'
import { CommunitySyncService } from './extension-governance/community-sync.js'
import { ExtensionDataService } from './extension-governance/data-service.js'
import { ExtensionRequestService } from './extension-governance/requests.js'
import { createMigrationStorage } from './extension-data-migration.js'
import { commandBotMember } from './commands/bot-member.js'
import { CommunityFeedbackService } from './community-feedback.js'
import { runtimeFeedbackSources, type FeedbackEnvironment } from './feedback-runtime.js'
import { channelMemberRelations } from './channel-member-relations.js'
import { ChannelPrompts } from './channel-prompts.js'
import { messageGapMs, readMessagePacing } from './message-pacing.js'
import { readExtensionDownloadLimit } from './extension-download-settings.js'
import { readCompactionSettings } from './compaction-settings.js'
import { readModelFallbackSettings } from './model-fallback-settings.js'
import { readSubConversationRetention } from './sub-conversation-settings.js'
import type { HostRestart, HostRestartRequester } from './host-restart.js'

/** How often ended sub-conversations past their retention are removed. */
const SUB_CONVERSATION_SWEEP_MS = 60 * 60 * 1000
export type { ConnectionTestResult } from './connection-application.js'
/**
 * Single source of truth for the NekroNxt Server main assembly. Extracts the
 * inline composition previously duplicated across tests into one reusable
 * entry that owns every service the domain API drives. Assembly order mirrors
 * the M1–M5 vertical-slice tests; disposal waits for resources to settle in
 * reverse order (docs/06).
 */
/** Due-job handlers decide quickly; a slow one wakes the agent as if it had no handler. */
const JOB_HANDLER_TIMEOUT_MS = 15_000
const JOB_NOTE_MAX_CHARS = 2000

/** Paused creation tasks nobody continued for this long are archived. */
const AUTHORING_PAUSE_ARCHIVE_MS = 30 * 24 * 60 * 60 * 1000
/** Community reviews take minutes; the agent hears the result within a few minutes of it settling. */
const EXTENSION_REVIEW_POLL_MS = 3 * 60 * 1000

export interface NekroRuntimeOptions {
  readonly launchAntigravity?: AcpLaunch
  readonly logs?: HostLogService
  readonly feedbackEnvironment?: FeedbackEnvironment
  /** Production startup keeps inbound facts durable while migration and recovery settle. */
  readonly deferAdmission?: boolean
  /** Core domain SQLite file path (opened + migrated). */
  readonly coreDatabasePath: string
  /** DSH Session SQLite file path (host-owned). */
  readonly sessionDatabasePath: string
  /** Asset blob content-addressed storage root. */
  readonly assetRoot: string
  /** Local Extension source Revision root. */
  readonly extensionDataRoot: string
  /** Extension build-artifact cache root. */
  readonly extensionCacheRoot: string
  /** Managed DSH package installation root. Defaults to `<data>/dsh`. */
  readonly dshPluginRoot?: string
  /** Host-owned private credential directory; secrets never enter Core records. */
  readonly credentialRoot?: string
  /** DSH-owned model settings and credential documents. */
  readonly llmSettingsPath?: string
  readonly llmCredentialPath?: string
  /** Absolute workspace root for explicitly granted development capabilities. */
  readonly developmentWorkspaceRoot?: string
  /** Inject a real or test LLM adapter into the DSH Host. */
  readonly configureLlm?: (context: Context) => Promise<void> | void
  /** Idle rollover threshold in ms; default 6h, `false` disables. */
  readonly idleRolloverMs?: number | false
  readonly now?: () => number
  readonly nextUlid?: () => string
  readonly notifications?: { readonly fetch?: typeof fetch; readonly webPush?: WebPushSender }
  /** NekroNXT 社区地址（默认正式社区）与测试用 fetch。 */
  readonly community?: { readonly url?: string | undefined; readonly fetch?: typeof fetch }
  /** Replaced by an offline Fake for tests and AI validation; production uses fetch/ws. */
  readonly adapterTransport?: AdapterTransportService
  /** Overrides first-party Adapter composition for isolated tests and custom hosts. */
  readonly adapterContributions?: readonly AdapterHostContributionV2[]
}

/** One deliberate entity registry the domain API reads for its authoritative projection. */
export interface AgentEntity {
  readonly agentId: AgentId
  readonly channelId: ChannelId
  readonly connectionId: ConnectionId
  readonly revisionId: string
  readonly createdAt: number
}

/** `<root>/<agentId>`; rejects ids that could escape the root. */
export const agentWorkspacePath = (root: string, agentId: AgentId): string => {
  if (agentId === '.' || agentId === '..' || /[\\/]/u.test(agentId)) throw new Error(`无效的智能体 ID：${agentId}`)
  return path.join(root, agentId)
}

/** Stored hook decision in the Channel Runtime shape. */
const inboundDecision = (record: InboundHookDecisionRecord): InboundHookDecision => ({
  trigger: record.trigger,
  hidden: record.hidden,
  ...(record.annotation === null ? {} : { annotation: record.annotation }),
  ...(record.hostAnnotations === null || record.hostAnnotations === undefined || record.hostAnnotations.length === 0
    ? {}
    : { hostAnnotations: record.hostAnnotations }),
})

export class NekroRuntime {
  readonly #unsubscribeLogFacts: (() => void) | undefined
  readonly logs: HostLogService | undefined
  readonly feedback: CommunityFeedbackService
  upgradeBackupId: string | undefined
  readonly repository: SqliteCoreRepository
  readonly compatibility: RuntimeCompatibilityRegistry
  readonly hostSecurity: SqliteHostSecurityRepository
  readonly assetService: AssetService
  readonly core: CoreService
  readonly authoring: AuthoringApplicationService
  readonly host: DshHostRuntime
  readonly channels: ChannelRuntime
  readonly sessions: SessionRouter
  readonly commands: CommandService
  readonly internalConnectionId: ConnectionId
  /** Parent of every agent workspace (`<root>/<agentId>/`). */
  readonly workspaceRoot: string
  /** Directory of the Core database: the Host's data root. */
  readonly dataRoot: string
  readonly extensionService: ExtensionService
  /** Install, enable, switch and remove Extensions (one host instance plus agent attachments each). */
  readonly extensions: ExtensionLifecycleCoordinator
  /** Data versions, copies, migrations and data packages of installed extensions. */
  readonly extensionData: ExtensionDataService
  /** Which community release each local version is, and what the newest public release means here. */
  readonly communitySync: CommunitySyncService
  /** Lifecycle actions shared by the workshop, `/ext` commands and agent tools. */
  readonly extensionActions: ExtensionActionService
  /** Requests administrators confirm, and the record of what agents did on their own. */
  readonly extensionRequests: ExtensionRequestService
  /** Instance administrators: the console plus listed platform accounts. */
  readonly administrators: AdministratorService
  /** Set by the Host routes so request changes reach the Web. */
  publishExtensionRequestChange: (() => void) | undefined
  /** Restarting the service (#123); set by the executable host once it listens, absent in embedded and test hosts. */
  hostRestart: HostRestart | undefined
  /** Configuration writes of every source and their history. */
  readonly extensionConfig: ExtensionConfigService
  /** Set by the Host routes so configuration written outside a request reaches the Web. */
  publishExtensionsChange: (() => void) | undefined
  readonly credentials: LocalCredentialStore
  readonly notifications: NotificationService
  readonly community: CommunityService
  readonly dshPluginInstaller: DshPluginPackageInstaller
  readonly sessionStoragePreparation: DshSessionStoragePreparation
  readonly sessionStorageRetirement: DshSessionStorageRetirementReport | undefined
  readonly #database: CoreDatabase
  readonly #now: () => number
  readonly connections: ConnectionApplicationService
  readonly adapters: AdapterRegistry
  readonly #jobScheduler: ExtensionJobScheduler
  readonly scheduledTasks: ScheduledTasks
  readonly channelPrompts: ChannelPrompts
  readonly mcpStatus: McpStatusRegistry
  /** The agent's outbound processors: every agent message passes them before sending and after delivery. */
  readonly outbound: ExtensionOutboundProcessor
  /** Work files of installed extensions; host services that run programs read and create them by `fileId`. */
  readonly extensionFiles: ExtensionFileStore
  readonly #previewFiles: ExtensionFileStore
  readonly authoringTestConfig: AuthoringTestConfig
  readonly codeRunNode: CodeRunNode
  readonly githubCli: GithubCli
  readonly verificationBrowser: VerificationBrowser
  #verificationOrigin: string | undefined
  #candidateVerifier: CandidateVerifier | undefined
  #subConversationChanges = new Set<() => void>()
  #subConversationSweep: ReturnType<typeof setInterval> | undefined
  /** Named credentials. */
  readonly credentialLibrary: CredentialLibrary
  /** Linked third-party accounts, granted to agents' commands per agent. */
  readonly linkedAccounts: LinkedAccountLibrary
  /** Credentials agents asked for that nobody has added yet. */
  readonly credentialRequests: CredentialRequests
  /** Which model providers agents and extensions may call through the host. */
  readonly modelProviderAccess: ModelProviderAccess
  readonly retrieval: RetrievalRuntime
  readonly addons: AddonRegistry
  /** Speech to text with the provider the `speech` add-on uses. */
  readonly speech: SpeechService
  readonly speechCloud: SpeechCloud
  readonly #localSpeech: LocalSpeech
  /** Host-side media processing on the `media` add-on (附加功能 F8). */
  readonly media: MediaToolkit
  /** Programs of the add-ons run by their command profiles (附加功能 F7). */
  readonly commandProfiles: CommandProfiles
  readonly #disposePrograms: () => Promise<void>
  readonly #hostClientDiagnostics = new Map<
    ExtensionId,
    {
      readonly revisionId: ExtensionRevisionId
      readonly status: 'loaded' | 'failed'
      readonly message?: string
      readonly observedAt: number
    }
  >()
  readonly #agents = new Map<AgentId, AgentEntity>()
  #commandGovernance: ExtensionCommandPort | undefined
  readonly #unsubscribeDynamicApproval: () => void
  #started = false
  #reviewWatch: ReturnType<typeof setInterval> | undefined
  #disposed = false
  #disposePromise: Promise<void> | undefined

  private constructor(input: {
    readonly logs?: HostLogService
    readonly feedbackEnvironment?: FeedbackEnvironment | undefined
    readonly database: CoreDatabase
    readonly deferCommandExecution: boolean
    readonly compatibility: RuntimeCompatibilityRegistry
    readonly repository: SqliteCoreRepository
    readonly hostSecurity: SqliteHostSecurityRepository
    readonly assetService: AssetService
    readonly core: CoreService
    readonly host: DshHostRuntime
    readonly channels: ChannelRuntime
    readonly sessions: SessionRouter
    readonly internalConnectionId: ConnectionId
    readonly workspaceRoot: string
    readonly dataRoot: string
    readonly extensionService: ExtensionService
    readonly extensionBuilder: ExtensionBuilder
    readonly adapterPort: { current?: PersistentAdapterPort }
    readonly credentials: LocalCredentialStore
    readonly notifications: NotificationService
    readonly community: CommunityService
    readonly dshPluginInstaller: DshPluginPackageInstaller
    readonly unsubscribeDynamicApproval: () => void
    readonly sessionStoragePreparation: DshSessionStoragePreparation
    readonly sessionStorageRetirement?: DshSessionStorageRetirementReport
    readonly now: () => number
    readonly adapters: AdapterRegistry
    readonly jobScheduler: ExtensionJobScheduler
    readonly scheduledTasks: ScheduledTasks
    readonly channelPrompts: ChannelPrompts
    readonly mcpStatus: McpStatusRegistry
    readonly outbound: ExtensionOutboundProcessor
    readonly extensionFiles: ExtensionFileStore
    readonly previewFiles: ExtensionFileStore
    readonly authoringTestConfig: AuthoringTestConfig
    readonly codeRunNode: CodeRunNode
    readonly githubCli: GithubCli
    readonly verificationBrowser: VerificationBrowser
    readonly credentialLibrary: CredentialLibrary
    readonly linkedAccounts: LinkedAccountLibrary
    readonly credentialRequests: CredentialRequests
    readonly modelProviderAccess: ModelProviderAccess
    readonly retrieval: RetrievalRuntime
    readonly addons: AddonRegistry
    readonly speech: SpeechService
    readonly speechCloud: SpeechCloud
    readonly localSpeech: LocalSpeech
    readonly media: MediaToolkit
    readonly commandProfiles: CommandProfiles
    readonly disposePrograms: () => Promise<void>
    readonly adapterHandles: readonly RegisteredAdapterHandle[]
    readonly adapterRuntimes: Map<ConnectionId, AdapterConnectionRuntime>
    readonly adapterTransport: AdapterTransportService
  }) {
    this.logs = input.logs
    this.#database = input.database
    this.repository = input.repository
    this.hostSecurity = input.hostSecurity
    this.assetService = input.assetService
    this.core = input.core
    this.host = input.host
    this.authoring = new AuthoringApplicationService(this)
    this.channels = input.channels
    this.sessions = input.sessions
    this.commands = new CommandService({
      deferExecution: input.deferCommandExecution,
      repository: this.repository,
      core: this.core,
      channels: () => this.channels,
      ...(input.logs === undefined
        ? {}
        : {
            observer: commandLogObserver(input.logs, (channelId) => this.repository.getChannel(channelId)?.displayName),
          }),
      now: input.now,
      running: (id) => this.sessions.sessionStatus(id) === 'running',
      extensions: (agentId) => this.#extensionCommands(agentId),
      governance: () => this.#commandGovernance,
      compactionThreshold: () => this.host,
      engine: {
        quota: () => this.sessions.quota(),
        fallback: (id) => this.host.modelFallbackOf(id)?.model,
        occupancy: (id) => this.sessions.snapshot(id)?.occupancy ?? this.host.sessionRuntimeMetrics(id)?.occupancy,
        compacting: (id) => this.host.newSessionCompactionStartedAt(id) !== undefined,
      },
      botMemberId: (event) =>
        commandBotMember(event, {
          core: this.core,
          channel: (channelId) => this.repository.getChannel(channelId),
          account: (connectionId) =>
            this.connections.adapterConnectionDiagnostic(connectionId)?.accountReference ??
            this.repository.getConnection(connectionId)?.accountKey,
        }),
    })
    if (input.logs) {
      const observed = new Map<string, string>()
      this.#unsubscribeLogFacts = this.channels.subscribeFacts((fact) => {
        if (fact.kind !== 'outbound') return
        try {
          const { intent, deliveries } = this.repository.getOutbound(OutboundIntentIdSchema.parse(fact.sourceId))
          const delivered = deliveries.filter((delivery) => delivery.state === 'sent').length
          const signature = `${intent.state}:${delivered}`
          if (observed.get(intent.id) === signature) return
          if (observed.size >= 1000) observed.delete(observed.keys().next().value!)
          observed.set(intent.id, signature)
          const admin = isAdminConsoleOutbound(intent.sourceTurnId)
          const agentId =
            admin || intent.agentRevisionId === undefined
              ? undefined
              : this.repository.getAgentRevision(intent.agentRevisionId)?.agentId
          const channel = this.core.getChannel(fact.channelId)
          const connectionId = channel?.connectionId
          const summary = {
            planned: '消息已排队',
            sending: '正在发送消息',
            sent: '消息已送达',
            'partially-sent': '消息部分送达',
            failed: '消息发送失败',
            unknown: '消息是否送达尚未确认',
          } as const
          const failures = deliveries.flatMap(({ sequence, receipt }) => {
            if (receipt?.status === 'failed') return [{ sequence, ...receipt.failure, diagnostic: receipt.diagnostic }]
            if (receipt?.status === 'unknown')
              return [{ sequence, kind: 'unknown', message: receipt.message, diagnostic: receipt.diagnostic }]
            return []
          })
          const reason = failures[0]?.message
          const target = channel?.displayName ?? '频道'
          input.logs!.write({
            level:
              intent.state === 'failed'
                ? 'error'
                : intent.state === 'unknown' || intent.state === 'partially-sent'
                  ? 'warn'
                  : 'debug',
            message: `${target} · ${summary[intent.state]}（${delivered}/${deliveries.length} 条已送达）${reason ? `：${reason}` : ''}`,
            source: { kind: 'system', id: 'delivery', name: '消息投递' },
            scope: {
              channelId: fact.channelId,
              episodeId: intent.episodeId,
              operationId: intent.id,
              ...(agentId ? { agentId } : {}),
              ...(connectionId ? { connectionId } : {}),
            },
            details: {
              actor: admin ? 'admin' : intent.commandExecutionId === undefined ? 'agent' : 'command',
              state: intent.state,
              delivered,
              total: deliveries.length,
              failures: failures.slice(0, 20),
            },
          })
        } catch {
          /* A diagnostic observer must not change delivery outcomes. */
        }
      })
    }
    this.internalConnectionId = input.internalConnectionId
    this.workspaceRoot = input.workspaceRoot
    this.dataRoot = input.dataRoot
    this.extensionService = input.extensionService
    this.credentials = input.credentials
    this.notifications = input.notifications
    this.community = input.community
    this.dshPluginInstaller = input.dshPluginInstaller
    this.#unsubscribeDynamicApproval = input.unsubscribeDynamicApproval
    this.compatibility = input.compatibility
    this.sessionStoragePreparation = input.sessionStoragePreparation
    this.sessionStorageRetirement = input.sessionStorageRetirement
    this.#now = input.now
    this.adapters = input.adapters
    this.#jobScheduler = input.jobScheduler
    this.scheduledTasks = input.scheduledTasks
    this.codeRunNode = input.codeRunNode
    this.githubCli = input.githubCli
    this.verificationBrowser = input.verificationBrowser
    this.credentialLibrary = input.credentialLibrary
    this.linkedAccounts = input.linkedAccounts
    this.credentialRequests = input.credentialRequests
    this.modelProviderAccess = input.modelProviderAccess
    this.retrieval = input.retrieval
    this.addons = input.addons
    this.speech = input.speech
    this.speechCloud = input.speechCloud
    this.#localSpeech = input.localSpeech
    this.media = input.media
    this.commandProfiles = input.commandProfiles
    this.#disposePrograms = input.disposePrograms
    this.channelPrompts = input.channelPrompts
    this.mcpStatus = input.mcpStatus
    this.outbound = input.outbound
    this.extensionFiles = input.extensionFiles
    this.#previewFiles = input.previewFiles
    this.authoringTestConfig = input.authoringTestConfig
    this.feedback = new CommunityFeedbackService(
      this.repository,
      this.community,
      runtimeFeedbackSources(this, input.feedbackEnvironment ?? { hostKind: 'server', releaseId: 'development' }),
      input.now,
    )
    this.connections = new ConnectionApplicationService(
      this,
      input.now,
      input.adapterRuntimes,
      input.adapterTransport,
      input.adapterHandles,
      () => ({ started: this.#started, disposed: this.#disposed }),
    )
    input.adapterPort.current = {
      register: (owner, contribution) => this.registerAdapter(owner, contribution),
      mountConnections: (adapterKey) => this.mountAdapterConnections(adapterKey),
    }
    this.extensionData = new ExtensionDataService({
      repository: this.repository,
      assets: this.assetService,
      now: this.#now,
    })
    this.administrators = new AdministratorService({
      repository: this.repository,
      now: this.#now,
      connectionName: (connectionId) => {
        const connection = this.repository.getConnection(connectionId)
        return (
          connection?.alias ?? this.adapters.get(connection?.adapterKey ?? '')?.descriptor.displayName ?? '平台连接'
        )
      },
    })
    this.publishExtensionRequestChange = undefined
    this.hostRestart = undefined
    this.publishExtensionsChange = undefined
    this.extensions = new ExtensionLifecycleCoordinator(
      this.repository,
      this.extensionService,
      input.extensionBuilder,
      new ChannelExtensionRuntimeHost(this.channels, this.host, {
        waitUntilSafe: async (adapterKey) => {
          await this.connections.waitUntilSafe(adapterKey)
        },
        assertKeyAvailable: (adapterKey, extensionId) => {
          const registered = this.adapters.get(adapterKey)
          const owned = this.adapters.getByOwner(`extension:${extensionId}`)
          if (registered && registered !== owned) throw new Error(`Adapter key already registered: ${adapterKey}`)
          return Promise.resolve()
        },
      }),
      { now: this.#now, compatibility: this.compatibility, data: this.extensionData },
    )
    this.communitySync = new CommunitySyncService({
      repository: this.repository,
      community: this.community,
      lineage: this.extensionService,
      now: this.#now,
    })
    this.extensionActions = new ExtensionActionService(this)
    this.extensionRequests = new ExtensionRequestService(this, this.#now)
    this.extensionConfig = new ExtensionConfigService(this, this.#now)
    this.#commandGovernance = new ExtensionCommandPort(this)
  }

  #extensionCommands(agentId: AgentId): readonly RegisteredCommand[] {
    const activations = this.repository.listActivations(agentId)
    const revisions = new Map(activations.map((activation) => [activation.extensionId, activation.extensionRevisionId]))
    const commands = new Map<string, RegisteredCommand>()
    for (const command of this.host.commandHandlers(agentId)) {
      if (revisions.get(command.revision.extensionId) !== command.revision.id) continue
      const fullName = `${command.revision.extensionId}:${command.definition.name}`
      commands.set(fullName, {
        definition: command.definition,
        invoke: command.invoke,
        fullName,
        source: this.repository.getExtension(command.revision.extensionId)?.displayName ?? command.revision.extensionId,
        extensionRevisionId: command.revision.id,
      })
    }
    // Committed activations retain command identity while safe-gap waiting, detaching or restoring.
    // Only a live attachment supplies an invocable handler; disabling removes the activation.
    for (const activation of activations) {
      const revision = this.repository.getExtensionRevision(activation.extensionRevisionId)
      const manifest = revision === undefined ? undefined : this.extensionService.revisionManifest(revision)
      for (const contribution of manifest?.contributions ?? []) {
        if (contribution.kind !== 'command') continue
        const fullName = `${activation.extensionId}:${contribution.name}`
        if (commands.has(fullName)) continue
        const unavailableReason = '命令所属扩展暂时不可用，请稍后重试。'
        commands.set(fullName, {
          definition: CommandDefinitionSchema.strip().parse(contribution),
          fullName,
          source: this.repository.getExtension(activation.extensionId)?.displayName ?? activation.extensionId,
          extensionRevisionId: activation.extensionRevisionId,
          unavailableReason,
          invoke: () => {
            throw new Error(unavailableReason)
          },
        })
      }
    }
    return [...commands.values()]
  }

  static async create(options: NekroRuntimeOptions): Promise<NekroRuntime> {
    const now = options.now ?? Date.now
    const nextUlid = options.nextUlid ?? monotonicFactory()

    const database = await openMigratedCoreDatabase(options.coreDatabasePath)
    const repository = new SqliteCoreRepository(database, (revision) => providerRemoval.assertReference(revision))
    const providerRemoval = new LlmProviderRemovalCoordinator(repository)
    const hostSecurity = new SqliteHostSecurityRepository(database)
    try {
      const sessionStoragePreparation = await prepareDshSessionStorage({
        databasePath: options.sessionDatabasePath,
        now: () => new Date(now()),
      })
      const sessionStorageRetirement =
        sessionStoragePreparation.kind === 'archived'
          ? repository.retireDshSessionEpisodes({ migrationId: sessionStoragePreparation.migrationId, closedAt: now() })
          : undefined
      if (sessionStoragePreparation.kind === 'archived') {
        await completeDshSessionStoragePreparation(options.sessionDatabasePath, sessionStoragePreparation.migrationId)
      }
      const dataRootMoveRollover = await prepareDataRootMoveRollover({
        dataRoot: path.dirname(options.coreDatabasePath),
        store: {
          getSystemSetting: (key) => repository.getSystemSetting(key),
          putSystemSetting: (key, value, revision, updatedAt) =>
            repository.putSystemSetting(key, value, revision, updatedAt),
          listRecoverableEpisodes: () => repository.listRecoverableEpisodes(),
        },
        now,
      })
      const assetService = new AssetService(repository, options.assetRoot)
      const authoringWorkspaceRoot =
        options.developmentWorkspaceRoot ?? path.join(path.dirname(options.coreDatabasePath), 'workspaces')
      await mkdir(authoringWorkspaceRoot, { recursive: true, mode: 0o700 })
      const authoringService = new DynamicAuthoringService(
        repository,
        new AuthoringArtifactStore(authoringWorkspaceRoot),
        { now, nextUlid },
      )
      // Logs and model-facing redaction read the same registry, so one registration hides a value everywhere.
      const secrets = options.logs?.secrets ?? new SecretRegistry()
      const credentialRoot = options.credentialRoot ?? path.join(path.dirname(options.coreDatabasePath), 'credentials')
      const credentials = new LocalCredentialStore(credentialRoot, {
        onUse: (value: string) => secrets.register(value),
      })
      await credentials.preload()
      const authoringTestConfig = new AuthoringTestConfig({
        getTask: (taskId) => repository.getAuthoringTask(taskId),
        listTasks: (agentId) => repository.listAuthoringTasks(agentId),
        listAttempts: (taskId) => repository.listAuthoringAttempts(taskId),
        snapshotForAttempt: (attempt) => authoringService.snapshotForAttempt(attempt),
        getSetting: (key) => repository.getSystemSetting(key),
        putSetting: (key, value, expectedRevision, updatedAt) => {
          repository.putSystemSetting(key, value, expectedRevision, updatedAt)
        },
        credentials,
        now,
      })
      const core = new CoreService(repository, { now, nextUlid })
      const adapters = new AdapterRegistry()
      const adapterHandles = (options.adapterContributions ?? BUILTIN_ADAPTER_CONTRIBUTIONS).map(
        (contribution, index) => adapters.register(`builtin:${index}`, contribution),
      )
      const dshPluginInstaller = new DshPluginPackageInstaller(
        repository,
        options.dshPluginRoot ?? path.join(path.dirname(options.coreDatabasePath), 'dsh'),
        { now, nextUlid },
      )
      await dshPluginInstaller.initialize()
      for (const contribution of adapters.list()) {
        if (contribution.descriptor.provisioning !== 'system-singleton') continue
        const existing = core.listConnectionsByAdapter(contribution.descriptor.key)
        if (existing.length > 1) {
          throw new Error(`System-singleton Adapter has multiple Connections: ${contribution.descriptor.key}`)
        }
        if (existing.length === 0) core.createConnection({ adapterKey: contribution.descriptor.key, config: {} })
      }
      const internalConnections = core.listConnections().filter((connection) => {
        const descriptor = adapters.get(connection.adapterKey)?.descriptor
        return descriptor?.provisioning === 'system-singleton' && descriptor.channelKinds.includes('internal')
      })
      if (internalConnections.length !== 1) {
        throw new Error('Host requires exactly one system-singleton Adapter that provides internal Channels.')
      }
      const internalConnectionId = internalConnections[0]!.id
      const adapterRuntimes = new Map<ConnectionId, AdapterConnectionRuntime>()

      // Adapter inbound and Channel Runtime delivery reference each other lazily.
      const settled: { current?: ChannelRuntime } = {}
      const hostReference: { current?: DshHostRuntime } = {}
      const outboundReference: { current?: ExtensionOutboundProcessor } = {}
      const memberRelations = channelMemberRelations(core, repository, now)
      const memberPlatformUserId = (memberId: ChannelMemberId): string | undefined => {
        const channelId = repository.getChannelMember(memberId)?.channelId
        const channel = channelId === undefined ? undefined : repository.getChannel(channelId)
        return channel === undefined
          ? undefined
          : core.resolveChannelMemberIdentity(channel.connectionId, channel.id, memberId)?.platformUserId
      }
      const channelPrompts = new ChannelPrompts(repository, now)
      // The library is prepared below, before any extension or command runs; facts reach it lazily.
      const credentialPort: { current?: CredentialLibrary } = {}
      // Created with the extension service below; Manifests are only read once extensions run.
      const extensionServicePort: { current?: ExtensionService } = {}
      const providerAccess = new ModelProviderAccess(repository, now)
      const nxtFacts: NxtProductFacts = {
        history: repository,
        getConnectionName: (connectionId) => {
          const connection = repository.getConnection(ConnectionIdSchema.parse(connectionId))
          return connection === undefined
            ? undefined
            : (connection.alias ?? adapters.get(connection.adapterKey)?.descriptor.displayName)
        },
        getAgentName: (agentId) =>
          repository.getAgent(AgentIdSchema.parse(agentId))?.revision.displayName ?? '未命名智能体',
        createAsset: async (channelId, input) => {
          const asset = await createChannelAsset({
            channelId,
            encoding: input.base64 === undefined ? 'utf8' : 'base64',
            content: input.base64 ?? input.text ?? '',
            assets: repository,
            assetService,
            grantedAt: now(),
          })
          return { assetId: asset.assetId, byteSize: asset.byteSize, mediaType: asset.mediaType }
        },
        resolveCredential: (reference) => credentials.resolve(reference),
        namedCredential: (use) => {
          const library = credentialPort.current
          if (library === undefined) return undefined
          const usable = library.usable(use.id, use.agentId, use.purpose)
          if (usable === undefined) return undefined
          if ('denied' in usable) {
            const extension = ExtensionIdSchema.safeParse(use.extensionId)
            options.logs?.write({
              level: 'warn',
              message: usable.message,
              source: extension.success
                ? {
                    kind: 'extension',
                    id: extension.data,
                    name: repository.getExtension(extension.data)?.displayName ?? '扩展',
                  }
                : { kind: 'system', id: 'credentials', name: '凭据' },
              scope: {
                ...(use.agentId === undefined ? {} : { agentId: use.agentId }),
                ...(use.channelId === undefined ? {} : { channelId: use.channelId }),
                ...(extension.success ? { extensionId: extension.data } : {}),
              },
            })
            return { denied: usable.denied, name: usable.name }
          }
          library.recordUse({
            credentialId: use.id,
            agentId: use.agentId,
            channelId: use.channelId,
            consumerKind: use.consumerKind,
            consumerId: use.extensionId,
            targetHost: use.targetHost,
          })
          return { value: usable.value, usage: usable.record.usage, domains: usable.record.domains }
        },
        findCredential: (reference) => credentialPort.current?.find(reference)?.id,
        members: memberRelations,
        accountPlatformUserId: (connectionId) =>
          core.connectionAccountPlatformUserId(ConnectionIdSchema.parse(connectionId)),
        memberPlatformUserId,
        turnTrigger: (binding) => {
          const parsed = EpisodeIdSchema.safeParse(binding.episodeId?.())
          const episode = parsed.success ? repository.getEpisode(parsed.data) : undefined
          return parsed.success && episode?.agentId === binding.agentId && episode.channelId === binding.channelId
            ? turnTriggerOf(
                {
                  repository,
                  internalConnectionId,
                  isAdministrator: (connectionId, platformUserId) =>
                    repository.isInstanceAdministrator(connectionId, platformUserId),
                  platformUserId: (connectionId, channelId, memberId) =>
                    core.resolveChannelMemberIdentity(connectionId, channelId, memberId)?.platformUserId,
                },
                parsed.data,
                sessions.turnTrigger(binding.sessionId),
              )
            : undefined
        },
      }
      const nxtFetch: NxtServiceBackends['fetch'] = (policy, url, init, secrets, limits) =>
        createExtensionEgress({ policy, ...(limits === undefined ? {} : { maxResponseBytes: limits.maxBytes }) }).fetch(
          url,
          init,
          secrets,
        )
      const nxtDownload: NxtServiceBackends['download'] = (policy, url, init, secrets, target) =>
        createExtensionEgress({ policy }).download(url, init, secrets, target)
      const nxtDownloadLimit = () => readExtensionDownloadLimit({ get: (key) => repository.getSystemSetting(key) })
      // The model runtime lives in the DSH Host created below; extension calls only happen after it exists.
      const nxtComplete: NxtServiceBackends['complete'] = (binding, request, maxOutputTokens) => {
        if (!hostReference.current) return Promise.reject(new Error('DSH Host is not ready.'))
        return hostReference.current.completeForExtension({
          agentId: AgentIdSchema.parse(binding.agentId),
          extensionName: binding.displayName,
          request,
          maxOutputTokens,
        })
      }
      const nxtModels: NxtServiceBackends['models'] = {
        list: async () => {
          const host = hostReference.current
          return host === undefined ? [] : openModelOptions(host, providerAccess)
        },
        complete: (binding, request, maxOutputTokens) => {
          if (!hostReference.current) return Promise.reject(new Error('DSH Host is not ready.'))
          return hostReference.current.completeWithHostModel({
            extensionName: binding.displayName,
            provider: request.provider,
            model: request.modelId,
            ...(request.system === undefined ? {} : { system: request.system }),
            messages: request.messages,
            maxOutputTokens,
          })
        },
      }
      const retrieval = new RetrievalRuntime({
        root: path.join(path.dirname(options.coreDatabasePath), 'runtimes'),
        index: repository.extensionIndex,
        settings: {
          get: (key) => repository.getSystemSetting(key),
          put: (key, value, expectedRevision) => repository.putSystemSetting(key, value, expectedRevision, now()),
        },
      })
      await retrieval.start()
      const extensionIndex = sqliteIndexEngine(repository.extensionIndex, retrieval, now)
      // `extension-files/` is rebuildable: temporary files expire within a day and cached ones can be made again.
      const extensionFilesRoot = path.join(path.dirname(options.coreDatabasePath), 'extension-files')
      const assetBlobPath = (contentDigest: string) => assetService.blobPath({ contentDigest })
      const extensionFiles = new ExtensionFileStore({
        root: path.join(extensionFilesRoot, 'extensions'),
        blobPath: assetBlobPath,
        now,
      })
      await extensionFiles.start()
      // Dynamic runs keep their files apart from installed extensions and start empty each time.
      await rm(path.join(extensionFilesRoot, 'preview'), { recursive: true, force: true })
      const previewFiles = new ExtensionFileStore({
        root: path.join(extensionFilesRoot, 'preview'),
        blobPath: assetBlobPath,
        now,
      })
      const libraryFor = (registry: LibraryRegistry) =>
        new ExtensionLibrary({ registry, assets: repository, assetService, now })
      const platformCatalog: NxtServiceBackends['platform']['catalog'] = (channelId) => {
        const channel = repository.getChannel(ChannelIdSchema.parse(channelId))
        const connection = channel === undefined ? undefined : repository.getConnection(channel.connectionId)
        const descriptor = connection === undefined ? undefined : adapters.get(connection.adapterKey)?.descriptor
        if (channel === undefined || connection === undefined || descriptor === undefined) {
          return Promise.reject(new Error('当前频道的平台连接不可用。'))
        }
        const kind = channel.kind
        return Promise.resolve({
          adapterKey: connection.adapterKey,
          raw: descriptor.rawApi !== undefined,
          actions: (descriptor.platformActions ?? [])
            .filter((action) => kind !== 'internal' && action.channelKinds.includes(kind))
            .map(({ name, title, description, risk, parameters }) => ({
              name,
              title,
              description,
              risk,
              parameters: parseJsonValue(JSON.parse(JSON.stringify(parameters))),
            })),
        })
      }
      const activeEpisode = (binding: { readonly agentId: string; readonly channelId: string }) => {
        const episode = repository.getActiveEpisode(
          ChannelIdSchema.parse(binding.channelId),
          AgentIdSchema.parse(binding.agentId),
        )
        if (episode === undefined) throw new Error('这个频道现在没有进行中的对话，暂时不能执行平台操作。')
        if (!settled.current) throw new Error('Channel Runtime is not ready.')
        return { episode, channels: settled.current }
      }
      const platformResult = (result: { status: NxtPlatformResult['status']; message: string; value?: JsonValue }) => ({
        status: result.status,
        message: result.message,
        ...(result.value === undefined ? {} : { value: result.value }),
      })
      /**
       * Fires a due job, first asking the owning extension's due-job handler (if any) whether to wake the agent. A
       * handler that fails or times out falls back to waking it, so a broken extension cannot silence a plan.
       */
      const fireJob = async (job: ExtensionJobFiring): Promise<JobFireOutcome> => {
        const channels = settled.current
        if (channels === undefined) throw new Error('Channel Runtime is not ready.')
        const record = repository.getExtensionJob(job.jobId)
        const extensionId = record?.extensionId ?? null
        const registered =
          extensionId === null ? undefined : hostReference.current?.jobHandler(job.agentId, extensionId)
        let note: string | undefined
        if (registered !== undefined && record !== undefined) {
          const described = extensionHost.describeRevision(registered.revision)
          const channel = repository.getChannel(job.channelId)
          const nxt = createNxtHostService(
            {
              mode: 'activation',
              agentId: job.agentId,
              ownerKey: registered.revision.extensionId,
              displayName: described.displayName,
              channelId: job.channelId,
              capabilities: () => described.capabilities,
              config: () => registered.config,
              declaredSecrets: () => ({ config: described.secretKeys.agent, hostConfig: [] }),
            },
            extensionHost.activationBackends,
          )
          try {
            const decision = await Promise.race([
              Promise.resolve(
                registered.handler(
                  {
                    jobId: job.jobId,
                    label: job.label,
                    payload: job.payload,
                    scheduledAt: job.scheduledAt,
                    firedAt: job.firedAt,
                    ...(record.declaredKey === null ? {} : { declaredId: record.declaredKey }),
                    channel: {
                      id: job.channelId,
                      kind: channel?.kind ?? 'group',
                      ...(channel?.displayName === undefined ? {} : { displayName: channel.displayName }),
                    },
                  },
                  nxt,
                ),
              ),
              new Promise<never>((_resolve, reject) =>
                setTimeout(
                  () => reject(new Error('定时任务处理函数超过 15 秒未返回。')),
                  JOB_HANDLER_TIMEOUT_MS,
                ).unref(),
              ),
            ])
            if (decision?.wake === false) return 'quiet'
            if (typeof decision?.note === 'string' && decision.note.trim() !== '') {
              note = decision.note.trim().slice(0, JOB_NOTE_MAX_CHARS)
            }
          } catch (error) {
            const message = `定时任务「${job.label}」处理失败，已回退为唤醒智能体：${error instanceof Error ? error.message : String(error)}`
            if (options.logs)
              options.logs.write({
                level: 'warn',
                message,
                source: { kind: 'extension', id: registered.revision.extensionId, name: described.displayName },
                scope: {
                  extensionId: registered.revision.extensionId,
                  revisionId: registered.revision.id,
                  agentId: job.agentId,
                  channelId: job.channelId,
                  operationId: job.jobId,
                },
                details: { error, scheduledAt: job.scheduledAt, firedAt: job.firedAt, fallback: 'wake-agent' },
              })
            else console.warn(`[nekro-nxt] ${message}`)
          }
        }
        const committed = await channels.fireExtensionJob({ ...job, ...(note === undefined ? {} : { note }) })
        return committed === undefined ? 'not-delivered' : 'fired'
      }
      const scheduledTasks = new ScheduledTasks({
        repository,
        extensionActive: (agentId, extensionId) => repository.getActivation(agentId, extensionId) !== undefined,
        extensionName: (extensionId) => repository.getExtension(extensionId)?.displayName,
        agentLive: (agentId) => repository.getAgent(agentId) !== undefined,
        fire: fireJob,
        now,
        nextId: nextUlid,
      })
      const mcpStatus = new McpStatusRegistry()
      const adapterPort: { current?: PersistentAdapterPort } = {}
      const loggerFor: NxtServiceBackends['logger'] =
        options.logs === undefined
          ? undefined
          : (binding) =>
              options.logs!.logger(
                {
                  kind: binding.mode === 'dynamic' ? 'system' : 'extension',
                  id: binding.mode === 'dynamic' ? `preview:${binding.ownerKey}` : binding.ownerKey,
                  name: binding.mode === 'dynamic' ? `${binding.displayName} · 试运行` : binding.displayName,
                },
                {
                  ...(binding.agentId ? { agentId: binding.agentId } : {}),
                  ...(binding.channelId ? { channelId: binding.channelId } : {}),
                  ...(binding.mode === 'dynamic' ? {} : { extensionId: binding.ownerKey }),
                },
              )

      const runtimesRoot = path.join(path.dirname(options.coreDatabasePath), 'runtimes')
      const codeRunNode = new CodeRunNode({
        root: path.join(runtimesRoot, 'node'),
        // The desktop app's server runs inside Electron, whose own executable cannot run a program as Node.
        embedded: process.versions['electron'] !== undefined,
      })
      const githubCli = new GithubCli({ root: path.join(runtimesRoot, 'gh') })
      const verificationBrowser = new VerificationBrowser({
        root: path.join(runtimesRoot, 'chromium'),
        ...(process.env['NEKRO_VERIFICATION_BROWSER_ROOT']
          ? { systemRoot: process.env['NEKRO_VERIFICATION_BROWSER_ROOT'] }
          : {}),
      })
      const systemSettings = {
        get: (key: string) => repository.getSystemSetting(key),
        put: (key: string, value: JsonValue, expectedRevision: number | undefined) =>
          repository.putSystemSetting(key, value, expectedRevision, now()),
      }
      const localSpeech = new LocalSpeech({ root: path.join(runtimesRoot, 'speech') })
      const speechCloud = new SpeechCloud({
        settings: systemSettings,
        providers: async () => {
          const host = hostReference.current
          if (host === undefined) return []
          try {
            return (await host.getLlmProviderSettings()).providers
          } catch {
            // Hosts without model settings have no providers to offer.
            return []
          }
        },
        connection: async (provider) => {
          const connection = await hostReference.current?.llmProviderConnection(provider)
          return connection === undefined
            ? undefined
            : {
                ...(connection.baseURL === undefined ? {} : { baseURL: connection.baseURL }),
                ...(connection.apiKey === undefined ? {} : { apiKey: connection.apiKey }),
              }
        },
      })
      const speech = speechAddon(localSpeech, speechCloud)
      const mediaFfmpeg = new MediaFfmpeg({ root: path.join(runtimesRoot, 'media') })
      // The four existing add-ons keep the folders they were first installed in.
      const addons = new AddonRegistry(
        [
          retrievalAddon(retrieval),
          mediaAddon(mediaFfmpeg),
          speech,
          nodeAddon(codeRunNode, path.join(runtimesRoot, 'node')),
          githubCliAddon(githubCli, path.join(runtimesRoot, 'gh')),
          // Only Windows lacks a bash of its own; agents' commands there need this one (#96).
          ...(process.platform === 'win32'
            ? [
                gitBashAddon(
                  new GitBash({
                    root: path.join(runtimesRoot, 'git'),
                    ...downloadMirror(process.env['NEKRO_DOWNLOAD_MIRROR']),
                  }),
                  path.join(runtimesRoot, 'git'),
                ),
              ]
            : []),
          browserAddon(verificationBrowser, path.join(runtimesRoot, 'chromium')),
        ],
        {
          settings: {
            get: (key) => repository.getSystemSetting(key),
            put: (key, value, expectedRevision) => repository.putSystemSetting(key, value, expectedRevision, now()),
          },
        },
      )
      await addons.prepare()
      const stopProgramEnvironment = syncProgramEnvironment(addons)
      // Media programs run like agents' commands: confined, no network, one shared limit on how many run at once.
      const programSandbox = await createProgramSandbox()
      const programRunner = new ConfinedProgramRunner({
        sandbox: programSandbox,
        confinement: dataRootCommandConfinement(
          path.dirname(options.coreDatabasePath),
          options.developmentWorkspaceRoot ?? path.join(path.dirname(options.coreDatabasePath), 'workspaces'),
        ),
      })
      const media = new MediaToolkit({
        runner: programRunner,
        programs: () => {
          const active = addons.active('media')
          const ffmpeg = active?.program('ffmpeg')
          const ffprobe = active?.program('ffprobe')
          return ffmpeg === undefined || ffprobe === undefined ? undefined : { ffmpeg, ffprobe }
        },
      })
      const commandProfiles = new CommandProfiles({
        runner: programRunner,
        programs: () => addons.programs(),
        addonTitle: (profileId) => {
          const known = ExtensionCommandProfileIdSchema.safeParse(profileId)
          return known.success ? addons.status(EXTENSION_COMMAND_PROFILES[known.data]).title : undefined
        },
      })
      const speechService = new SpeechService({
        active: () => addons.active('speech'),
        titles: Object.fromEntries(speech.providers.map((provider) => [provider.id, provider.title])),
        local: localSpeech,
        cloud: speechCloud,
        cacheDirectory: path.join(runtimesRoot, 'speech', 'transcripts'),
        decode: (input, output, { signal }) =>
          media
            .audio(
              input,
              { format: 'wav', sampleRate: 16000, channels: 1, ...(signal === undefined ? {} : { signal }) },
              output,
            )
            .then(() => undefined),
      })
      const extensionHost: NonNullable<DshHostRuntimeOptions['extensionHost']> = {
        migrationStorage: (revision) => createMigrationStorage(repository, revision.extensionId),
        activationBackends: createNxtProductBackends(nxtFacts, {
          ...(loggerFor === undefined ? {} : { logger: loggerFor }),
          fetch: nxtFetch,
          download: nxtDownload,
          downloadLimitBytes: nxtDownloadLimit,
          complete: nxtComplete,
          library: libraryFor(sqliteLibraryRegistry(repository.extensionLibrary)),
          files: extensionFiles,
          media,
          commands: commandProfiles,
          speech: speechService,
          index: extensionIndex,
          models: nxtModels,
          storage: sqliteNxtStorage(repository, now),
          jobs: sqliteNxtJobs(repository, { now, nextId: nextUlid }),
          platform: {
            catalog: platformCatalog,
            invoke: async (binding, action, args) => {
              const { episode, channels } = activeEpisode(binding)
              return platformResult(
                await channels.invokeChannelPlatformAction({
                  episodeId: episode.id,
                  action,
                  args,
                  clientRequestId: `nxt-${binding.ownerKey}-${nextUlid()}`,
                }),
              )
            },
            raw: async (binding, api, params) => {
              const { episode, channels } = activeEpisode(binding)
              return platformResult(
                await channels.invokeChannelRawApi({
                  episodeId: episode.id,
                  api,
                  params,
                  clientRequestId: `nxt-${binding.ownerKey}-${nextUlid()}`,
                }),
              )
            },
          },
        }),
        dynamicBackends: createNxtProductBackends(nxtFacts, {
          ...(loggerFor === undefined ? {} : { logger: loggerFor }),
          fetch: nxtFetch,
          download: nxtDownload,
          downloadLimitBytes: nxtDownloadLimit,
          complete: nxtComplete,
          // Dynamic runs keep their library and index in memory; pictures and channel grants stay real.
          library: libraryFor(memoryLibraryRegistry()),
          files: previewFiles,
          // Media, programs and speech run for real; outputs count against the dynamic run's small file quota.
          media,
          commands: commandProfiles,
          speech: speechService,
          index: memoryIndexEngine(),
          models: nxtModels,
          storage: memoryNxtStorage(now),
          jobs: memoryNxtJobs(),
          platform: {
            catalog: platformCatalog,
            invoke: (_binding, action) => Promise.resolve(previewPlatformResult('平台动作', action)),
            raw: (_binding, api) => Promise.resolve(previewPlatformResult('原始接口', api)),
          },
        }),
        describeRevision: (revision: Revision) => {
          const permissions = repository.getExtensionRevisionVerification(revision.id)?.permissions
          const manifest = extensionServicePort.current?.revisionManifest(revision)
          const secretKeys = (layer: 'host' | 'agent') =>
            manifest === undefined ? [] : configSecretKeys(layerConfigSchema(manifest, layer))
          return {
            displayName: repository.getExtension(revision.extensionId)?.displayName ?? '扩展',
            capabilities: permissions?.agent,
            hostCapabilities: hostLayerAsCapabilities(permissions?.host),
            secretKeys: { agent: secretKeys('agent'), host: secretKeys('host') },
          }
        },
        adapters: {
          register: (owner, contribution) => {
            if (!adapterPort.current) return Promise.reject(new Error('Adapter registry is not ready.'))
            return adapterPort.current.register(owner, contribution)
          },
          mountConnections: (adapterKey) => {
            if (!adapterPort.current) return Promise.reject(new Error('Adapter connections are not ready.'))
            return adapterPort.current.mountConnections(adapterKey)
          },
        },
        dynamicConfig: (agentId, episodeId) => authoringTestConfig.configForEpisode(agentId, episodeId),
        scheduledTasks,
        mcpStatus,
        onSessionMount: ({
          agentId,
          revision,
          channelId,
        }: {
          agentId: AgentId
          revision: Revision
          channelId: ChannelId
        }) => {
          const declared =
            repository.getExtensionRevisionVerification(revision.id)?.permissions?.agent?.jobs?.declared ?? []
          syncDeclaredJobs(repository, {
            agentId,
            extensionId: revision.extensionId,
            channelId,
            declared,
            now: now(),
            nextId: nextUlid,
          })
        },
      }

      const credentialLibrary = new CredentialLibrary(repository, credentials, {
        secrets,
        now,
        nextId: () => nextUlid(),
      })
      await credentialLibrary.prepare()
      credentialPort.current = credentialLibrary
      const linkedAccounts = new LinkedAccountLibrary(repository, credentials, {
        secrets,
        platforms: new LinkedAccountPlatforms([
          createGithubPlatform({
            cli: { executable: () => addons.active('github-cli')?.program('gh') },
          }),
        ]),
        now,
        nextId: () => nextUlid(),
      })
      await linkedAccounts.prepare()
      const notificationsPort: { current?: NotificationService } = {}
      const feedbackPort: { current?: CommunityFeedbackService } = {}
      const docsPort: { current?: CommunityDocsPort } = {}
      const governancePort: { current?: ExtensionGovernanceTools } = {}
      const restartPort: { current?: NekroRuntime } = {}
      const subConversationChanges = new Set<() => void>()
      const host = await DshHostRuntime.create({
        compaction: {
          settings: () => readCompactionSettings({ get: (key) => repository.getSystemSetting(key) }),
          currentRevision: (agentId) => repository.getAgent(agentId)?.revision,
        },
        modelFallback: {
          settings: () => readModelFallbackSettings({ get: (key) => repository.getSystemSetting(key) }),
        },
        subConversations: {
          store: repository,
          removeAcpLog: (id) => sessions.forgetChild(id),
          retention: () => readSubConversationRetention({ get: (key) => repository.getSystemSetting(key) }),
          changed: () => {
            for (const listener of subConversationChanges) listener()
          },
        },
        ...(options.logs === undefined ? {} : { logs: options.logs }),
        feedback: {
          service: () => feedbackPort.current,
          isAdminClientChannel: (channelId) => {
            const channel = repository.getChannel(channelId)
            return channel?.kind === 'internal' && channel.connectionId === internalConnectionId
          },
        },
        speech: speechService,
        communityDocs: () => docsPort.current,
        ...(options.feedbackEnvironment === undefined ? {} : { releaseId: options.feedbackEnvironment.releaseId }),
        hostRestart: (): HostRestartRequester | undefined => {
          const current = restartPort.current
          return current?.hostRestart?.status().supported === true
            ? { request: (input) => current.requestHostRestart(input) }
            : undefined
        },
        codeRunNode: () => {
          const active = addons.active('node')
          if (active === undefined) return undefined
          // The server's own Node runs programs as this process.
          if (active.source === 'bundled') return {}
          const executable = active.program('node')
          return executable === undefined ? undefined : { executable }
        },
        programs: () => addons.programs(),
        commandAccounts: {
          credentials: (agentId) =>
            credentialLibrary.commandCredentials(agentId).map(({ record, value, env }) => ({
              id: record.id,
              name: record.name,
              description: record.description,
              env,
              value,
            })),
          accounts: commandAccountsOf(linkedAccounts),
          used: (credentialId, agentId) =>
            credentialLibrary.recordUse({ credentialId, agentId, consumerKind: 'command', consumerId: 'shell' }),
          accountUsed: (accountId, agentId) => linkedAccounts.recordUse({ accountId, agentId, consumerId: 'shell' }),
        },
        providerRemoval,
        providerTestResults: new LlmProviderTestResults(repository, now),
        sessionDatabasePath: options.sessionDatabasePath,
        ...(options.developmentWorkspaceRoot === undefined
          ? {}
          : { developmentWorkspaceRoot: options.developmentWorkspaceRoot }),
        communication: {
          sendMessage: (input) => {
            const runtime = settled.current
            if (!runtime) return Promise.reject(new Error('Channel Runtime is not ready.'))
            const episode = repository.getEpisode(input.episodeId)
            const outbound = outboundReference.current
            // Agent messages pass the agent's outbound processors after the asset checks and before pacing.
            return outbound === undefined || episode === undefined
              ? runtime.sendMessage(input)
              : outbound.send({ ...input, agentId: episode.agentId, channelId: episode.channelId }, (message) =>
                  runtime.sendMessage(message),
                )
          },
          supportsRetraction: (channelId) => {
            const channel = core.getChannel(channelId)
            if (!channel) return false
            return adapterRuntimes.get(channel.connectionId)?.interactions?.retractOwnMessage !== undefined
          },
          supportsMarkdown: (channelId) => {
            const channel = core.getChannel(channelId)
            return (
              channel !== undefined &&
              adapterRuntimes.get(channel.connectionId)?.capabilities.outbound.markdown === true
            )
          },
          supportsNudge: (channelId) => {
            const channel = core.getChannel(channelId)
            if (!channel) return false
            return adapterRuntimes.get(channel.connectionId)?.interactions?.nudgeMember !== undefined
          },
          retractMessage: (input) => {
            if (!settled.current) return Promise.reject(new Error('Channel Runtime is not ready.'))
            return settled.current.retractChannelMessage(input)
          },
          nudgeMember: (input) => {
            if (!settled.current) return Promise.reject(new Error('Channel Runtime is not ready.'))
            return settled.current.nudgeChannelMember(input)
          },
          supportsWaitForMore: (channelId) => settled.current?.waitForMoreAvailable(channelId) ?? true,
          waitForMore: (input) => {
            if (!settled.current) return { accepted: false, reason: '服务还没准备好，直接回复或者结束这一轮。' }
            return settled.current.requestWaitForMore(input)
          },
        },
        history: repository,
        resolveAdapterDisplayName: (adapterKey) => adapters.get(adapterKey)?.descriptor.displayName,
        members: memberRelations,
        channelPrompts,
        contextPolicy: (channelId) => repository.getChannelContextPolicy(channelId) ?? DEFAULT_CHANNEL_CONTEXT_POLICY,
        assets: repository,
        assetService,
        resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
        authoring: {
          service: authoringService,
          resolveInitiatingEvent: (episodeId) => {
            const episode = repository.getEpisode(episodeId)
            const trigger = hostReference.current?.turnTrigger(episode?.dshSessionId)
            return trigger?.kind === 'channel-event' ? trigger.eventId : undefined
          },
          governance: () => governancePort.current,
        },
        ...(options.llmSettingsPath === undefined ? {} : { llmSettingsPath: options.llmSettingsPath }),
        ...(options.llmCredentialPath === undefined ? {} : { llmCredentialPath: options.llmCredentialPath }),
        secrets,
        credentialPaths: [credentialRoot, path.join(path.dirname(options.coreDatabasePath), 'antigravity', 'profile')],
        ...(options.configureLlm === undefined ? {} : { configureLlm: options.configureLlm }),
        dshPlugins: {
          repository,
          resolveModule: (packageId, moduleName) => dshPluginInstaller.resolveModule(packageId, moduleName),
        },
        extensionHost,
      })
      hostReference.current = host

      /** `nxt` of one agent attachment bound to a channel, for hooks that run outside a model turn. */
      const attachmentNxt = (
        handler: { readonly agentId: AgentId; readonly revision: Revision; readonly config: JsonValue },
        channelId: ChannelId,
      ) => {
        const described = extensionHost.describeRevision(handler.revision)
        return createNxtHostService(
          {
            mode: 'activation',
            agentId: handler.agentId,
            ownerKey: handler.revision.extensionId,
            displayName: described.displayName,
            channelId,
            capabilities: () => described.capabilities,
            config: () => handler.config,
            declaredSecrets: () => ({ config: described.secretKeys.agent, hostConfig: [] }),
          },
          extensionHost.activationBackends,
        )
      }
      const outboundChannel = (channelId: ChannelId) => {
        const channel = repository.getChannel(channelId)
        return {
          id: channelId,
          kind: channel?.kind ?? ('group' as const),
          ...(channel?.displayName === undefined ? {} : { displayName: channel.displayName }),
        }
      }
      const outboundProcessor = new ExtensionOutboundProcessor({
        handlers: (agentId) => host.outboundHandlers(agentId),
        describe: (handler) => extensionHost.describeRevision(handler.revision),
        order: (agentId, extensionIds) => outboundOrderFor(repository, agentId, extensionIds),
        nxtFor: attachmentNxt,
        channel: outboundChannel,
        triggeredBy: (episodeId) => {
          const trigger = sessions.turnTrigger(repository.getEpisode(episodeId)?.dshSessionId)
          const eventId = trigger.kind === 'channel-event' ? trigger.eventId : undefined
          return eventId === undefined ? undefined : repository.getChannelEvent(eventId)?.logicalMessageId
        },
        unsupported: (channelId, part) => {
          const connectionId = repository.getChannel(channelId)?.connectionId
          const adapter = connectionId === undefined ? undefined : adapterRuntimes.get(connectionId)
          return adapter === undefined || adapterSupportsPart(adapter, part) ? undefined : UNSUPPORTED_PART[part.type]
        },
        canUseAsset: (assetId, channelId) => {
          const parsed = AssetIdSchema.safeParse(assetId)
          return parsed.success && repository.canAccessAsset(parsed.data, channelId)
        },
        textOf: (parts) => messagePartsText(nxtFacts, parts),
        store: repository.outboundProcessing,
        now,
        nextId: nextUlid,
        log: ({ level, handler, displayName, message, error, channelId }) => {
          const text = `出站处理（${displayName}）：${message}`
          if (options.logs)
            options.logs.write({
              level,
              message: text,
              source: { kind: 'extension', id: handler.revision.extensionId, name: displayName },
              scope: {
                extensionId: handler.revision.extensionId,
                revisionId: handler.revision.id,
                agentId: handler.agentId,
                channelId,
              },
              ...(error === undefined ? {} : { details: { error } }),
            })
          else console.warn(`[nekro-nxt] ${text}`)
        },
      })

      outboundReference.current = outboundProcessor

      const inboundHooks = new ExtensionInboundHookGate({
        handlers: (agentId) => host.inboundHandlers(agentId),
        hostAnnotators: [
          voiceTranscriptionAnnotator({
            enabled: (agentId) => repository.getAgent(agentId)?.revision.capabilities.voiceTranscription === true,
            audio: (assetId) => {
              const asset = repository.getAssetById(assetId)
              return asset === undefined
                ? undefined
                : { path: assetService.blobPath(asset), digest: asset.contentDigest }
            },
            speech: speechService,
            warn: (message, error) =>
              options.logs?.logger({ kind: 'system', id: 'speech', name: '语音识别' }).warn(message, {
                error: error instanceof Error ? error.message : String(error),
              }),
          }),
        ],
        describe: (handler) => extensionHost.describeRevision(handler.revision),
        nxtFor: (handler, channelId) => attachmentNxt(handler, ChannelIdSchema.parse(channelId)),
        message: (event, defaultTriggered, detail) => {
          const channel = repository.getChannel(event.channelId)
          const senderId = event.senderMemberId
          const senderName = senderId === undefined ? undefined : repository.getChannelMember(senderId)?.displayName
          const senderPlatformUserId =
            senderId === undefined || !detail.platformUserId ? undefined : memberPlatformUserId(senderId)
          return {
            logicalMessageId: event.logicalMessageId,
            channel: {
              id: event.channelId,
              kind: channel?.kind ?? 'group',
              ...(channel?.displayName === undefined ? {} : { displayName: channel.displayName }),
            },
            ...(senderId === undefined
              ? {}
              : {
                  sender: {
                    memberId: senderId,
                    ...(senderName === undefined ? {} : { displayName: senderName }),
                    ...(senderPlatformUserId === undefined ? {} : { platformUserId: senderPlatformUserId }),
                  },
                }),
            text: messagePartsText(nxtFacts, event.parts),
            images: event.parts.flatMap((part) =>
              part.type === 'image' ? [{ assetId: part.assetId, sticker: part.sticker === true }] : [],
            ),
            mentionsAgent: event.facts?.['mentionedBot'] === true || event.facts?.['replyToBot'] === true,
            wouldTrigger: defaultTriggered,
            receivedAt: event.receivedAt,
          }
        },
        store: {
          get: (eventId, agentId) => {
            const stored = repository.getInboundHookDecision(eventId, agentId)
            return stored === undefined ? undefined : inboundDecision(stored)
          },
          save: ({ eventId, agentId, decision, decidedBy, diagnostics, decidedAt }) =>
            inboundDecision(
              repository.saveInboundHookDecision({
                channelEventId: eventId,
                agentId,
                trigger: decision.trigger,
                hidden: decision.hidden,
                annotation: decision.annotation ?? null,
                hostAnnotations: decision.hostAnnotations === undefined ? null : [...decision.hostAnnotations],
                decidedBy: decidedBy.map((extensionId) => ExtensionIdSchema.parse(extensionId)),
                diagnostics: diagnostics.length === 0 ? null : diagnostics.map((item) => ({ ...item })),
                decidedAt,
              }),
            ),
        },
        now,
      })
      const commandReference: { current?: CommandService } = {}
      const sessions: SessionRouter = new SessionRouter(
        host,
        repository,
        path.dirname(options.coreDatabasePath),
        assetService,
        memberRelations,
        {
          sendMessage: (input) => {
            const episode = repository.getEpisode(input.episodeId)
            if (!episode || episode.status !== 'active') return Promise.reject(new Error('当前频道对话已关闭。'))
            return outboundProcessor.send(
              { ...input, channelId: episode.channelId, agentId: episode.agentId },
              (message) => channels.sendMessage(message),
            )
          },
          retractChannelMessage: (input) => channels.retractChannelMessage(input),
          nudgeChannelMember: (input) => channels.nudgeChannelMember(input),
          secrets,
          schedule: { tasks: scheduledTasks, now },
          childrenChanged: () => {
            for (const listener of subConversationChanges) listener()
          },
          mountTools: (opening, idle, imageInput) => host.mountAcpTools(opening, idle, imageInput),
        },
        options.launchAntigravity,
      )
      const channels: ChannelRuntime = new ChannelRuntime(core, repository, repository, sessions, {
        inboundHooks,
        onOutboundSettled: (snapshot) => outboundReference.current?.settled(snapshot),
        sanitizeInbound: (event) => redactInboundEvent(secrets, event),
        commands: {
          commitInbound: (event) => commandReference.current?.commitInbound(event) ?? core.appendInbound(event),
          excludes: (event) => commandReference.current?.excludes(event) ?? false,
          project: (event) => commandReference.current?.project(event) ?? event,
        },
        deferAdmission: options.deferAdmission ?? false,
        canAdmitAgent: (agentId) => host.canRunAgent(agentId),
        now,
        nextUlid,
        idleRolloverMs: options.idleRolloverMs ?? 6 * 60 * 60 * 1000,
        pendingRollover: dataRootMoveRollover,
        messageGapMs: (_channelId, parts) =>
          messageGapMs(readMessagePacing({ get: (key) => repository.getSystemSetting(key) }), parts),
        resolveAdapter: (id): AdapterConnectionRuntime | undefined => adapterRuntimes.get(id),
        isActivityTriggerAllowed: (channelId, activityKey) => {
          const channel = core.getChannel(channelId)
          if (!channel) return false
          const connection = core.getConnection(channel.connectionId)
          const descriptor = connection ? adapters.get(connection.adapterKey)?.descriptor : undefined
          const definition = descriptor?.activities.find((activity) => activity.key === activityKey)
          const capability = adapterRuntimes.get(channel.connectionId)?.capabilities.activities[activityKey]
          return (
            definition?.scope === 'channel' &&
            definition.triggerable &&
            definition.channelKinds?.includes(channel.kind) === true &&
            capability?.state !== 'disabled' &&
            capability?.state !== 'unsupported'
          )
        },
        activityDirectedAt: (channelId, activityKey) => {
          const channel = core.getChannel(channelId)
          const connection = channel ? core.getConnection(channel.connectionId) : undefined
          const descriptor = connection ? adapters.get(connection.adapterKey)?.descriptor : undefined
          return descriptor?.activities.find((activity) => activity.key === activityKey)?.directedAt
        },
        isActivityTriggerEnabledByDefault: (channelId, activityKey) => {
          const channel = core.getChannel(channelId)
          const connection = channel ? core.getConnection(channel.connectionId) : undefined
          return connection?.activityTriggerDefaults.includes(activityKey) === true
        },
        validateActivityTriggerOverrides: (channelId, overrides) => {
          const channel = core.getChannel(channelId)
          if (!channel) throw new Error('频道不存在。')
          const connection = core.getConnection(channel.connectionId)
          const descriptor = connection ? adapters.get(connection.adapterKey)?.descriptor : undefined
          if (!descriptor) return
          for (const activityKey of Object.keys(overrides)) {
            const definition = descriptor.activities.find((activity) => activity.key === activityKey)
            if (
              definition?.scope !== 'channel' ||
              !definition.triggerable ||
              definition.channelKinds?.includes(channel.kind) !== true
            ) {
              throw new Error(`当前频道不支持活动触发：${activityKey}`)
            }
          }
        },
        adapterState: repository,
      })
      settled.current = channels

      const compatibility = new RuntimeCompatibilityRegistry(repository)
      const sourceStore = new ExtensionSourceStore(options.extensionDataRoot)
      const extensionBuilder = new ExtensionBuilder(options.extensionCacheRoot)
      const extensionService = new ExtensionService(repository, sourceStore, {
        now,
        nextUlid,
        builder: extensionBuilder,
        importVerifier: verifyImportedExtensionRevision,
      })
      extensionServicePort.current = extensionService
      const notifications = new NotificationService(repository, credentials, {
        ...(options.notifications?.fetch === undefined ? {} : { fetch: options.notifications.fetch }),
        ...(options.notifications?.webPush === undefined ? {} : { webPush: options.notifications.webPush }),
        now,
        pushSubscriptions: hostSecurity,
        redact: (text) => secrets.redact(text),
        publicOrigin: () => new AccessSettings(repository).publicOrigin(),
      })
      notificationsPort.current = notifications
      await providerAccess.prepare(async () => {
        try {
          return (await host.getLlmProviderSettings()).providers
            .filter((provider) => provider.configured)
            .map((provider) => provider.provider)
        } catch {
          // Hosts without model settings have no providers to open.
          return []
        }
      })
      const credentialRequests = new CredentialRequests(
        repository,
        {
          notify: (request) => {
            const agentDisplayName = repository.getAgent(request.agentId)?.revision.displayName ?? '智能体'
            void notificationsPort.current
              ?.notifyCredentialRequest({
                requestId: request.id,
                agentDisplayName,
                name: request.name,
                purpose: request.purpose,
                route: request.route,
              })
              .catch((error: unknown) => {
                console.warn('[nekro-nxt] 凭据申请通知发送失败：', error instanceof Error ? error.message : error)
              })
          },
          wake: (request, name) =>
            host.notifyAgent({
              agentId: request.agentId,
              ...(request.channelId === null ? {} : { channelId: request.channelId }),
              identity: `credential-request:${request.id}:added`,
              text: `〔系统通知〕你申请的凭据「${name}」已经添加。用 nekro_nxt_credential_list 确认它对你开放，再接着刚才的事。`,
            }),
        },
        now,
      )

      const community = new CommunityService(repository, credentials, {
        communityUrl: options.community?.url,
        ...(options.community?.fetch === undefined ? {} : { fetch: options.community.fetch }),
        now,
      })
      docsPort.current = communityDocs(community, options.feedbackEnvironment?.releaseId ?? 'development')
      const unsubscribeDynamicApproval = host.subscribeDynamicApprovalRequests((event) => {
        const displayName = repository.getAgent(event.agentId)?.revision.displayName ?? '未命名智能体'
        // A chat platform has no button to press: the channel gets the commands, as for an extension request (#141).
        const channel = repository.getChannel(event.channelId)
        const task = repository.getAuthoringTaskByPlugin(event.episodeId, event.pluginId)
        if (channel !== undefined && channel.kind !== 'internal' && task !== undefined) {
          const commands = waitingRunCommands(task.title, commandPrefix(channel.kind))
          void channels
            .sendHostNotice({
              channelId: event.channelId,
              noticeKey: `authoring-run:${task.id}:${event.requestId}`,
              parts: [
                {
                  type: 'text',
                  text: `${displayName}的扩展候选「${task.title}」带界面，要管理员确认后才能试运行。管理员发送 ${commands.run} 允许，或 ${commands.reject} 拒绝。`,
                },
              ],
            })
            .catch((error: unknown) => {
              console.error('[nekro-nxt] 候选确认通知发送失败：', error)
            })
        }
        void notifications
          .notifyDynamicApproval({
            requestId: event.requestId,
            agentId: event.agentId,
            pluginId: event.pluginId,
            agentDisplayName: displayName,
            extensionName: event.name,
            purpose: event.purpose,
          })
          .catch((error: unknown) => {
            if (options.logs)
              options.logs.write({
                level: 'error',
                message: `智能体「${displayName}」的扩展审批通知发送失败：${error instanceof Error ? error.message : String(error)}`,
                source: { kind: 'system', id: 'notifications', name: '通知' },
                scope: { agentId: event.agentId, operationId: event.requestId },
                details: { error },
              })
            else console.warn('[nekro-nxt] 通知投递失败：', error instanceof Error ? error.message : String(error))
          })
      })

      const jobScheduler = new ExtensionJobScheduler({
        due: (at, limit) =>
          repository.listDueExtensionJobs(at, limit).flatMap((row) => {
            const job = scheduledJob(row)
            return job === undefined ? [] : [job]
          }),
        advance: ({ id, expectedNextRunAt, firedAt, nextRunAt }) =>
          repository.recordExtensionJobFired({ id, expectedNextRunAt, firedAt, nextRunAt: nextRunAt ?? null }),
        // A disabled extension's jobs keep their rows but stay silent until it is enabled again.
        active: (job) =>
          job.extensionId === null || repository.getActivation(job.agentId, job.extensionId) !== undefined,
        extensionName: (extensionId) => repository.getExtension(extensionId)?.displayName,
        fire: fireJob,
        now,
        diagnostic: (job, message) => {
          if (options.logs)
            options.logs.write({
              level: 'warn',
              message: `定时任务「${job.label}」：${message}`,
              source: job.extensionId
                ? {
                    kind: 'extension',
                    id: job.extensionId,
                    name: repository.getExtension(job.extensionId)?.displayName ?? '扩展',
                  }
                : { kind: 'system', id: 'scheduled-tasks', name: '定时任务' },
              scope: {
                agentId: job.agentId,
                channelId: job.channelId,
                operationId: job.id,
                ...(job.extensionId ? { extensionId: job.extensionId } : {}),
              },
            })
          else console.warn(`[nekro-nxt] 定时任务 ${job.id}（${job.label}）：${message}`)
        },
        afterSweep: (advanced) => {
          scheduledTasks.prune()
          if (advanced > 0) scheduledTasks.changed()
        },
      })
      const runtime = new NekroRuntime({
        ...(options.logs === undefined ? {} : { logs: options.logs }),
        feedbackEnvironment: options.feedbackEnvironment,
        dataRoot: path.dirname(options.coreDatabasePath),
        deferCommandExecution: options.deferAdmission === true,
        jobScheduler,
        scheduledTasks,
        codeRunNode,
        githubCli,
        verificationBrowser,
        credentialLibrary,
        linkedAccounts,
        credentialRequests,
        modelProviderAccess: providerAccess,
        retrieval,
        addons,
        speech: speechService,
        speechCloud,
        localSpeech,
        media,
        commandProfiles,
        disposePrograms: async () => {
          stopProgramEnvironment()
          await programSandbox.dispose()
        },
        channelPrompts,
        mcpStatus,
        outbound: outboundProcessor,
        extensionFiles,
        previewFiles,
        authoringTestConfig,
        compatibility,
        database,
        repository,
        hostSecurity,
        assetService,
        core,
        host,
        channels,
        sessions,
        internalConnectionId,
        workspaceRoot: authoringWorkspaceRoot,
        extensionService,
        extensionBuilder,
        adapterPort,
        credentials,
        notifications,
        community,
        dshPluginInstaller,
        unsubscribeDynamicApproval,
        sessionStoragePreparation,
        ...(sessionStorageRetirement === undefined ? {} : { sessionStorageRetirement }),
        now,
        adapters,
        adapterHandles,
        adapterRuntimes,
        adapterTransport: options.adapterTransport ?? createProductionAdapterTransport(),
      })
      runtime.#subConversationChanges = subConversationChanges
      commandReference.current = runtime.commands
      feedbackPort.current = runtime.feedback
      governancePort.current = new ExtensionGovernanceTools(runtime)
      restartPort.current = runtime
      await runtime.feedback.initialize()
      return runtime
    } catch (error) {
      database.close()
      throw error
    }
  }

  /** Start system-managed Adapters so internal messages can be admitted. */
  async start(): Promise<void> {
    if (this.#disposed) throw new Error('NekroRuntime is disposed.')
    if (this.#started) throw new Error('NekroRuntime is already started.')
    this.#started = true
    for (const connection of this.core.listConnections()) {
      const descriptor = this.adapters.get(connection.adapterKey)?.descriptor
      if (descriptor?.provisioning === 'system-singleton') await this.connections.mountAdapter(connection.id)
    }
    if (!this.connections.localChannel(this.internalConnectionId)) {
      throw new Error('The internal Channel Adapter did not provide a localChannel port.')
    }
    this.sweepAuthoringTasks()
    this.#candidateVerifier = new CandidateVerifier({
      waiting: () => this.#waitingCandidates(),
      settled: (taskId) => {
        const status = this.repository.getAuthoringTask(AuthoringTaskIdSchema.parse(taskId))?.status
        return status !== 'awaiting-approval' && status !== 'running'
      },
      origin: () => process.env['NEKRO_VERIFY_ORIGIN'] || this.#verificationOrigin,
      browser: {
        launch: () => {
          const executable = this.addons.active('browser')?.program('chromium')
          return executable === undefined ? Promise.resolve(undefined) : this.verificationBrowser.launch(executable)
        },
      },
      runWithoutClient: (taskId) => this.host.runWaitingCandidateWithoutClient(AuthoringTaskIdSchema.parse(taskId)),
      log: (message, error) => console.error(`[nekro-nxt] ${message}：`, error),
    })
    this.#candidateVerifier.start()
    this.host.subConversations.closeInterrupted()
    const sweepSubConversations = () => {
      void this.host.subConversations.sweep().catch((error: unknown) => {
        console.error('[nekro-nxt] 清理已结束的子对话失败：', error)
      })
    }
    sweepSubConversations()
    this.#subConversationSweep = setInterval(sweepSubConversations, SUB_CONVERSATION_SWEEP_MS)
    this.#subConversationSweep.unref()
    this.#reviewWatch = setInterval(() => {
      void this.extensionRequests.watchReviews().catch((error: unknown) => {
        console.error('[nekro-nxt] 社区审查结果检查失败：', error)
      })
    }, EXTENSION_REVIEW_POLL_MS)
    this.#reviewWatch.unref()
  }

  /**
   * Files an agent's restart request (#123). It always waits for an administrator (`/ext approve` or the console);
   * approving it announces the restart in the channel and restarts.
   */
  requestHostRestart(input: { readonly agentId: AgentId; readonly channelId: ChannelId; readonly reason: string }): {
    readonly number: number
  } {
    if (this.hostRestart?.status().supported !== true)
      throw new Error('这台 NekroNXT 不能从内部重启，请告诉管理员手动重启。')
    const action = { kind: 'restart-host', reason: input.reason, channelId: input.channelId } as const
    const actor = { kind: 'agent', agentId: input.agentId, channelId: input.channelId } as const
    const assessment = this.extensionActions.assess(action, actor)
    return this.extensionRequests.create({ action, actor, assessment })
  }

  /** Where the headless browser reaches this Host's own web page; set once the web host listens. */
  setVerificationOrigin(origin: string): void {
    this.#verificationOrigin = origin
  }

  /**
   * Candidates waiting to run that may go ahead without asking (interaction model §7.2): the agent works
   * autonomously, or the user already approved a run with the same risks.
   */
  #waitingCandidates(): readonly { readonly taskId: string; readonly updatedAt: number }[] {
    return this.repository
      .listAuthoringTasks()
      .filter((task) => {
        if (task.status !== 'awaiting-approval') return false
        const attempt = this.repository.listAuthoringAttempts(task.id).at(-1)
        if (attempt?.state !== 'awaiting-approval') return false
        const revision = this.repository.getAgent(task.agentId)?.revision
        return (
          revision?.capabilities.extensionAutonomy === 'autonomous' ||
          revision?.dynamicClientApprovalPolicy === 'automatic' ||
          task.approvalPolicy === 'fully-automatic' ||
          task.approvedRiskDigest === attempt.riskDigest
        )
      })
      .map((task) => ({ taskId: task.id, updatedAt: task.updatedAt }))
  }

  /**
   * Creation tasks whose conversation already ended become paused, so they can be continued later; tasks paused for
   * thirty days without anyone continuing them are archived with their history.
   */
  sweepAuthoringTasks(): void {
    const service = this.host.authoringService()
    if (!service) return
    const now = this.#now()
    for (const task of this.repository.listAuthoringTasks()) {
      if (task.status === 'paused') {
        if (now - task.updatedAt > AUTHORING_PAUSE_ARCHIVE_MS)
          service.archiveTask(task, '暂停超过 30 天没有继续，已归档。')
        continue
      }
      if (['completed', 'stopped', 'interrupted'].includes(task.status)) continue
      if (this.repository.getEpisode(task.episodeId)?.status !== 'active') {
        service.pauseTask(task, '所在的对话已经结束。')
      }
    }
  }

  get internalChannel(): AdapterLocalChannelPort {
    const port = this.connections.localChannel(this.internalConnectionId)
    if (!port) throw new Error('The internal Channel runtime is unavailable.')
    return port
  }

  async removeDshPluginPackage(packageId: DshPluginPackageId): Promise<void> {
    const packageRecord = this.repository.getDshPluginPackage(packageId)
    if (!packageRecord) throw new Error('DSH 插件包不存在。')
    const entryIds = this.repository.listDshPluginEntries(packageId).map(({ id }) => id)
    await this.host.assertInstalledDshPluginConversationsIndependent(entryIds, '移除')
    await this.host.disableInstalledDshPluginPackage(packageId)
    for (const entryId of entryIds) {
      this.repository.deleteHostUiDshPages(entryId)
      this.repository.deleteHostUiPermissionGrant(`dsh:${entryId}`)
    }
    const trashDirectory = await this.dshPluginInstaller.moveToTrash(packageId)
    try {
      this.repository.deleteDshPluginPackage(packageId)
    } catch (error) {
      await this.dshPluginInstaller.restoreFromTrash(packageId, trashDirectory)
      throw error
    }
  }

  /** Disables one agent extension and then deletes the credentials only that Activation referenced. */
  async disableAgentExtension(agentId: AgentId, extensionId: ExtensionId): Promise<void> {
    const activation = this.repository.getActivation(agentId, extensionId)
    const references = activation === undefined ? [] : this.#secretReferences([activation], 'agent')
    await this.extensions.disable(agentId, extensionId)
    await this.#deleteCredentials(references)
  }

  /**
   * Credentials typed into a configuration live in the credential store and are referenced only by that
   * configuration. Resolve the references while the Revision is still readable; delete them only after the product
   * change commits.
   */
  #secretReferences(
    configs: readonly { readonly extensionRevisionId: ExtensionRevisionId; readonly config: JsonValue }[],
    layer: 'host' | 'agent',
  ): readonly string[] {
    return configs.flatMap((entry) => {
      const revision = this.repository.getExtensionRevision(entry.extensionRevisionId)
      const manifest = revision === undefined ? undefined : this.extensionService.revisionManifest(revision)
      return configSecretReferences(manifest, layer, entry.config)
    })
  }

  /**
   * Failures are logged, not thrown: the product operation has already committed. Bindings to named credentials are
   * skipped; those credentials belong to the library.
   */
  async #deleteCredentials(references: readonly string[]): Promise<void> {
    const results = await Promise.allSettled(
      references
        .filter((reference) => namedCredentialId(reference) === undefined)
        .map((reference) => this.credentials.delete(reference)),
    )
    for (const result of results) {
      if (result.status === 'rejected') console.warn('[nekro-nxt] 扩展凭据清理失败：', String(result.reason))
    }
  }

  /** Uninstalls the Extension (stopping every agent attachment), then removes its sources and database facts. */
  async deleteLocalExtension(extensionId: ExtensionId): Promise<void> {
    const extension = this.repository.getExtension(extensionId)
    if (!extension) throw new Error('本地扩展不存在或已被删除。')
    const revisions = this.repository.listExtensionRevisions(extensionId)
    const activations = this.repository.listActivations().filter((activation) => activation.extensionId === extensionId)
    const installation = this.repository.getHostInstallation(extensionId)
    const secretReferences = [
      ...this.#secretReferences(activations, 'agent'),
      ...(installation === undefined ? [] : this.#secretReferences([installation], 'host')),
    ]
    // Activations without an installation belong to unreadable older Revisions; they never ran.
    for (const activation of installation === undefined ? activations : []) {
      this.repository.deleteActivation(activation.agentId, extensionId)
    }
    let uninstalled = false
    let stagedSources: string | undefined
    try {
      if (installation) {
        await this.extensions.uninstall(extensionId)
        uninstalled = true
      }
      stagedSources = await this.extensionService.stageExtensionDeletion(extensionId)
      this.repository.deleteExtension(extensionId)
    } catch (error) {
      const rollbackFailures: unknown[] = []
      if (stagedSources) {
        try {
          await this.extensionService.restoreStagedExtension(extensionId, stagedSources)
        } catch (restoreError) {
          rollbackFailures.push(restoreError)
        }
      }
      if (uninstalled && installation) {
        try {
          await this.extensions.install({
            extensionId,
            revisionId: installation.extensionRevisionId,
            config: installation.config,
          })
          for (const activation of activations) {
            await this.extensions.activate({
              agentId: activation.agentId,
              extensionId,
              revisionId: installation.extensionRevisionId,
              config: activation.config,
            })
          }
        } catch (restoreError) {
          rollbackFailures.push(restoreError)
        }
      }
      if (rollbackFailures.length) {
        throw new AggregateError([error, ...rollbackFailures], '删除扩展失败，部分功能可能没有恢复，请重启后检查。')
      }
      throw error
    }
    await this.#deleteCredentials(secretReferences)
    this.#hostClientDiagnostics.delete(extensionId)
    await this.extensionService.deleteRevisionCaches(revisions).catch((error) => {
      console.warn(
        '[nekro-nxt] Extension 已删除，但构建缓存清理失败：',
        error instanceof Error ? error.message : String(error),
      )
    })
  }

  /** What 「彻底清除」 would remove from the channel, and why it cannot run right now if so. */
  previewChannelHistoryPurge(channelId: ChannelId): ChannelHistoryPurgeView {
    const preview = this.repository.channelHistory.previewChannelHistoryPurge(channelId)
    const blockedReason = this.#historyPurgeBlockedReason(channelId, preview)
    return {
      messages: preview.messages,
      conversations: preview.conversations,
      attachments: preview.attachments,
      ...(blockedReason === undefined ? {} : { blockedReason }),
    }
  }

  /**
   * 「彻底清除」: stops the channel's conversation, deletes its message history and conversations, the stored
   * conversation logs and the attachments nothing else uses. The channel and its binding stay.
   */
  async purgeChannelHistory(channelId: ChannelId): Promise<ChannelHistoryPurgeOutcome> {
    const refuse = (preview: ChannelHistoryPurgePreview): void => {
      const reason = this.#historyPurgeBlockedReason(channelId, preview)
      if (reason !== undefined) throw new ChannelHistoryPurgeRefusedError(reason)
    }
    return this.channels.purgeChannelHistory(
      channelId,
      async () => {
        let purged
        try {
          purged = this.repository.channelHistory.purgeChannelHistory(channelId, {
            isAssetHeld: (asset) =>
              this.extensionFiles.referencesAsset(asset.contentDigest) ||
              this.#previewFiles.referencesAsset(asset.contentDigest) ||
              this.assetService.preparedRecently(asset.contentDigest, HISTORY_PURGE_PREPARED_GRACE_MS),
          })
        } catch (error) {
          if (error instanceof ChannelHistoryPurgeBlockedError) refuse(error.preview)
          throw error
        }
        // Right after the commit, before any upload of the same content can run.
        this.assetService.discardBlobs(purged.removedAssets)
        this.sessions.purge(channelId)
        const logs = await this.host.removeSessionLogs(purged.dshSessionIds.filter((id) => !isAcpSession(id)))
        if (logs.loaded.length > 0) {
          console.warn(
            `[nekro-nxt] 频道 ${channelId} 清除时还有 ${logs.loaded.length} 段对话在运行，它们的记录没有删除：${logs.loaded.join(', ')}`,
          )
        }
        return {
          messages: purged.messages,
          conversations: purged.conversations,
          attachments: purged.removedAssets.length,
        }
      },
      () => refuse(this.repository.channelHistory.previewChannelHistoryPurge(channelId)),
    )
  }

  #historyPurgeBlockedReason(channelId: ChannelId, preview: ChannelHistoryPurgePreview): string | undefined {
    if (this.host.manualCompactionRunning(channelId)) return '上下文正在压缩，完成后再清除。'
    if (preview.blockers.liveAuthoringTasks > 0) return '频道里还有进行中的创作任务，完成或停止后再清除。'
    if (preview.blockers.sendingMessages > 0) return '还有消息正在发送，发完后再清除。'
    if (preview.blockers.runningCommands > 0) return '还有命令正在运行，结束后再清除。'
    return undefined
  }

  /** Every deliberate Agent entity this Server owns, in creation order. */
  agents(): readonly AgentEntity[] {
    return [...this.#agents.values()]
  }

  /**
   * Closed-loop A primitive: create an intelligent-agent, ensure a Web Channel
   * for it, and bind them with `always` so every Web message triggers a reply.
   */
  async createAgentWithInternalChannel(content: AgentRevisionContent): Promise<AgentEntity> {
    if (content.model.provider === ANTIGRAVITY_ENGINE) await this.sessions.validate(content.model)
    else {
      const models = await this.host.listAvailableLlmModels()
      if (!models.some((model) => model.provider === content.model.provider && model.id === content.model.model)) {
        throw new Error(`模型不在供应商的模型列表里：${content.model.provider}/${content.model.model}`)
      }
    }
    const agent = this.core.createAgentWithChannel(content, {
      connectionId: this.internalConnectionId,
      kind: 'internal',
      displayName: `${content.displayName.trim()} 的内置频道`,
      triggerPolicy: 'always',
    })
    const entity: AgentEntity = {
      agentId: agent.definition.id,
      channelId: agent.channel.id,
      connectionId: this.internalConnectionId,
      revisionId: agent.revision.id,
      createdAt: agent.definition.createdAt,
    }
    this.#agents.set(entity.agentId, entity)
    return entity
  }

  /**
   * Stops every live channel lane and extension owned by an intelligent-agent,
   * then removes it from active product state without deleting durable history.
   */
  async deleteAgent(
    agentId: AgentId,
    options: { readonly deleteAutoCreatedBuiltInChannels: boolean; readonly deleteWorkspace?: boolean },
  ): Promise<{ readonly unboundChannelIds: readonly ChannelId[]; readonly deletedChannelIds: readonly ChannelId[] }> {
    if (this.#disposed) throw new Error('NekroRuntime is disposed.')
    if (!this.repository.getAgent(agentId)) throw new Error('智能体不存在。')
    const boundChannels = this.core
      .listConnections()
      .flatMap((connection) => this.core.listChannelsByConnection(connection.id))
      .filter((channel) => this.repository.getBinding(channel.id)?.agentId === agentId)
    const channelsToDelete = options.deleteAutoCreatedBuiltInChannels
      ? boundChannels.filter((channel) => channel.kind === 'internal' && channel.autoCreatedForAgentId === agentId)
      : []
    const deletedChannelIds = channelsToDelete.map((channel) => channel.id)
    const deletedChannelIdSet = new Set(deletedChannelIds)
    const unboundChannelIds = boundChannels
      .filter((channel) => !deletedChannelIdSet.has(channel.id))
      .map((channel) => channel.id)

    for (const channelId of deletedChannelIds) await this.channels.deleteChannel(channelId)
    for (const channelId of unboundChannelIds) await this.channels.clearBinding(channelId)
    const agentActivations = this.repository.listActivations(agentId)
    const secretReferences = this.#secretReferences(agentActivations, 'agent')
    for (const activation of agentActivations) {
      if (this.repository.getHostInstallation(activation.extensionId) === undefined) {
        this.repository.deleteActivation(agentId, activation.extensionId)
      } else {
        await this.extensions.disable(agentId, activation.extensionId)
      }
    }
    for (const activation of this.repository
      .listDshPluginActivations()
      .filter((candidate) => candidate.target === 'agent' && candidate.agentId === agentId)) {
      await this.host.disableInstalledDshPlugin(activation.entryId, activation.targetKey)
    }
    this.core.deleteAgent(agentId)
    this.#agents.delete(agentId)
    await this.#deleteCredentials(secretReferences)
    // Its creation tasks can never run again; their test configuration goes, the task history stays.
    for (const task of this.repository.listAuthoringTasks(agentId)) await this.authoringTestConfig.clear(task.id)
    // Lanes are stopped and bindings gone, so nothing writes into the workspace any more.
    if (options.deleteWorkspace)
      await rm(agentWorkspacePath(this.workspaceRoot, agentId), { recursive: true, force: true })
    return { unboundChannelIds, deletedChannelIds }
  }

  /** Resume persisted Episodes, Admissions, Outbounds and active Extensions after a cold start. */
  async recover(options: { readonly openAdmission?: boolean } = {}): Promise<void> {
    await this.extensions.restoreInstances()
    await this.#restoreDshHostUiPages()
    for (const connection of this.core.listConnections()) {
      await this.connections.mountAdapter(connection.id)
    }
    await this.checkAgentCompatibility()
    await this.channels.recoverProcessingFeedback()
    await this.extensions.restoreAttachments()
    await this.channels.recover()
    if (options.openAdmission !== false) await this.openAdmission()
  }

  /** Opens Channel Admission and then starts scheduled jobs, so missed occurrences fire once, late. */
  async openAdmission(): Promise<void> {
    await this.channels.openAdmission()
    // Finish Outbox recovery before queued commands can create new reply intents.
    this.commands.open()
    this.#jobScheduler.start()
  }

  async retryCompatibility(input: Parameters<typeof HostApiContracts.retryRuntimeCompatibility.parseRequest>[0]) {
    const request = HostApiContracts.retryRuntimeCompatibility.parseRequest(input)
    if (request.objectKind === 'model-provider' || request.objectKind === 'dsh-plugin') {
      await this.host.retryCompatibility(request.objectKind, request.objectId)
    } else if (
      request.objectKind === 'extension' ||
      request.objectKind === 'adapter' ||
      request.objectKind === 'client-page'
    ) {
      const extensionId = ExtensionIdSchema.parse(request.objectId)
      await this.extensions.restoreInstances(true, extensionId)
      for (const connection of this.core.listConnections()) await this.connections.mountAdapter(connection.id)
      await this.extensions.restoreAttachments(true, extensionId)
    } else if (!this.core.listAgents().some(({ definition }) => definition.id === request.objectId)) {
      throw new Error('智能体不存在。')
    }
    await this.checkAgentCompatibility()
    await this.channels.openAdmission()
    return { diagnostics: [...this.host.compatibilityDiagnostics(), ...this.compatibility.listCurrent()] }
  }

  async checkAgentCompatibility(): Promise<void> {
    for (const { revision } of this.core.listAgents()) {
      const identity = {
        objectKind: 'agent' as const,
        objectId: revision.agentId,
        objectVersion: revision.id,
        configurationRevision: JSON.stringify(revision.model),
      }
      const check =
        revision.model.provider === ANTIGRAVITY_ENGINE
          ? await this.sessions.compatibility(revision.model)
          : await this.host.checkModelCompatibility(revision)
      if (check === undefined) {
        this.host.setAgentCompatibility(revision.agentId, true)
        this.compatibility.record(identity, { status: 'compatible', phase: 'configuration', retryable: true })
      } else {
        this.host.setAgentCompatibility(revision.agentId, false)
        this.compatibility.record(identity, {
          status: 'isolated',
          phase: 'configuration',
          reason: check,
          retryable: true,
        })
      }
    }
  }

  async #restoreDshHostUiPages(): Promise<void> {
    for (const activation of this.repository
      .listDshPluginActivations()
      .filter((candidate) => candidate.target === 'host')) {
      const entry = this.repository.getDshPluginEntry(activation.entryId)
      const packageRecord = entry ? this.repository.getDshPluginPackage(entry.packageId) : undefined
      if (!entry || !packageRecord) continue
      if (this.repository.getDshPluginDiagnostic(entry.id, activation.targetKey)?.status !== 'active') {
        this.repository.deleteHostUiDshPages(entry.id)
        continue
      }
      const manifest = packageRecord.manifest
      const nekroNxt =
        typeof manifest === 'object' && manifest !== null && !Array.isArray(manifest) ? manifest['nekroNxt'] : undefined
      const metadata = DshNxtHostUiSchema.safeParse(
        typeof nekroNxt === 'object' && nekroNxt !== null && !Array.isArray(nekroNxt) ? nekroNxt['hostUi'] : undefined,
      )
      if (!metadata.success || metadata.data.entryKey !== entry.entryKey) {
        this.repository.deleteHostUiDshPages(entry.id)
        continue
      }
      const permissionDigest = hostUiPermissionDigest(metadata.data.permissions)
      const grant = this.repository.getHostUiPermissionGrant(`dsh:${entry.id}`)
      if (grant?.artifactDigest !== packageRecord.packageDigest || grant.permissionDigest !== permissionDigest) {
        this.repository.deleteHostUiDshPages(entry.id)
        continue
      }
      try {
        await this.dshPluginInstaller.readHostUiClient(entry.id)
        const pages = this.repository.replaceHostUiDshPages({
          entryId: entry.id,
          artifactDigest: packageRecord.packageDigest,
          pages: metadata.data.pages,
          clientBuildKey: packageRecord.packageDigest,
          now: this.#now(),
          nextPageInstanceId: () => HostUiPageInstanceIdSchema.parse(`hup_${randomUUID().replaceAll('-', '')}`),
        })
        for (const page of pages) {
          this.repository.upsertHostUiDiagnostic({
            pageInstanceId: page.pageInstanceId,
            status: 'ready',
            observedAt: this.#now(),
          })
        }
      } catch (error) {
        const pages = this.repository.replaceHostUiDshPages({
          entryId: entry.id,
          artifactDigest: packageRecord.packageDigest,
          pages: metadata.data.pages,
          clientBuildKey: packageRecord.packageDigest,
          now: this.#now(),
          nextPageInstanceId: () => HostUiPageInstanceIdSchema.parse(`hup_${randomUUID().replaceAll('-', '')}`),
        })
        for (const page of pages) {
          this.repository.upsertHostUiDiagnostic({
            pageInstanceId: page.pageInstanceId,
            status: 'restore-failed',
            message: error instanceof Error ? error.message : String(error),
            observedAt: this.#now(),
          })
        }
      }
    }
  }
  /** Called when a sub-conversation opens, ends or is removed. */
  subscribeSubConversations(listener: () => void): () => void {
    this.#subConversationChanges.add(listener)
    return () => this.#subConversationChanges.delete(listener)
  }

  subscribeConnectionChanges(...args: Parameters<ConnectionApplicationService['subscribeConnectionChanges']>) {
    return this.connections.subscribeConnectionChanges(...args)
  }

  adapterConnectionDiagnostic(...args: Parameters<ConnectionApplicationService['adapterConnectionDiagnostic']>) {
    return this.connections.adapterConnectionDiagnostic(...args)
  }

  lastInbound(...args: Parameters<ConnectionApplicationService['lastInbound']>) {
    return this.connections.lastInbound(...args)
  }

  connectionTests(...args: Parameters<ConnectionApplicationService['connectionTests']>) {
    return this.connections.connectionTests(...args)
  }

  hostClientDiagnostic(extensionId: ExtensionId) {
    return this.#hostClientDiagnostics.get(extensionId)
  }

  recordHostClientDiagnostic(
    extensionId: ExtensionId,
    diagnostic: {
      readonly revisionId: ExtensionRevisionId
      readonly status: 'loaded' | 'failed'
      readonly message?: string
    },
  ): void {
    this.#hostClientDiagnostics.set(extensionId, { ...diagnostic, observedAt: this.#now() })
  }
  listConnectionAdapters(...args: Parameters<ConnectionApplicationService['listConnectionAdapters']>) {
    return this.connections.listConnectionAdapters(...args)
  }

  createConnection(...args: Parameters<ConnectionApplicationService['createConnection']>) {
    return this.connections.createConnection(...args)
  }

  updateConnectionAlias(...args: Parameters<ConnectionApplicationService['updateConnectionAlias']>) {
    return this.connections.updateConnectionAlias(...args)
  }

  updateConnectionActivityTriggerDefaults(
    ...args: Parameters<ConnectionApplicationService['updateConnectionActivityTriggerDefaults']>
  ) {
    return this.connections.updateConnectionActivityTriggerDefaults(...args)
  }

  updateConnectionConfiguration(...args: Parameters<ConnectionApplicationService['updateConnectionConfiguration']>) {
    return this.connections.updateConnectionConfiguration(...args)
  }

  startConnectionLogin(...args: Parameters<ConnectionApplicationService['startConnectionLogin']>) {
    return this.connections.startConnectionLogin(...args)
  }

  getConnectionLogin(...args: Parameters<ConnectionApplicationService['getConnectionLogin']>) {
    return this.connections.getConnectionLogin(...args)
  }

  cancelConnectionLogin(...args: Parameters<ConnectionApplicationService['cancelConnectionLogin']>) {
    return this.connections.cancelConnectionLogin(...args)
  }

  deleteConnection(...args: Parameters<ConnectionApplicationService['deleteConnection']>) {
    return this.connections.deleteConnection(...args)
  }

  restoreConnection(...args: Parameters<ConnectionApplicationService['restoreConnection']>) {
    return this.connections.restoreConnection(...args)
  }

  testConnection(...args: Parameters<ConnectionApplicationService['testConnection']>) {
    return this.connections.testConnection(...args)
  }

  connectionCapabilities(...args: Parameters<ConnectionApplicationService['connectionCapabilities']>) {
    return this.connections.connectionCapabilities(...args)
  }

  registerAdapter(...args: Parameters<ConnectionApplicationService['registerAdapter']>) {
    return this.connections.registerAdapter(...args)
  }

  installHostExtension(input: Parameters<ExtensionLifecycleCoordinator['install']>[0]) {
    return this.extensions.install(input)
  }

  updateHostExtensionConfig(...args: Parameters<ExtensionLifecycleCoordinator['updateHostConfig']>) {
    return this.extensions.updateHostConfig(...args)
  }

  updateHostUiPagePreferences(input: Omit<Parameters<SqliteCoreRepository['updateHostUiPagePreferences']>[0], 'now'>) {
    return this.repository.updateHostUiPagePreferences({ ...input, now: this.#now() })
  }

  /** Uninstalls the Extension and then deletes the credentials only its configurations referenced. */
  async uninstallHostExtension(extensionId: ExtensionId): Promise<void> {
    const installation = this.repository.getHostInstallation(extensionId)
    const activations = this.repository.listActivations().filter((activation) => activation.extensionId === extensionId)
    const references = [
      ...this.#secretReferences(activations, 'agent'),
      ...(installation === undefined ? [] : this.#secretReferences([installation], 'host')),
    ]
    await this.extensions.uninstall(extensionId)
    await this.#deleteCredentials(references)
  }
  mountAdapterConnections(...args: Parameters<ConnectionApplicationService['mountAdapterConnections']>) {
    return this.connections.mountAdapterConnections(...args)
  }

  stopAdapterConnections(...args: Parameters<ConnectionApplicationService['stopAdapterConnections']>) {
    return this.connections.stopAdapterConnections(...args)
  }

  dispose(): Promise<void> {
    return (this.#disposePromise ??= this.#dispose())
  }

  async #dispose(): Promise<void> {
    if (this.#reviewWatch !== undefined) clearInterval(this.#reviewWatch)
    if (this.#subConversationSweep !== undefined) clearInterval(this.#subConversationSweep)
    await this.#candidateVerifier?.dispose()
    this.#disposed = true
    await this.#jobScheduler.dispose()
    this.addons.dispose()
    this.#localSpeech.dispose()
    await this.#disposePrograms()
    await this.retrieval.dispose()
    await this.extensionFiles.dispose()
    await this.#previewFiles.dispose()
    await this.commands.dispose()
    await this.authoring.dispose()
    await this.extensionService.dispose()
    const failures: unknown[] = []
    this.#unsubscribeDynamicApproval()
    this.connections.clearObservers()
    for (const operation of [
      () => this.channels.dispose(),
      () => this.sessions.dispose(),
      () => this.extensions.dispose(),
    ]) {
      try {
        await operation()
      } catch (error) {
        failures.push(error)
      }
    }
    const stopped = await this.connections.stopAll()
    for (const outcome of stopped) if (outcome.status === 'rejected') failures.push(outcome.reason)
    try {
      await this.host.dispose()
    } catch (error) {
      failures.push(error)
    }
    try {
      await this.dshPluginInstaller.dispose()
    } catch (error) {
      failures.push(error)
    }
    const handles = await this.connections.disposeRegistrations()
    for (const outcome of handles) if (outcome.status === 'rejected') failures.push(outcome.reason)
    this.#hostClientDiagnostics.clear()
    this.#unsubscribeLogFacts?.()
    await this.feedback.dispose()
    this.#database.close()
    if (failures.length) throw new AggregateError(failures, 'Nekro Runtime disposal failed.')
  }
}

export { AcpJournal } from './acp.js'
import { createCommandRepository, type CommandRepository } from './repositories/commands.js'
export { COMMAND_EXECUTION_RETAIN } from './repositories/commands.js'
export type { CommandRepository } from './repositories/commands.js'
import type { AdapterRuntimeStateStore } from '@nekro-nxt/adapter-sdk'
import type { AgentRevisionRecord, ChannelReferenceRecord, CoreRepository } from '@nekro-nxt/core'
import type { AgentRevisionId, ChannelId, JsonValue } from '@nekro-nxt/contracts'
import type { AssetAccessRepository } from '@nekro-nxt/core'
import type { ChannelHistoryRepository, RuntimeRepository } from '@nekro-nxt/channel-runtime'
import type { AuthoringRepository, ExtensionRepository, HostUiRepository } from '@nekro-nxt/extension-runtime'
import { eq } from 'drizzle-orm'
import type { CoreDatabase } from './database.js'
import { systemSettings, workTreeOrder } from './schema.js'
import { createAgentsRepository } from './repositories/agents.js'
import { createChannelsRepository } from './repositories/channels.js'
import { createOutboxRepository } from './repositories/outbox.js'
import { createRuntimeRepository, type DshSessionStorageRetirementInput } from './repositories/runtime.js'
import { createExtensionsRepository } from './repositories/extensions.js'
import { createAssetsRepository } from './repositories/assets.js'
import { createDshPluginRepository, type DshPluginRepository } from './repositories/dsh-plugins.js'
import { createAuthoringRepository } from './repositories/authoring.js'
import { createExtensionStorageRepository, type ExtensionStorageRepository } from './repositories/extension-storage.js'
import { createExtensionLibraryRepository, type ExtensionLibraryRepository } from './repositories/extension-library.js'
import { createExtensionIndexRepository, type ExtensionIndexRepository } from './repositories/extension-index.js'
import { createExtensionJobsRepository, type ExtensionJobsRepository } from './repositories/extension-jobs.js'
import { createInboundHooksRepository, type InboundHooksRepository } from './repositories/inbound-hooks.js'
import {
  createOutboundProcessingRepository,
  type OutboundProcessingRepository,
} from './repositories/outbound-processing.js'
import {
  createChannelMemberNotesRepository,
  type ChannelMemberNotesRepository,
} from './repositories/channel-member-notes.js'
import { createSubConversationsRepository, type SubConversationsRepository } from './repositories/sub-conversations.js'
import {
  createChannelContextPoliciesRepository,
  type ChannelContextPoliciesRepository,
} from './repositories/channel-context-policies.js'
import { createChannelPromptsRepository, type ChannelPromptsRepository } from './repositories/channel-prompts.js'
import { createExtensionSourcesRepository } from './repositories/extension-sources.js'
export type { ExtensionRevisionReleaseRecord, ExtensionCommunityLinkRecord } from './repositories/extension-sources.js'
import { createExtensionGovernanceRepository } from './repositories/extension-governance.js'
export type {
  ExtensionDataSnapshotSummary,
  ExtensionRequestRecord,
  ExtensionRequestStatus,
  InstanceAdministratorRecord,
} from './repositories/extension-governance.js'
export type { ChannelMemberNoteRecord } from './repositories/channel-member-notes.js'
export type { SubConversationRecord } from './repositories/sub-conversations.js'
import { createProjectionRepository, type ProjectionRepository } from './repositories/projections.js'
import {
  createChannelHistoryPurgeRepository,
  type ChannelHistoryPurgeRepository,
} from './repositories/channel-history-purge.js'
import { createCredentialsRepository, type CredentialsRepository } from './repositories/credentials.js'
import { createLinkedAccountsRepository, type LinkedAccountsRepository } from './repositories/linked-accounts.js'
export type {
  LegacyGithubCredentialRecord,
  LinkedAccountImport,
  LinkedAccountRecord,
  LinkedAccountsRepository,
  LinkedAccountUseRecord,
} from './repositories/linked-accounts.js'
import {
  createExtensionConfigVersionsRepository,
  type ExtensionConfigVersionsRepository,
} from './repositories/extension-config-versions.js'
export type {
  ExtensionConfigOwner,
  ExtensionConfigVersionRecord,
  ExtensionConfigVersionSource,
  ExtensionConfigVersionsRepository,
} from './repositories/extension-config-versions.js'
export {
  CREDENTIAL_USES_KEEP,
  CREDENTIAL_USES_MAX_AGE_MS,
  type CredentialConsumerKind,
  type CredentialRecord,
  type CredentialsRepository,
  type CredentialUseRecord,
} from './repositories/credentials.js'
import {
  createCommunityFeedbackRepository,
  type CommunityFeedbackRepository,
} from './repositories/community-feedback.js'
export type { CommunityFeedbackRepository, CommunityFeedbackIdentity } from './repositories/community-feedback.js'

export * from './backup.js'
export * from './database.js'
export * from './dsh-session-storage.js'
export * from './host-security.js'
export * from './schema.js'
export * from './row-schemas.js'
export type { DshSessionStorageRetirementInput, DshSessionStorageRetirementReport } from './repositories/runtime.js'
export type { DshPluginRepository } from './repositories/dsh-plugins.js'
export type { ExtensionStorageRepository } from './repositories/extension-storage.js'
export { ExtensionStorageQuotaError } from './repositories/extension-storage.js'
export {
  ExtensionLibraryQuotaError,
  type ExtensionLibraryAssetRecord,
  type ExtensionLibraryRepository,
} from './repositories/extension-library.js'
export {
  EXTENSION_INDEX_KEYWORD_COLUMNS,
  type ExtensionIndexCondition,
  type ExtensionIndexEmbeddingCandidate,
  type ExtensionIndexKeywordHit,
  type ExtensionIndexRepository,
  type ExtensionIndexStoredVector,
} from './repositories/extension-index.js'
export type { ExtensionJobsRepository, ExtensionJobRecord } from './repositories/extension-jobs.js'
export type { InboundHooksRepository, InboundHookDecisionRecord } from './repositories/inbound-hooks.js'
export type { OutboundProcessingRepository, OutboundProcessingRecord } from './repositories/outbound-processing.js'
export {
  ChannelPromptConflictError,
  type ChannelPromptAuthor,
  type ChannelPromptKind,
  type ChannelPromptRecord,
  type ChannelPromptRevisionRecord,
  type ChannelPromptsRepository,
} from './repositories/channel-prompts.js'
export { OutboundResolutionError } from './repositories/projections.js'
export {
  ChannelHistoryPurgeBlockedError,
  type ChannelHistoryPurgeOptions,
  type ChannelHistoryPurgePreview,
  type ChannelHistoryPurgeRepository,
  type ChannelHistoryPurgeResult,
} from './repositories/channel-history-purge.js'
export type {
  ChannelReadPosition,
  OutboundResolutionRecord,
  ProjectionRepository,
  UnsettledOutboundRecord,
} from './repositories/projections.js'

type CurrentRepository = CoreRepository &
  RuntimeRepository &
  ChannelHistoryRepository &
  AdapterRuntimeStateStore &
  ExtensionRepository &
  HostUiRepository &
  AuthoringRepository &
  AssetAccessRepository

/** Typed Drizzle façade. Domain implementations stay separate and share one immediate-transaction database. */
export type WorkTreeOrderRecord = {
  readonly agentIds: readonly string[]
  readonly channelIdsByAgent: Readonly<Record<string, readonly string[]>>
  readonly unboundChannelIds: readonly string[]
}

export type SystemSettingRecord = {
  readonly key: string
  readonly value: JsonValue
  readonly revision: number
  readonly updatedAt: number
}

const emptyWorkTreeOrder = (): WorkTreeOrderRecord => ({
  agentIds: [],
  channelIdsByAgent: {},
  unboundChannelIds: [],
})

export class SqliteCoreRepository implements CurrentRepository {
  readonly #database: CoreDatabase
  readonly commands: CommandRepository
  readonly communityFeedback: CommunityFeedbackRepository
  readonly #db
  readonly #agents
  readonly #channels
  readonly #runtime
  readonly #outbox
  readonly #extensions
  readonly #assets
  readonly #dshPlugins
  readonly #authoring
  readonly #extensionStorage
  readonly #extensionJobs
  readonly #inboundHooks
  readonly #channelPrompts
  readonly #channelContextPolicies
  readonly #channelMemberNotes
  readonly #subConversations
  readonly #extensionSources
  readonly #governance
  /** Client workspace read models: read positions, activity, attention dismissals and delivery resolutions. */
  readonly projections: ProjectionRepository
  /** Physical removal of one channel's message history (「彻底清除」). */
  readonly channelHistory: ChannelHistoryPurgeRepository
  /** Assets each extension keeps for use in any channel. */
  readonly extensionLibrary: ExtensionLibraryRepository
  /** Extension search collections: documents, keywords, filter values and vectors. */
  readonly extensionIndex: ExtensionIndexRepository
  /** Named credentials and their recorded uses. */
  readonly credentials: CredentialsRepository
  /** Linked third-party accounts and their recorded uses. */
  readonly linkedAccounts: LinkedAccountsRepository
  /** Saved states of extension configuration. */
  readonly extensionConfigVersions: ExtensionConfigVersionsRepository
  /** What outbound processors did to the agent's messages, and the order they run in for each agent. */
  readonly outboundProcessing: OutboundProcessingRepository

  constructor(
    database: CoreDatabase,
    readonly beforeModelReferenceCommit?: (revision: AgentRevisionRecord) => void,
  ) {
    this.#database = database
    this.commands = createCommandRepository(database.db)
    this.#db = database.db
    this.communityFeedback = createCommunityFeedbackRepository(database.db)
    this.#agents = createAgentsRepository(database.db)
    this.#channels = createChannelsRepository(database.db)
    this.#runtime = createRuntimeRepository(database.db)
    this.#outbox = createOutboxRepository(database.db)
    this.#extensions = createExtensionsRepository(database.db)
    this.#assets = createAssetsRepository(database.db)
    this.#dshPlugins = createDshPluginRepository(database.db)
    this.#authoring = createAuthoringRepository(database.db)
    this.#extensionStorage = createExtensionStorageRepository(database.db)
    this.extensionLibrary = createExtensionLibraryRepository(database.db)
    this.extensionIndex = createExtensionIndexRepository(database.db)
    this.#extensionJobs = createExtensionJobsRepository(database.db)
    this.#inboundHooks = createInboundHooksRepository(database.db)
    this.#channelPrompts = createChannelPromptsRepository(database.db)
    this.#channelContextPolicies = createChannelContextPoliciesRepository(database.db)
    this.#channelMemberNotes = createChannelMemberNotesRepository(database.db)
    this.#subConversations = createSubConversationsRepository(database.db)
    this.#extensionSources = createExtensionSourcesRepository(database.db)
    this.#governance = createExtensionGovernanceRepository(database.db)
    this.projections = createProjectionRepository(database.db)
    this.channelHistory = createChannelHistoryPurgeRepository(database.db)
    this.outboundProcessing = createOutboundProcessingRepository(database.db)
    this.credentials = createCredentialsRepository(database.db)
    this.linkedAccounts = createLinkedAccountsRepository(database.db)
    this.extensionConfigVersions = createExtensionConfigVersionsRepository(database.db)
  }

  getWorkTreeOrder(): WorkTreeOrderRecord {
    const row = this.#db.select().from(workTreeOrder).where(eq(workTreeOrder.id, 1)).get()
    if (!row) return emptyWorkTreeOrder()
    return {
      agentIds: row.agentIds,
      channelIdsByAgent: row.channelIdsByAgent,
      unboundChannelIds: row.unboundChannelIds,
    }
  }

  putWorkTreeOrder(order: WorkTreeOrderRecord): WorkTreeOrderRecord {
    this.#db
      .insert(workTreeOrder)
      .values({
        id: 1,
        agentIds: order.agentIds,
        channelIdsByAgent: order.channelIdsByAgent,
        unboundChannelIds: order.unboundChannelIds,
      })
      .onConflictDoUpdate({
        target: workTreeOrder.id,
        set: {
          agentIds: order.agentIds,
          channelIdsByAgent: order.channelIdsByAgent,
          unboundChannelIds: order.unboundChannelIds,
        },
      })
      .run()
    return order
  }

  probeReadiness(force = false): void {
    this.#database.probeReadiness(force)
  }

  getSystemSetting(key: string): SystemSettingRecord | undefined {
    const normalizedKey = key.trim()
    if (!normalizedKey) throw new TypeError('System setting key must not be empty.')
    return this.#db.select().from(systemSettings).where(eq(systemSettings.key, normalizedKey)).get()
  }

  putSystemSetting(
    key: string,
    value: JsonValue,
    expectedRevision: number | undefined,
    updatedAt: number,
  ): SystemSettingRecord {
    const normalizedKey = key.trim()
    if (!normalizedKey) throw new TypeError('System setting key must not be empty.')
    if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) {
      throw new TypeError('System setting updatedAt must be a non-negative integer.')
    }
    return this.#db.transaction((transaction) => {
      const current = transaction.select().from(systemSettings).where(eq(systemSettings.key, normalizedKey)).get()
      if (current?.revision !== expectedRevision || (current === undefined && expectedRevision !== undefined)) {
        throw new Error('System setting revision conflict.')
      }
      const record: SystemSettingRecord = {
        key: normalizedKey,
        value,
        revision: (current?.revision ?? 0) + 1,
        updatedAt,
      }
      transaction
        .insert(systemSettings)
        .values(record)
        .onConflictDoUpdate({
          target: systemSettings.key,
          set: { value: record.value, revision: record.revision, updatedAt: record.updatedAt },
        })
        .run()
      return record
    })
  }

  readonly createAgent = (...args: Parameters<CoreRepository['createAgent']>) => {
    this.beforeModelReferenceCommit?.(args[0].revision)
    return this.#agents.createAgent(...args)
  }
  readonly createAgentWithChannel = (...args: Parameters<CoreRepository['createAgentWithChannel']>) => {
    this.beforeModelReferenceCommit?.(args[0].revision)
    return this.#agents.createAgentWithChannel(...args)
  }
  readonly tombstoneAgent = (...args: Parameters<CoreRepository['tombstoneAgent']>) =>
    this.#agents.tombstoneAgent(...args)
  readonly updateAgentAppearance = (...args: Parameters<CoreRepository['updateAgentAppearance']>) =>
    this.#agents.updateAgentAppearance(...args)
  readonly getAgent = (...args: Parameters<CoreRepository['getAgent']>) => this.#agents.getAgent(...args)
  readonly listAgents = (...args: Parameters<CoreRepository['listAgents']>) => this.#agents.listAgents(...args)
  readonly getAgentRevision = (...args: Parameters<CoreRepository['getAgentRevision']>) =>
    this.#agents.getAgentRevision(...args)
  readonly getAgentRevisionByDigest = (...args: Parameters<CoreRepository['getAgentRevisionByDigest']>) =>
    this.#agents.getAgentRevisionByDigest(...args)
  readonly listAgentRevisions = (...args: Parameters<CoreRepository['listAgentRevisions']>) =>
    this.#agents.listAgentRevisions(...args)
  readonly getNextAgentRevisionNumber = (...args: Parameters<CoreRepository['getNextAgentRevisionNumber']>) =>
    this.#agents.getNextAgentRevisionNumber(...args)
  readonly appendAgentRevision = (...args: Parameters<CoreRepository['appendAgentRevision']>) => {
    this.beforeModelReferenceCommit?.(args[1])
    return this.#agents.appendAgentRevision(...args)
  }
  readonly activateAgentRevision = (...args: Parameters<CoreRepository['activateAgentRevision']>) => {
    this.beforeModelReferenceCommit?.(args[1])
    return this.#agents.activateAgentRevision(...args)
  }

  readonly createConnection = (...args: Parameters<CoreRepository['createConnection']>) =>
    this.#channels.createConnection(...args)
  readonly updateConnectionAlias = (...args: Parameters<CoreRepository['updateConnectionAlias']>) =>
    this.#channels.updateConnectionAlias(...args)
  readonly updateConnectionConfig = (...args: Parameters<CoreRepository['updateConnectionConfig']>) =>
    this.#channels.updateConnectionConfig(...args)
  readonly updateConnectionProvisioning = (...args: Parameters<CoreRepository['updateConnectionProvisioning']>) =>
    this.#channels.updateConnectionProvisioning(...args)
  readonly updateConnectionActivityTriggerDefaults = (
    ...args: Parameters<CoreRepository['updateConnectionActivityTriggerDefaults']>
  ) => this.#channels.updateConnectionActivityTriggerDefaults(...args)
  readonly archiveConnection = (...args: Parameters<CoreRepository['archiveConnection']>) =>
    this.#channels.archiveConnection(...args)
  readonly restoreConnection = (...args: Parameters<CoreRepository['restoreConnection']>) =>
    this.#channels.restoreConnection(...args)
  readonly purgeConnection = (...args: Parameters<CoreRepository['purgeConnection']>) =>
    this.#channels.purgeConnection(...args)
  readonly getConnection = (...args: Parameters<CoreRepository['getConnection']>) =>
    this.#channels.getConnection(...args)
  readonly getArchivedConnection = (...args: Parameters<CoreRepository['getArchivedConnection']>) =>
    this.#channels.getArchivedConnection(...args)
  readonly listArchivedConnections = (...args: Parameters<CoreRepository['listArchivedConnections']>) =>
    this.#channels.listArchivedConnections(...args)
  readonly listConnectionIdsByAdapter = (...args: Parameters<CoreRepository['listConnectionIdsByAdapter']>) =>
    this.#channels.listConnectionIdsByAdapter(...args)
  readonly appendConnectionEvent = (...args: Parameters<CoreRepository['appendConnectionEvent']>) =>
    this.#channels.appendConnectionEvent(...args)
  readonly listConnectionEvents = (...args: Parameters<CoreRepository['listConnectionEvents']>) =>
    this.#channels.listConnectionEvents(...args)
  readonly createChannel = (...args: Parameters<CoreRepository['createChannel']>) =>
    this.#channels.createChannel(...args)
  readonly ensureChannel = (...args: Parameters<CoreRepository['ensureChannel']>) =>
    this.#channels.ensureChannel(...args)
  readonly tombstoneChannel = (...args: Parameters<CoreRepository['tombstoneChannel']>) =>
    this.#channels.tombstoneChannel(...args)
  readonly updateChannelDisplayName = (...args: Parameters<CoreRepository['updateChannelDisplayName']>) =>
    this.#channels.updateChannelDisplayName(...args)
  readonly getChannel = (...args: Parameters<CoreRepository['getChannel']>) => this.#channels.getChannel(...args)
  readonly getChannelReference = (id: ChannelId): ChannelReferenceRecord | undefined =>
    this.#channels.getChannelReference(id)
  readonly getChannelByPlatformId = (...args: Parameters<CoreRepository['getChannelByPlatformId']>) =>
    this.#channels.getChannelByPlatformId(...args)
  readonly listChannelIdsByConnection = (...args: Parameters<CoreRepository['listChannelIdsByConnection']>) =>
    this.#channels.listChannelIdsByConnection(...args)
  readonly ensurePlatformIdentity = (...args: Parameters<CoreRepository['ensurePlatformIdentity']>) =>
    this.#channels.ensurePlatformIdentity(...args)
  readonly getPlatformIdentity = (...args: Parameters<CoreRepository['getPlatformIdentity']>) =>
    this.#channels.getPlatformIdentity(...args)
  readonly markAccountIdentity = (...args: Parameters<CoreRepository['markAccountIdentity']>) =>
    this.#channels.markAccountIdentity(...args)
  readonly getAccountIdentity = (...args: Parameters<CoreRepository['getAccountIdentity']>) =>
    this.#channels.getAccountIdentity(...args)
  readonly findSelfChannelMember = (...args: Parameters<CoreRepository['findSelfChannelMember']>) =>
    this.#channels.findSelfChannelMember(...args)
  readonly listPlatformUsers = (...args: Parameters<CoreRepository['listPlatformUsers']>) =>
    this.#channels.listPlatformUsers(...args)
  readonly ensureChannelMember = (...args: Parameters<CoreRepository['ensureChannelMember']>) =>
    this.#channels.ensureChannelMember(...args)
  readonly getChannelMember = (...args: Parameters<CoreRepository['getChannelMember']>) =>
    this.#channels.getChannelMember(...args)
  readonly getChannelMemberByIdentity = (...args: Parameters<CoreRepository['getChannelMemberByIdentity']>) =>
    this.#channels.getChannelMemberByIdentity(...args)
  readonly replaceBinding = (...args: Parameters<CoreRepository['replaceBinding']>) =>
    this.#channels.replaceBinding(...args)
  readonly clearBinding = (...args: Parameters<CoreRepository['clearBinding']>) => this.#channels.clearBinding(...args)
  readonly getBinding = (...args: Parameters<CoreRepository['getBinding']>) => this.#channels.getBinding(...args)
  readonly listBindings = (...args: Parameters<CoreRepository['listBindings']>) => this.#channels.listBindings(...args)
  readonly appendChannelEvent = (...args: Parameters<CoreRepository['appendChannelEvent']>) =>
    this.#channels.appendChannelEvent(...args)
  readonly getChannelEvent = (...args: Parameters<CoreRepository['getChannelEvent']>) =>
    this.#channels.getChannelEvent(...args)
  readonly listChannelEvents = (...args: Parameters<CoreRepository['listChannelEvents']>) =>
    this.#channels.listChannelEvents(...args)
  readonly resolvePlatformMessage = (...args: Parameters<CoreRepository['resolvePlatformMessage']>) =>
    this.#channels.resolvePlatformMessage(...args)
  readonly resolveLogicalMessage = (...args: Parameters<CoreRepository['resolveLogicalMessage']>) =>
    this.#channels.resolveLogicalMessage(...args)
  readonly resolveLogicalMessagePlatformId = (...args: Parameters<CoreRepository['resolveLogicalMessagePlatformId']>) =>
    this.#channels.resolveLogicalMessagePlatformId(...args)

  #assertEpisodeModelReference(revisionId: AgentRevisionId): void {
    if (!this.beforeModelReferenceCommit) return
    const revision = this.#agents.getAgentRevision(revisionId)
    if (!revision) throw new Error(`Agent revision does not exist: ${revisionId}`)
    this.beforeModelReferenceCommit(revision)
  }

  readonly getEpisode = (...args: Parameters<RuntimeRepository['getEpisode']>) => this.#runtime.getEpisode(...args)
  readonly getActiveEpisode = (...args: Parameters<RuntimeRepository['getActiveEpisode']>) =>
    this.#runtime.getActiveEpisode(...args)
  readonly listRecoverableEpisodes = (...args: Parameters<RuntimeRepository['listRecoverableEpisodes']>) =>
    this.#runtime.listRecoverableEpisodes(...args)
  readonly listActiveEpisodesForAgent = (...args: Parameters<RuntimeRepository['listActiveEpisodesForAgent']>) =>
    this.#runtime.listActiveEpisodesForAgent(...args)
  readonly retireDshSessionEpisodes = (input: DshSessionStorageRetirementInput) =>
    this.#runtime.retireDshSessionEpisodes(input)
  readonly getDshSessionStorageRetirement = (migrationId: string) =>
    this.#runtime.getDshSessionStorageRetirement(migrationId)
  readonly getEpisodeHandoffTo = (...args: Parameters<RuntimeRepository['getEpisodeHandoffTo']>) =>
    this.#runtime.getEpisodeHandoffTo(...args)
  readonly createEpisode = (...args: Parameters<RuntimeRepository['createEpisode']>) => {
    this.#assertEpisodeModelReference(args[0].agentRevisionId)
    return this.#runtime.createEpisode(...args)
  }
  readonly activateEpisode = (...args: Parameters<RuntimeRepository['activateEpisode']>) =>
    this.#runtime.activateEpisode(...args)
  readonly updateEpisodeRevision = (...args: Parameters<RuntimeRepository['updateEpisodeRevision']>) => {
    this.#assertEpisodeModelReference(args[2])
    return this.#runtime.updateEpisodeRevision(...args)
  }
  readonly closeEpisode = (...args: Parameters<RuntimeRepository['closeEpisode']>) =>
    this.#runtime.closeEpisode(...args)
  readonly commitEpisodeRollover = (...args: Parameters<RuntimeRepository['commitEpisodeRollover']>) => {
    this.#assertEpisodeModelReference(args[0].nextEpisode.agentRevisionId)
    return this.#runtime.commitEpisodeRollover(...args)
  }
  readonly failEpisode = (...args: Parameters<RuntimeRepository['failEpisode']>) => this.#runtime.failEpisode(...args)
  readonly createAdmission = (...args: Parameters<RuntimeRepository['createAdmission']>) =>
    this.#runtime.createAdmission(...args)
  readonly listRecoverableAdmissions = (...args: Parameters<RuntimeRepository['listRecoverableAdmissions']>) =>
    this.#runtime.listRecoverableAdmissions(...args)
  readonly listAdmittedEvents = (...args: Parameters<RuntimeRepository['listAdmittedEvents']>) =>
    this.#runtime.listAdmittedEvents(...args)
  readonly listUnadmittedEvents = (...args: Parameters<RuntimeRepository['listUnadmittedEvents']>) =>
    this.#runtime.listUnadmittedEvents(...args)
  readonly isEventAdmitted = (...args: Parameters<RuntimeRepository['isEventAdmitted']>) =>
    this.#runtime.isEventAdmitted(...args)
  readonly claimAdmission = (...args: Parameters<RuntimeRepository['claimAdmission']>) =>
    this.#runtime.claimAdmission(...args)
  readonly completeAdmission = (...args: Parameters<RuntimeRepository['completeAdmission']>) =>
    this.#runtime.completeAdmission(...args)

  readonly findOutboundByClientRequest = (...args: Parameters<RuntimeRepository['findOutboundByClientRequest']>) =>
    this.#outbox.findOutboundByClientRequest(...args)
  readonly findOutboundByNoticeKey = (noticeKey: string) => this.#outbox.findOutboundByNoticeKey(noticeKey)
  readonly findOutboundByLogicalMessageId = (
    ...args: Parameters<RuntimeRepository['findOutboundByLogicalMessageId']>
  ) => this.#outbox.findOutboundByLogicalMessageId(...args)
  readonly createOutboundPlan = (...args: Parameters<RuntimeRepository['createOutboundPlan']>) =>
    this.#outbox.createOutboundPlan(...args)
  readonly markIntentSending = (...args: Parameters<RuntimeRepository['markIntentSending']>) =>
    this.#outbox.markIntentSending(...args)
  readonly markDeliverySending = (...args: Parameters<RuntimeRepository['markDeliverySending']>) =>
    this.#outbox.markDeliverySending(...args)
  readonly recordDeliveryReceipt = (...args: Parameters<RuntimeRepository['recordDeliveryReceipt']>) =>
    this.#outbox.recordDeliveryReceipt(...args)
  readonly completeOutboundIntent = (...args: Parameters<RuntimeRepository['completeOutboundIntent']>) =>
    this.#outbox.completeOutboundIntent(...args)
  readonly getOutbound = (...args: Parameters<RuntimeRepository['getOutbound']>) => this.#outbox.getOutbound(...args)
  readonly listUnsettledOutboundIds = (...args: Parameters<RuntimeRepository['listUnsettledOutboundIds']>) =>
    this.#outbox.listUnsettledOutboundIds(...args)
  readonly listChannelHistory = (...args: Parameters<ChannelHistoryRepository['listChannelHistory']>) =>
    this.#outbox.listChannelHistory(...args)
  readonly getChannelHistoryEntryByLogicalMessageId = (
    ...args: Parameters<ChannelHistoryRepository['getChannelHistoryEntryByLogicalMessageId']>
  ) => this.#outbox.getChannelHistoryEntryByLogicalMessageId(...args)
  readonly listEpisodeHistory = (...args: Parameters<ChannelHistoryRepository['listEpisodeHistory']>) =>
    this.#outbox.listEpisodeHistory(...args)
  readonly searchChannelHistory = (...args: Parameters<ChannelHistoryRepository['searchChannelHistory']>) =>
    this.#outbox.searchChannelHistory(...args)

  readonly load = (...args: Parameters<AdapterRuntimeStateStore['load']>) => this.#runtime.load(...args)
  readonly save = (...args: Parameters<AdapterRuntimeStateStore['save']>) => this.#runtime.save(...args)
  readonly clear = (...args: Parameters<AdapterRuntimeStateStore['clear']>) => this.#runtime.clear(...args)

  readonly listAuthoringTasks = (...args: Parameters<AuthoringRepository['listAuthoringTasks']>) =>
    this.#authoring.listAuthoringTasks(...args)
  readonly listRecoverableAuthoringTasks = (
    ...args: Parameters<AuthoringRepository['listRecoverableAuthoringTasks']>
  ) => this.#authoring.listRecoverableAuthoringTasks(...args)
  readonly getAuthoringTask = (...args: Parameters<AuthoringRepository['getAuthoringTask']>) =>
    this.#authoring.getAuthoringTask(...args)
  readonly getAuthoringTaskByPlugin = (...args: Parameters<AuthoringRepository['getAuthoringTaskByPlugin']>) =>
    this.#authoring.getAuthoringTaskByPlugin(...args)
  readonly getOpenRevisionTask = (...args: Parameters<AuthoringRepository['getOpenRevisionTask']>) =>
    this.#authoring.getOpenRevisionTask(...args)
  readonly listAuthoringAttempts = (...args: Parameters<AuthoringRepository['listAuthoringAttempts']>) =>
    this.#authoring.listAuthoringAttempts(...args)
  readonly getAuthoringAttempt = (...args: Parameters<AuthoringRepository['getAuthoringAttempt']>) =>
    this.#authoring.getAuthoringAttempt(...args)
  readonly listAuthoringEvents = (...args: Parameters<AuthoringRepository['listAuthoringEvents']>) =>
    this.#authoring.listAuthoringEvents(...args)
  readonly createAuthoringTask = (...args: Parameters<AuthoringRepository['createAuthoringTask']>) =>
    this.#authoring.createAuthoringTask(...args)
  readonly appendAuthoringAttempt = (...args: Parameters<AuthoringRepository['appendAuthoringAttempt']>) =>
    this.#authoring.appendAuthoringAttempt(...args)
  readonly updateAuthoringAttempt = (...args: Parameters<AuthoringRepository['updateAuthoringAttempt']>) =>
    this.#authoring.updateAuthoringAttempt(...args)
  readonly updateAuthoringTask = (...args: Parameters<AuthoringRepository['updateAuthoringTask']>) =>
    this.#authoring.updateAuthoringTask(...args)
  readonly deleteAuthoringTask = (...args: Parameters<AuthoringRepository['deleteAuthoringTask']>) =>
    this.#authoring.deleteAuthoringTask(...args)

  readonly listExtensions = (...args: Parameters<ExtensionRepository['listExtensions']>) =>
    this.#extensions.listExtensions(...args)
  readonly getExtension = (...args: Parameters<ExtensionRepository['getExtension']>) =>
    this.#extensions.getExtension(...args)
  readonly updateExtensionDetails = (...args: Parameters<ExtensionRepository['updateExtensionDetails']>) =>
    this.#extensions.updateExtensionDetails(...args)
  readonly getExtensionBySlug = (...args: Parameters<ExtensionRepository['getExtensionBySlug']>) =>
    this.#extensions.getExtensionBySlug(...args)
  readonly listExtensionRevisions = (...args: Parameters<ExtensionRepository['listExtensionRevisions']>) =>
    this.#extensions.listExtensionRevisions(...args)
  readonly getExtensionRevision = (...args: Parameters<ExtensionRepository['getExtensionRevision']>) =>
    this.#extensions.getExtensionRevision(...args)
  readonly getExtensionRevisionByPayloadDigest = (
    ...args: Parameters<ExtensionRepository['getExtensionRevisionByPayloadDigest']>
  ) => this.#extensions.getExtensionRevisionByPayloadDigest(...args)
  readonly nextExtensionRevisionNumber = (...args: Parameters<ExtensionRepository['nextExtensionRevisionNumber']>) =>
    this.#extensions.nextExtensionRevisionNumber(...args)
  readonly saveExtensionRevision = (...args: Parameters<ExtensionRepository['saveExtensionRevision']>) =>
    this.#extensions.saveExtensionRevision(...args)
  readonly deleteExtension = (...args: Parameters<ExtensionRepository['deleteExtension']>) =>
    this.#extensions.deleteExtension(...args)
  readonly listKeptExtensionRevisionIds = (...args: Parameters<ExtensionRepository['listKeptExtensionRevisionIds']>) =>
    this.#extensions.listKeptExtensionRevisionIds(...args)
  readonly setExtensionRevisionKept = (...args: Parameters<ExtensionRepository['setExtensionRevisionKept']>) =>
    this.#extensions.setExtensionRevisionKept(...args)
  readonly deleteExtensionRevisions = (...args: Parameters<ExtensionRepository['deleteExtensionRevisions']>) =>
    this.#extensions.deleteExtensionRevisions(...args)
  readonly getExtensionRevisionVerification = (
    ...args: Parameters<ExtensionRepository['getExtensionRevisionVerification']>
  ) => this.#extensions.getExtensionRevisionVerification(...args)
  readonly getExtensionClientDiagnostic = (...args: Parameters<ExtensionRepository['getExtensionClientDiagnostic']>) =>
    this.#extensions.getExtensionClientDiagnostic(...args)
  readonly upsertExtensionClientDiagnostic = (
    ...args: Parameters<ExtensionRepository['upsertExtensionClientDiagnostic']>
  ) => this.#extensions.upsertExtensionClientDiagnostic(...args)
  readonly getActivation = (...args: Parameters<ExtensionRepository['getActivation']>) =>
    this.#extensions.getActivation(...args)
  readonly listActivations = (...args: Parameters<ExtensionRepository['listActivations']>) =>
    this.#extensions.listActivations(...args)
  readonly upsertActivation = (...args: Parameters<ExtensionRepository['upsertActivation']>) =>
    this.#extensions.upsertActivation(...args)
  readonly deleteActivation = (...args: Parameters<ExtensionRepository['deleteActivation']>) =>
    this.#extensions.deleteActivation(...args)
  readonly getHostInstallation = (...args: Parameters<ExtensionRepository['getHostInstallation']>) =>
    this.#extensions.getHostInstallation(...args)
  readonly listHostInstallations = (...args: Parameters<ExtensionRepository['listHostInstallations']>) =>
    this.#extensions.listHostInstallations(...args)
  readonly upsertHostInstallation = (...args: Parameters<ExtensionRepository['upsertHostInstallation']>) =>
    this.#extensions.upsertHostInstallation(...args)
  readonly deleteHostInstallation = (...args: Parameters<ExtensionRepository['deleteHostInstallation']>) =>
    this.#extensions.deleteHostInstallation(...args)
  readonly commitHostInstallationState = (...args: Parameters<HostUiRepository['commitHostInstallationState']>) =>
    this.#extensions.commitHostInstallationState(...args)
  readonly deleteHostInstallationState = (...args: Parameters<HostUiRepository['deleteHostInstallationState']>) =>
    this.#extensions.deleteHostInstallationState(...args)
  readonly listHostUiPageEntries = (...args: Parameters<HostUiRepository['listHostUiPageEntries']>) =>
    this.#extensions.listHostUiPageEntries(...args)
  readonly replaceHostUiExtensionPages = (...args: Parameters<HostUiRepository['replaceHostUiExtensionPages']>) =>
    this.#extensions.replaceHostUiExtensionPages(...args)
  readonly deleteHostUiExtensionPages = (...args: Parameters<HostUiRepository['deleteHostUiExtensionPages']>) =>
    this.#extensions.deleteHostUiExtensionPages(...args)
  readonly replaceHostUiDshPages = (...args: Parameters<HostUiRepository['replaceHostUiDshPages']>) =>
    this.#extensions.replaceHostUiDshPages(...args)
  readonly deleteHostUiDshPages = (...args: Parameters<HostUiRepository['deleteHostUiDshPages']>) =>
    this.#extensions.deleteHostUiDshPages(...args)
  readonly getHostUiPreferencesRevision = (...args: Parameters<HostUiRepository['getHostUiPreferencesRevision']>) =>
    this.#extensions.getHostUiPreferencesRevision(...args)
  readonly updateHostUiPagePreferences = (...args: Parameters<HostUiRepository['updateHostUiPagePreferences']>) =>
    this.#extensions.updateHostUiPagePreferences(...args)
  readonly getHostUiPermissionGrant = (...args: Parameters<HostUiRepository['getHostUiPermissionGrant']>) =>
    this.#extensions.getHostUiPermissionGrant(...args)
  readonly upsertHostUiPermissionGrant = (...args: Parameters<HostUiRepository['upsertHostUiPermissionGrant']>) =>
    this.#extensions.upsertHostUiPermissionGrant(...args)
  readonly deleteHostUiPermissionGrant = (...args: Parameters<HostUiRepository['deleteHostUiPermissionGrant']>) =>
    this.#extensions.deleteHostUiPermissionGrant(...args)
  readonly getHostUiDiagnostic = (...args: Parameters<HostUiRepository['getHostUiDiagnostic']>) =>
    this.#extensions.getHostUiDiagnostic(...args)
  readonly upsertHostUiDiagnostic = (...args: Parameters<HostUiRepository['upsertHostUiDiagnostic']>) =>
    this.#extensions.upsertHostUiDiagnostic(...args)
  readonly deleteHostUiDiagnosticsForExtension = (
    ...args: Parameters<HostUiRepository['deleteHostUiDiagnosticsForExtension']>
  ) => this.#extensions.deleteHostUiDiagnosticsForExtension(...args)

  readonly listDshPluginPackages = (...args: Parameters<DshPluginRepository['listDshPluginPackages']>) =>
    this.#dshPlugins.listDshPluginPackages(...args)
  readonly getDshPluginPackage = (...args: Parameters<DshPluginRepository['getDshPluginPackage']>) =>
    this.#dshPlugins.getDshPluginPackage(...args)
  readonly getDshPluginPackageByIdentity = (
    ...args: Parameters<DshPluginRepository['getDshPluginPackageByIdentity']>
  ) => this.#dshPlugins.getDshPluginPackageByIdentity(...args)
  readonly saveDshPluginPackage = (...args: Parameters<DshPluginRepository['saveDshPluginPackage']>) =>
    this.#dshPlugins.saveDshPluginPackage(...args)
  readonly deleteDshPluginPackage = (...args: Parameters<DshPluginRepository['deleteDshPluginPackage']>) =>
    this.#dshPlugins.deleteDshPluginPackage(...args)
  readonly listDshPluginEntries = (...args: Parameters<DshPluginRepository['listDshPluginEntries']>) =>
    this.#dshPlugins.listDshPluginEntries(...args)
  readonly getDshPluginEntry = (...args: Parameters<DshPluginRepository['getDshPluginEntry']>) =>
    this.#dshPlugins.getDshPluginEntry(...args)
  readonly updateDshPluginEntry = (...args: Parameters<DshPluginRepository['updateDshPluginEntry']>) =>
    this.#dshPlugins.updateDshPluginEntry(...args)
  readonly listDshPluginActivations = (...args: Parameters<DshPluginRepository['listDshPluginActivations']>) =>
    this.#dshPlugins.listDshPluginActivations(...args)
  readonly upsertDshPluginActivation = (...args: Parameters<DshPluginRepository['upsertDshPluginActivation']>) =>
    this.#dshPlugins.upsertDshPluginActivation(...args)
  readonly deleteDshPluginActivation = (...args: Parameters<DshPluginRepository['deleteDshPluginActivation']>) =>
    this.#dshPlugins.deleteDshPluginActivation(...args)
  readonly commitDshPluginActivationState = (
    ...args: Parameters<DshPluginRepository['commitDshPluginActivationState']>
  ) => this.#dshPlugins.commitDshPluginActivationState(...args)
  readonly deleteDshPluginActivationState = (
    ...args: Parameters<DshPluginRepository['deleteDshPluginActivationState']>
  ) => this.#dshPlugins.deleteDshPluginActivationState(...args)
  readonly getDshPluginDiagnostic = (...args: Parameters<DshPluginRepository['getDshPluginDiagnostic']>) =>
    this.#dshPlugins.getDshPluginDiagnostic(...args)
  readonly upsertDshPluginDiagnostic = (...args: Parameters<DshPluginRepository['upsertDshPluginDiagnostic']>) =>
    this.#dshPlugins.upsertDshPluginDiagnostic(...args)

  readonly ensureAsset = (...args: Parameters<AssetAccessRepository['ensureAsset']>) =>
    this.#assets.ensureAsset(...args)
  readonly grantAssetAccess = (...args: Parameters<AssetAccessRepository['grantAssetAccess']>) =>
    this.#assets.grantAssetAccess(...args)
  readonly getAssetById = (...args: Parameters<ReturnType<typeof createAssetsRepository>['getAssetById']>) =>
    this.#assets.getAssetById(...args)
  readonly canAccessAsset = (...args: Parameters<ReturnType<typeof createAssetsRepository>['canAccessAsset']>) =>
    this.#assets.canAccessAsset(...args)
  readonly revokeUnusedBrowserAsset = (
    ...args: Parameters<ReturnType<typeof createAssetsRepository>['revokeUnusedBrowserAsset']>
  ) => this.#assets.revokeUnusedBrowserAsset(...args)
  readonly expireBrowserAssets = (
    ...args: Parameters<ReturnType<typeof createAssetsRepository>['expireBrowserAssets']>
  ) => this.#assets.expireBrowserAssets(...args)
  readonly revokeUnusedAgentAsset = (
    ...args: Parameters<ReturnType<typeof createAssetsRepository>['revokeUnusedAgentAsset']>
  ) => this.#assets.revokeUnusedAgentAsset(...args)

  readonly getExtensionStorageEntry = (...args: Parameters<ExtensionStorageRepository['getExtensionStorageEntry']>) =>
    this.#extensionStorage.getExtensionStorageEntry(...args)
  readonly setExtensionStorageEntry = (...args: Parameters<ExtensionStorageRepository['setExtensionStorageEntry']>) =>
    this.#extensionStorage.setExtensionStorageEntry(...args)
  readonly deleteExtensionStorageEntry = (
    ...args: Parameters<ExtensionStorageRepository['deleteExtensionStorageEntry']>
  ) => this.#extensionStorage.deleteExtensionStorageEntry(...args)
  readonly listExtensionStorageEntries = (
    ...args: Parameters<ExtensionStorageRepository['listExtensionStorageEntries']>
  ) => this.#extensionStorage.listExtensionStorageEntries(...args)
  readonly extensionStorageUsage = (...args: Parameters<ExtensionStorageRepository['extensionStorageUsage']>) =>
    this.#extensionStorage.extensionStorageUsage(...args)

  readonly createExtensionJob = (...args: Parameters<ExtensionJobsRepository['createExtensionJob']>) =>
    this.#extensionJobs.createExtensionJob(...args)
  readonly getExtensionJob = (...args: Parameters<ExtensionJobsRepository['getExtensionJob']>) =>
    this.#extensionJobs.getExtensionJob(...args)
  readonly listExtensionJobs = (...args: Parameters<ExtensionJobsRepository['listExtensionJobs']>) =>
    this.#extensionJobs.listExtensionJobs(...args)
  readonly deleteExtensionJob = (...args: Parameters<ExtensionJobsRepository['deleteExtensionJob']>) =>
    this.#extensionJobs.deleteExtensionJob(...args)
  readonly deleteDeclaredJobsExcept = (...args: Parameters<ExtensionJobsRepository['deleteDeclaredJobsExcept']>) =>
    this.#extensionJobs.deleteDeclaredJobsExcept(...args)
  readonly listDueExtensionJobs = (...args: Parameters<ExtensionJobsRepository['listDueExtensionJobs']>) =>
    this.#extensionJobs.listDueExtensionJobs(...args)
  readonly recordExtensionJobFired = (...args: Parameters<ExtensionJobsRepository['recordExtensionJobFired']>) =>
    this.#extensionJobs.recordExtensionJobFired(...args)
  readonly setExtensionJobsPaused = (...args: Parameters<ExtensionJobsRepository['setExtensionJobsPaused']>) =>
    this.#extensionJobs.setExtensionJobsPaused(...args)
  readonly countExtensionJobs = (...args: Parameters<ExtensionJobsRepository['countExtensionJobs']>) =>
    this.#extensionJobs.countExtensionJobs(...args)
  readonly updateExtensionJob = (...args: Parameters<ExtensionJobsRepository['updateExtensionJob']>) =>
    this.#extensionJobs.updateExtensionJob(...args)
  readonly deleteFinishedExtensionJobs = (
    ...args: Parameters<ExtensionJobsRepository['deleteFinishedExtensionJobs']>
  ) => this.#extensionJobs.deleteFinishedExtensionJobs(...args)
  readonly listAllExtensionJobs = () => this.#extensionJobs.listAllExtensionJobs()

  readonly listExtensionRevisionReleases = (
    ...args: Parameters<ReturnType<typeof createExtensionSourcesRepository>['listExtensionRevisionReleases']>
  ) => this.#extensionSources.listExtensionRevisionReleases(...args)
  readonly getExtensionRevisionRelease = (
    ...args: Parameters<ReturnType<typeof createExtensionSourcesRepository>['getExtensionRevisionRelease']>
  ) => this.#extensionSources.getExtensionRevisionRelease(...args)
  readonly recordExtensionRevisionRelease = (
    ...args: Parameters<ReturnType<typeof createExtensionSourcesRepository>['recordExtensionRevisionRelease']>
  ) => this.#extensionSources.recordExtensionRevisionRelease(...args)
  readonly listExtensionCommunityLinks = (
    ...args: Parameters<ReturnType<typeof createExtensionSourcesRepository>['listExtensionCommunityLinks']>
  ) => this.#extensionSources.listExtensionCommunityLinks(...args)
  readonly getExtensionCommunityLink = (
    ...args: Parameters<ReturnType<typeof createExtensionSourcesRepository>['getExtensionCommunityLink']>
  ) => this.#extensionSources.getExtensionCommunityLink(...args)
  readonly upsertExtensionCommunityLink = (
    ...args: Parameters<ReturnType<typeof createExtensionSourcesRepository>['upsertExtensionCommunityLink']>
  ) => this.#extensionSources.upsertExtensionCommunityLink(...args)
  readonly dismissExtensionCommunityRelease = (
    ...args: Parameters<ReturnType<typeof createExtensionSourcesRepository>['dismissExtensionCommunityRelease']>
  ) => this.#extensionSources.dismissExtensionCommunityRelease(...args)
  readonly listInstanceAdministrators = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['listInstanceAdministrators']>
  ) => this.#governance.listInstanceAdministrators(...args)
  readonly isInstanceAdministrator = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['isInstanceAdministrator']>
  ) => this.#governance.isInstanceAdministrator(...args)
  readonly addInstanceAdministrator = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['addInstanceAdministrator']>
  ) => this.#governance.addInstanceAdministrator(...args)
  readonly removeInstanceAdministrator = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['removeInstanceAdministrator']>
  ) => this.#governance.removeInstanceAdministrator(...args)
  readonly createExtensionRequest = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['createExtensionRequest']>
  ) => this.#governance.createExtensionRequest(...args)
  readonly getExtensionRequest = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['getExtensionRequest']>
  ) => this.#governance.getExtensionRequest(...args)
  readonly listExtensionRequests = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['listExtensionRequests']>
  ) => this.#governance.listExtensionRequests(...args)
  readonly updateExtensionRequest = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['updateExtensionRequest']>
  ) => this.#governance.updateExtensionRequest(...args)
  readonly expireExtensionRequests = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['expireExtensionRequests']>
  ) => this.#governance.expireExtensionRequests(...args)
  readonly getExtensionDataVersion = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['getExtensionDataVersion']>
  ) => this.#governance.getExtensionDataVersion(...args)
  readonly setExtensionDataVersion = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['setExtensionDataVersion']>
  ) => this.#governance.setExtensionDataVersion(...args)
  readonly readExtensionDataset = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['readExtensionDataset']>
  ) => this.#governance.readExtensionDataset(...args)
  readonly writeExtensionDataset = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['writeExtensionDataset']>
  ) => this.#governance.writeExtensionDataset(...args)
  readonly createExtensionDataSnapshot = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['createExtensionDataSnapshot']>
  ) => this.#governance.createExtensionDataSnapshot(...args)
  readonly listExtensionDataSnapshots = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['listExtensionDataSnapshots']>
  ) => this.#governance.listExtensionDataSnapshots(...args)
  readonly getExtensionDataSnapshotPayload = (
    ...args: Parameters<ReturnType<typeof createExtensionGovernanceRepository>['getExtensionDataSnapshotPayload']>
  ) => this.#governance.getExtensionDataSnapshotPayload(...args)
  readonly getInboundHookDecision = (...args: Parameters<InboundHooksRepository['getInboundHookDecision']>) =>
    this.#inboundHooks.getInboundHookDecision(...args)
  readonly saveInboundHookDecision = (...args: Parameters<InboundHooksRepository['saveInboundHookDecision']>) =>
    this.#inboundHooks.saveInboundHookDecision(...args)
  readonly listInboundHookDecisions = (...args: Parameters<InboundHooksRepository['listInboundHookDecisions']>) =>
    this.#inboundHooks.listInboundHookDecisions(...args)
  readonly getChannelPrompt = (...args: Parameters<ChannelPromptsRepository['getChannelPrompt']>) =>
    this.#channelPrompts.getChannelPrompt(...args)
  readonly saveChannelPrompt = (...args: Parameters<ChannelPromptsRepository['saveChannelPrompt']>) =>
    this.#channelPrompts.saveChannelPrompt(...args)
  readonly listChannelPromptRevisions = (...args: Parameters<ChannelPromptsRepository['listChannelPromptRevisions']>) =>
    this.#channelPrompts.listChannelPromptRevisions(...args)
  readonly getChannelContextPolicy = (
    ...args: Parameters<ChannelContextPoliciesRepository['getChannelContextPolicy']>
  ) => this.#channelContextPolicies.getChannelContextPolicy(...args)
  readonly saveChannelContextPolicy = (
    ...args: Parameters<ChannelContextPoliciesRepository['saveChannelContextPolicy']>
  ) => this.#channelContextPolicies.saveChannelContextPolicy(...args)
  readonly getChannelMemberNote = (...args: Parameters<ChannelMemberNotesRepository['getChannelMemberNote']>) =>
    this.#channelMemberNotes.getChannelMemberNote(...args)
  readonly listChannelMemberNotes = (...args: Parameters<ChannelMemberNotesRepository['listChannelMemberNotes']>) =>
    this.#channelMemberNotes.listChannelMemberNotes(...args)
  readonly saveChannelMemberNote = (...args: Parameters<ChannelMemberNotesRepository['saveChannelMemberNote']>) =>
    this.#channelMemberNotes.saveChannelMemberNote(...args)
  readonly insertSubConversation = (...args: Parameters<SubConversationsRepository['insertSubConversation']>) =>
    this.#subConversations.insertSubConversation(...args)
  readonly getSubConversation = (...args: Parameters<SubConversationsRepository['getSubConversation']>) =>
    this.#subConversations.getSubConversation(...args)
  readonly getSubConversationBySession = (
    ...args: Parameters<SubConversationsRepository['getSubConversationBySession']>
  ) => this.#subConversations.getSubConversationBySession(...args)
  readonly listSubConversations = (...args: Parameters<SubConversationsRepository['listSubConversations']>) =>
    this.#subConversations.listSubConversations(...args)
  readonly listSubConversationsClosedBefore = (
    ...args: Parameters<SubConversationsRepository['listSubConversationsClosedBefore']>
  ) => this.#subConversations.listSubConversationsClosedBefore(...args)
  readonly closeSubConversation = (...args: Parameters<SubConversationsRepository['closeSubConversation']>) =>
    this.#subConversations.closeSubConversation(...args)
  readonly touchSubConversation = (...args: Parameters<SubConversationsRepository['touchSubConversation']>) =>
    this.#subConversations.touchSubConversation(...args)
  readonly deleteSubConversation = (...args: Parameters<SubConversationsRepository['deleteSubConversation']>) =>
    this.#subConversations.deleteSubConversation(...args)
}
export { LogDatabase } from './logs.js'

import type { AdapterChannelInboundEvent, AdapterConnectionInboundEvent } from '@nekro-nxt/adapter-sdk'
import type {
  AgentId,
  AgentRevisionId,
  AssetId,
  ChannelEventId,
  AdapterActivityKey,
  ChannelId,
  ChannelMemberId,
  ConnectionId,
  ConnectionEventId,
  JsonValue,
  LogicalMessageId,
  MessagePart,
  PlatformIdentityId,
  PromptDocumentV1,
  ResponseTimingSettings,
} from '@nekro-nxt/contracts'
import {
  COMPACTION_THRESHOLD,
  CompactionThresholdRatioSchema,
  roundRatio,
  AgentIdSchema,
  AgentRevisionIdSchema,
  AgentFallbackModelsSchema,
  AgentAliasesSchema,
  ResponseTimingSettingsSchema,
  AgentSubConversationModelsSchema,
  ChannelEventIdSchema,
  AdapterActivityKeySchema,
  ChannelIdSchema,
  ChannelMemberIdSchema,
  ConnectionIdSchema,
  ConnectionEventIdSchema,
  LogicalMessageIdSchema,
  messagePartAssetIds,
  messagePartsSearchText,
  PlatformIdentityIdSchema,
  normalizePromptDocument,
  promptDocumentFromText,
  promptDocumentPlainText,
  PromptDocumentV1Schema,
  JsonValueSchema,
} from '@nekro-nxt/contracts'
import { createHash } from 'node:crypto'
import { monotonicFactory } from 'ulid'
import { z } from 'zod'

export * from './assets.js'

export interface AgentModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string | undefined
}

export type ImageDetail = 'low' | 'auto' | 'high'

export interface ImageUnderstandingPolicy {
  readonly history: {
    readonly mode: 'persistent-distinct'
    readonly detail: ImageDetail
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
        readonly model: AgentModelSelection
        readonly maxTokens: number
      }
}

export type DynamicClientApprovalPolicy = 'manual' | 'automatic'

/** Which model writes one kind of compaction summary: the kind's default, or a model chosen for this agent. */
export type AgentCompactionModelChoice =
  { readonly mode: 'follow' } | { readonly mode: 'custom'; readonly model: AgentModelSelection }

/**
 * The two compactions differ in what they can reuse. In-session compaction replays the conversation as the request
 * prefix, so following the main model (and its thinking level) keeps the provider's cache; compaction into a new
 * session writes a fresh transcript and by default follows the host's compaction model instead.
 */
export interface AgentCompactionPolicy {
  readonly inSession: AgentCompactionModelChoice
  readonly newSession: AgentCompactionModelChoice
  /**
   * Share of the context window at which the conversation compacts; omitted is the default. The current model's
   * window narrows it when it is used, since the model can change after it is saved.
   */
  readonly thresholdRatio?: number | undefined
}

/** One model this agent may open a sub-conversation with, named so the agent can pick it. */
export interface SubConversationModelCandidate {
  readonly name: string
  readonly model: AgentModelSelection
  /** What it is good for, shown to the agent when it chooses. */
  readonly guidance: string
}

/**
 * Models this agent may open sub-conversations with. Without a `default`, a sub-conversation the agent opens without
 * naming a model follows the main model, as it did before candidates existed.
 */
export interface SubConversationModelPolicy {
  readonly candidates: readonly SubConversationModelCandidate[]
  readonly default?: string
}

export interface AgentRevisionContent {
  readonly displayName: string
  readonly persona: string
  readonly personaDocument?: PromptDocumentV1
  readonly model: AgentModelSelection
  readonly capabilities?: Partial<AgentCapabilityGrants>
  readonly imagePolicy?: ImageUnderstandingPolicy
  readonly dynamicClientApprovalPolicy?: DynamicClientApprovalPolicy
  /** Omitted on revise keeps the current choices; omitted on create follows both defaults. */
  readonly compaction?: AgentCompactionPolicy
  /** Omitted on revise keeps the current candidates; omitted on create offers none. */
  readonly subConversationModels?: SubConversationModelPolicy
  /** Models to switch to, in order, when the main model fails; omitted on revise keeps them, on create none. */
  readonly fallbackModels?: readonly AgentModelSelection[]
  /** Extra names that wake the agent in smart mode; omitted on revise keeps them, on create none. */
  readonly aliases?: readonly string[]
}

/** Non-versioned presentation of an intelligent agent; never part of an AgentRevision. */
export interface AgentAppearance {
  /** Identity hue in degrees, 0–359. */
  readonly hue?: number
  readonly avatarAssetId?: AssetId
}

export interface AgentDefinitionRecord {
  readonly id: AgentId
  readonly currentRevisionId: AgentRevisionId
  readonly createdAt: number
  readonly appearance?: AgentAppearance
}

export interface AgentRevisionRecord extends Omit<
  AgentRevisionContent,
  | 'capabilities'
  | 'imagePolicy'
  | 'personaDocument'
  | 'compaction'
  | 'subConversationModels'
  | 'fallbackModels'
  | 'aliases'
> {
  readonly id: AgentRevisionId
  readonly agentId: AgentId
  readonly revision: number
  readonly capabilities: AgentCapabilityGrants
  readonly imagePolicy: ImageUnderstandingPolicy
  readonly dynamicClientApprovalPolicy: DynamicClientApprovalPolicy
  readonly compaction: AgentCompactionPolicy
  readonly subConversationModels: SubConversationModelPolicy
  readonly fallbackModels: readonly AgentModelSelection[]
  readonly aliases: readonly string[]
  readonly personaDocument: PromptDocumentV1
  readonly contentDigest: string
  readonly createdAt: number
}

export interface ConnectionRecord {
  readonly id: ConnectionId
  readonly adapterKey: string
  /** Stable Adapter-scoped account identity used to prevent duplicate active Connections. */
  readonly accountKey?: string
  /** Optional user-facing identifier; the Adapter still owns platform identity. */
  readonly alias?: string
  readonly config: JsonValue
  readonly credentialRefs: Readonly<Record<string, string>>
  readonly activityTriggerDefaults: readonly AdapterActivityKey[]
  readonly createdAt: number
}

export interface ArchivedConnectionRecord extends ConnectionRecord {
  readonly archivedAt: number
}

export interface ChannelRecord {
  readonly id: ChannelId
  readonly connectionId: ConnectionId
  readonly platformChannelId: string
  readonly kind: 'internal' | 'direct' | 'group'
  readonly displayName?: string
  readonly localDisplayName?: string
  readonly platformDisplayName?: string
  readonly preferredProcessingFeedback?: 'auto' | 'off'
  /** Set only for the built-in Channel atomically created with this intelligent-agent. */
  readonly autoCreatedForAgentId?: AgentId
  readonly createdAt: number
}

/** A channel lookup used by stable references, including tombstoned rows. */
export interface ChannelReferenceRecord {
  readonly channel: ChannelRecord
  readonly removed: boolean
}

export interface PlatformIdentityRecord {
  readonly id: PlatformIdentityId
  readonly connectionId: ConnectionId
  readonly platformUserId: string
  readonly displayName?: string
  /**
   * The connection's own account. `member`: the Adapter marked this platform user as itself; `account`: the platform
   * user id the Adapter reported for the whole connection (at most one per connection).
   */
  readonly self?: 'member' | 'account'
}

/**
 * Platform user id of the stand-in identity for a connection's own account when the Adapter cannot tell its real id.
 * It is never handed back to an Adapter as a platform user id.
 */
export const SELF_PLACEHOLDER_PLATFORM_USER_ID = 'nxt:self'

export interface ChannelMemberRecord {
  readonly id: ChannelMemberId
  readonly channelId: ChannelId
  readonly platformIdentityId: PlatformIdentityId
  readonly displayName?: string
}

export interface PlatformUserDirectoryRecord {
  readonly identityId: PlatformIdentityId
  readonly displayName?: string
  readonly connection: {
    readonly id: ConnectionId
    readonly adapterKey: string
    readonly alias?: string
    readonly createdAt: number
  }
  readonly activeChannels: readonly {
    readonly id: ChannelId
    readonly kind: ChannelRecord['kind']
    readonly displayName?: string
  }[]
  readonly historicalOnly: boolean
}

export type BindingTriggerPolicy = 'always' | 'mentioned-or-replied' | 'smart' | 'command' | 'observe-only'

export interface BindingRecord {
  readonly channelId: ChannelId
  readonly agentId: AgentId
  readonly triggerPolicy: BindingTriggerPolicy
  /**
   * Channel-scoped pause, independent of the response rule: every automatic trigger (messages, platform events,
   * jobs, extension wake-ups) is ignored while true. Kept across rule edits, reset when the agent changes.
   */
  readonly paused: boolean
  readonly processingFeedback: 'auto' | 'off'
  /** Messages from another local agent's account: `observe` keeps them as context unless they @ or reply to this agent. */
  readonly localAgentMessages: 'observe' | 'trigger'
  /** Missing keys inherit the concrete Connection default. */
  readonly activityTriggerOverrides: Readonly<Record<AdapterActivityKey, boolean>>
  /** When the agent speaks: waiting for a speaker to finish, and smart-mode wakes. Missing keys use the defaults. */
  readonly responseTiming: ResponseTimingSettings
  readonly boundAt: number
}

export interface ChannelEventRecord {
  readonly id: ChannelEventId
  readonly logicalMessageId: LogicalMessageId
  readonly channelId: ChannelId
  readonly platformMessageId?: string
  readonly kind: AdapterChannelInboundEvent['kind']
  readonly activityKey?: AdapterActivityKey
  readonly targetPlatformMessageId?: string
  readonly targetLogicalMessageId?: LogicalMessageId
  readonly senderMemberId?: AdapterChannelInboundEvent['senderMemberId']
  readonly parts: readonly MessagePart[]
  readonly sourceTimestamp: number
  readonly receivedAt: number
  readonly dedupeKey: string
  readonly facts?: Readonly<Record<string, JsonValue>>
  readonly searchText: string
}

export interface ConnectionEventRecord {
  readonly id: ConnectionEventId
  readonly connectionId: ConnectionId
  readonly activityKey: AdapterActivityKey
  readonly summary: string
  readonly actorIdentityId?: PlatformIdentityId
  readonly subjectIdentityId?: PlatformIdentityId
  readonly sourceTimestamp: number
  readonly receivedAt: number
  readonly dedupeKey: string
  readonly facts?: Readonly<Record<string, JsonValue>>
}

export interface PlatformMessageReferenceRecord {
  readonly logicalMessageId: LogicalMessageId
  readonly authoredByAgent: boolean
}

export interface CreateAgentCommit {
  readonly definition: AgentDefinitionRecord
  readonly revision: AgentRevisionRecord
}

export interface CreateAgentWithChannelCommit extends CreateAgentCommit {
  readonly channel: ChannelRecord
  readonly binding: BindingRecord
}

export interface AppendChannelEventCommit {
  readonly event: ChannelEventRecord
  readonly inserted: boolean
}

export interface AppendConnectionEventCommit {
  readonly event: ConnectionEventRecord
  readonly inserted: boolean
}

export interface CoreRepository {
  createAgent(commit: CreateAgentCommit): void
  createAgentWithChannel(commit: CreateAgentWithChannelCommit): void
  tombstoneAgent(id: AgentId, deletedAt: number): void
  updateAgentAppearance(id: AgentId, appearance: AgentAppearance, updatedAt: number): void
  getAgent(id: AgentId): CreateAgentCommit | undefined
  listAgents(): readonly CreateAgentCommit[]
  getAgentRevision(id: AgentRevisionId): AgentRevisionRecord | undefined
  getAgentRevisionByDigest(agentId: AgentId, contentDigest: string): AgentRevisionRecord | undefined
  listAgentRevisions(agentId: AgentId): readonly AgentRevisionRecord[]
  getNextAgentRevisionNumber(agentId: AgentId): number
  appendAgentRevision(
    definition: AgentDefinitionRecord,
    revision: AgentRevisionRecord,
    expectedCurrentRevisionId: AgentRevisionId,
  ): void
  activateAgentRevision(
    definition: AgentDefinitionRecord,
    revision: AgentRevisionRecord,
    expectedCurrentRevisionId: AgentRevisionId,
  ): void
  createConnection(record: ConnectionRecord): void
  updateConnectionAlias(id: ConnectionId, alias?: string): void
  updateConnectionConfig(id: ConnectionId, config: JsonValue): void
  updateConnectionProvisioning(
    id: ConnectionId,
    config: JsonValue,
    credentialRefs: Readonly<Record<string, string>>,
  ): void
  updateConnectionActivityTriggerDefaults(id: ConnectionId, activityKeys: readonly AdapterActivityKey[]): void
  archiveConnection(id: ConnectionId, archivedAt: number): void
  restoreConnection(id: ConnectionId): void
  purgeConnection(id: ConnectionId): void
  getConnection(id: ConnectionId): ConnectionRecord | undefined
  getArchivedConnection(id: ConnectionId): ArchivedConnectionRecord | undefined
  listArchivedConnections(): readonly ArchivedConnectionRecord[]
  listConnectionIdsByAdapter(adapterKey?: string): readonly ConnectionId[]
  appendConnectionEvent(candidate: ConnectionEventRecord): AppendConnectionEventCommit
  listConnectionEvents(
    connectionId: ConnectionId,
    options?: {
      readonly before?: { readonly receivedAt: number; readonly id: ConnectionEventId }
      readonly limit?: number
    },
  ): readonly ConnectionEventRecord[]
  createChannel(record: ChannelRecord): void
  ensureChannel(record: ChannelRecord): ChannelRecord
  tombstoneChannel(id: ChannelId, deletedAt: number): void
  updateChannelDisplayName(id: ChannelId, displayName: string, source?: 'local' | 'platform'): void
  getChannel(id: ChannelId): ChannelRecord | undefined
  getChannelByPlatformId(connectionId: ConnectionId, platformChannelId: string): ChannelRecord | undefined
  listChannelIdsByConnection(connectionId: ConnectionId): readonly ChannelId[]
  /** Inserts or refreshes an identity; a `self` mark is only ever raised here, never cleared. */
  ensurePlatformIdentity(record: PlatformIdentityRecord): PlatformIdentityRecord
  getPlatformIdentity(id: PlatformIdentityId): PlatformIdentityRecord | undefined
  /** Makes one identity the connection's reported account; the previous account identity stays a `member` self. */
  markAccountIdentity(connectionId: ConnectionId, identityId: PlatformIdentityId): void
  getAccountIdentity(connectionId: ConnectionId): PlatformIdentityRecord | undefined
  /** The channel member backed by a self identity: the account first, then a real member, then the placeholder. */
  findSelfChannelMember(channelId: ChannelId): ChannelMemberRecord | undefined
  listPlatformUsers(): readonly PlatformUserDirectoryRecord[]
  ensureChannelMember(record: ChannelMemberRecord): ChannelMemberRecord
  getChannelMember(id: ChannelMemberId): ChannelMemberRecord | undefined
  getChannelMemberByIdentity(
    channelId: ChannelId,
    platformIdentityId: PlatformIdentityId,
  ): ChannelMemberRecord | undefined
  replaceBinding(record: BindingRecord): BindingRecord
  clearBinding(channelId: ChannelId): void
  getBinding(channelId: ChannelId): BindingRecord | undefined
  listBindings(channelId: ChannelId): readonly BindingRecord[]
  appendChannelEvent(
    candidate: ChannelEventRecord,
    assetOccurrences?: readonly { readonly partIndex: number; readonly assetId: AssetId }[],
  ): AppendChannelEventCommit
  getChannelEvent(id: ChannelEventId): ChannelEventRecord | undefined
  listChannelEvents(
    channelId: ChannelId,
    options?: {
      readonly before?: { readonly receivedAt: number; readonly id: ChannelEventId }
      readonly limit?: number
    },
  ): readonly ChannelEventRecord[]
  resolvePlatformMessage(
    connectionId: ConnectionId,
    channelId: ChannelId,
    platformMessageId: string,
  ): PlatformMessageReferenceRecord | undefined
  resolveLogicalMessage(
    connectionId: ConnectionId,
    channelId: ChannelId,
    logicalMessageId: LogicalMessageId,
  ): PlatformMessageReferenceRecord | undefined
  resolveLogicalMessagePlatformId(
    connectionId: ConnectionId,
    channelId: ChannelId,
    logicalMessageId: LogicalMessageId,
  ): string | undefined
}

export interface CoreServiceOptions {
  readonly now?: () => number
  readonly nextUlid?: () => string
}

/** What the user wants an account used for. Told to the agent only; the token's own permissions are the limit. */
export const COMMAND_ACCOUNT_USAGES = ['read', 'issues', 'pull-requests', 'push'] as const
export const CommandAccountUsageSchema = z.enum(COMMAND_ACCOUNT_USAGES)

/**
 * One linked account the agent's commands act as; the account itself lives in the host's 关联账号 library. `service`
 * is the platform. Grants saved before linked accounts name the account without its `acc_` prefix; the host resolves
 * both forms.
 */
export const CommandAccountGrantSchema = z
  .object({
    service: z.literal('github'),
    accountId: z.string().trim().min(1).max(72),
    /** Empty gives the agent no hint about use. */
    usage: z.array(CommandAccountUsageSchema).max(4).default([]),
  })
  .strict()

export type CommandAccountGrant = z.infer<typeof CommandAccountGrantSchema>

export const AgentCapabilityGrantsSchema = z
  .object({
    subagents: z.boolean().default(false),
    fileTools: z.boolean().default(false),
    webSearch: z.boolean().default(false),
    dynamicCreation: z.boolean().default(false),
    developmentShell: z.boolean().default(false),
    unrestrictedFileAccess: z.boolean().default(false),
    /** Chat-created scheduled tasks; on unless the user turns it off (absent in Revisions before the field). */
    scheduledTasks: z.boolean().default(true),
    /** Tool calls from one TypeScript program; only takes effect with `developmentShell`. */
    codeRun: z.boolean().default(false),
    /** Network for commands and `run_code` programs; on unless the user turns it off (absent before the field). */
    commandNetwork: z.boolean().default(true),
    /** Only administrator-initiated channel turns may send feedback without confirmation. */
    communityFeedbackAuto: z.boolean().default(false),
    /** Opt in to enabled extensions and individually granted host tools for Antigravity. */
    acpHostTools: z.boolean().optional(),
    /** Voice messages are transcribed for the agent when they arrive (附加功能 F10). */
    voiceTranscription: z.boolean().default(false),
    /** Looking up the public user documentation on the community site; on unless the user turns it off. */
    communityDocs: z.boolean().default(true),
    /**
     * How far the agent may take extension work on its own: `manual` stops at a verified candidate; `confirm` lets it
     * save, enable and switch after an administrator confirms in chat; `autonomous` lets it do so itself while the
     * extension needs only normal permissions.
     */
    extensionAutonomy: z.enum(['manual', 'confirm', 'autonomous']).default('manual'),
    /** Whose messages may start or change extension work: every channel member, or administrators only. */
    extensionRequesters: z.enum(['everyone', 'admins']).default('everyone'),
    /**
     * Whose messages may make the agent change extension configuration. Members may only cause changes to ordinary
     * fields of the agent's own configuration even with `everyone`.
     */
    extensionConfigRequesters: z.enum(['everyone', 'admins']).default('admins'),
    /** Linked accounts commands act as, one per platform; empty unless the user grants one (absent before the field). */
    commandAccounts: z
      .array(CommandAccountGrantSchema)
      .max(8)
      .refine((grants) => new Set(grants.map((grant) => grant.service)).size === grants.length, {
        message: '每个平台只能授权一个账号。',
      })
      .default([]),
  })
  .strict()
  .default({
    subagents: false,
    fileTools: false,
    webSearch: false,
    dynamicCreation: false,
    developmentShell: false,
    unrestrictedFileAccess: false,
    scheduledTasks: true,
    codeRun: false,
    commandNetwork: true,
    communityFeedbackAuto: false,
    voiceTranscription: false,
    communityDocs: true,
    extensionAutonomy: 'manual',
    extensionRequesters: 'everyone',
    extensionConfigRequesters: 'admins',
    commandAccounts: [],
  })

export type AgentCapabilityGrants = z.infer<typeof AgentCapabilityGrantsSchema>

/**
 * Additions are absent from persisted capabilities while they keep their default, so older readers keep accepting
 * unchanged agents.
 */
export type StoredAgentCapabilityGrants = Omit<
  AgentCapabilityGrants,
  | 'communityFeedbackAuto'
  | 'voiceTranscription'
  | 'communityDocs'
  | 'extensionAutonomy'
  | 'extensionRequesters'
  | 'extensionConfigRequesters'
> & {
  readonly communityFeedbackAuto?: boolean
  readonly voiceTranscription?: boolean
  readonly communityDocs?: boolean
  readonly extensionAutonomy?: AgentCapabilityGrants['extensionAutonomy']
  readonly extensionRequesters?: AgentCapabilityGrants['extensionRequesters']
  readonly extensionConfigRequesters?: AgentCapabilityGrants['extensionConfigRequesters']
}
export const storedAgentCapabilityGrants = (capabilities: AgentCapabilityGrants): StoredAgentCapabilityGrants => {
  const {
    communityFeedbackAuto,
    voiceTranscription,
    communityDocs,
    extensionAutonomy,
    extensionRequesters,
    extensionConfigRequesters,
    ...existing
  } = capabilities
  return {
    ...existing,
    ...(communityFeedbackAuto ? { communityFeedbackAuto: true } : {}),
    ...(voiceTranscription ? { voiceTranscription: true } : {}),
    ...(communityDocs ? {} : { communityDocs: false }),
    ...(extensionAutonomy === 'manual' ? {} : { extensionAutonomy }),
    ...(extensionRequesters === 'everyone' ? {} : { extensionRequesters }),
    ...(extensionConfigRequesters === 'admins' ? {} : { extensionConfigRequesters }),
  }
}

const AgentModelSelectionSchema = z
  .object({
    provider: z.string().trim().min(1),
    model: z.string().trim().min(1),
    reasoningEffort: z.string().trim().min(1).optional(),
  })
  .strict()

/** Bounds of `imagePolicy.history.maxRequestImages`; below four, one trimming step would leave no image at all. */
export const MIN_REQUEST_IMAGES = 4
export const MAX_REQUEST_IMAGES = 100

export const ImageUnderstandingPolicySchema = z
  .object({
    history: z
      .object({
        mode: z.literal('persistent-distinct').default('persistent-distinct'),
        detail: z.enum(['low', 'auto', 'high']).default('auto'),
        restoreAfterCompaction: z
          .object({
            recentMessages: z.number().int().min(1).max(100).default(32),
            maxImages: z.number().int().min(0).max(50).default(12),
          })
          .strict()
          .default({ recentMessages: 32, maxImages: 20 }),
        maxRequestImages: z.number().int().min(MIN_REQUEST_IMAGES).max(MAX_REQUEST_IMAGES).optional(),
      })
      .strict()
      .default({
        mode: 'persistent-distinct',
        detail: 'auto',
        restoreAfterCompaction: { recentMessages: 32, maxImages: 12 },
      }),
    textModel: z
      .discriminatedUnion('mode', [
        z.object({ mode: z.literal('disabled') }).strict(),
        z
          .object({
            mode: z.literal('auxiliary'),
            model: AgentModelSelectionSchema,
            maxTokens: z.number().int().min(256).max(8192).default(2048),
          })
          .strict(),
      ])
      .default({ mode: 'disabled' }),
  })
  .strict()
  .default({
    history: {
      mode: 'persistent-distinct',
      detail: 'auto',
      restoreAfterCompaction: { recentMessages: 32, maxImages: 12 },
    },
    textModel: { mode: 'disabled' },
  })

export const DEFAULT_IMAGE_UNDERSTANDING_POLICY: ImageUnderstandingPolicy =
  ImageUnderstandingPolicySchema.parse(undefined)

export const DynamicClientApprovalPolicySchema = z.enum(['manual', 'automatic']).default('manual')

const AgentCompactionModelChoiceSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('follow') }).strict(),
  z.object({ mode: z.literal('custom'), model: AgentModelSelectionSchema }).strict(),
])

export const DEFAULT_AGENT_COMPACTION_POLICY: AgentCompactionPolicy = {
  inSession: { mode: 'follow' },
  newSession: { mode: 'follow' },
}

export const AgentCompactionPolicySchema = z
  .object({
    inSession: AgentCompactionModelChoiceSchema,
    newSession: AgentCompactionModelChoiceSchema,
    thresholdRatio: CompactionThresholdRatioSchema.optional(),
  })
  .strict()
  .default(DEFAULT_AGENT_COMPACTION_POLICY)

/** Whether a policy follows every default, which is how every Revision written before these choices reads. */
export const isDefaultCompactionPolicy = (policy: AgentCompactionPolicy): boolean =>
  policy.inSession.mode === 'follow' && policy.newSession.mode === 'follow' && policy.thresholdRatio === undefined

/** Two decimals, and the default itself stored as no choice, so picking 80 % again leaves the Revision unchanged. */
const thresholdChoice = (ratio: number | undefined): { readonly thresholdRatio?: number } => {
  if (ratio === undefined) return {}
  const rounded = roundRatio(ratio)
  return rounded === COMPACTION_THRESHOLD.default ? {} : { thresholdRatio: rounded }
}

export const DEFAULT_SUB_CONVERSATION_MODEL_POLICY: SubConversationModelPolicy = { candidates: [] }

export const SubConversationModelPolicySchema = AgentSubConversationModelsSchema.default(() => ({ candidates: [] }))

const subConversationModelPolicy = (
  parsed: z.infer<typeof SubConversationModelPolicySchema>,
): SubConversationModelPolicy => ({
  candidates: parsed.candidates.map((candidate) => ({
    name: candidate.name,
    model: modelSelection(candidate.model),
    guidance: candidate.guidance,
  })),
  ...(parsed.default === undefined ? {} : { default: parsed.default }),
})

export function parseSubConversationModelPolicy(input: unknown): SubConversationModelPolicy {
  return subConversationModelPolicy(SubConversationModelPolicySchema.parse(input))
}

export const FallbackModelsSchema = AgentFallbackModelsSchema.default(() => [])

export function parseFallbackModels(input: unknown): readonly AgentModelSelection[] {
  return FallbackModelsSchema.parse(input).map(modelSelection)
}

export function parseAgentCompactionPolicy(input: unknown): AgentCompactionPolicy {
  const parsed = AgentCompactionPolicySchema.parse(input)
  return {
    inSession: compactionChoice(parsed.inSession),
    newSession: compactionChoice(parsed.newSession),
    ...thresholdChoice(parsed.thresholdRatio),
  }
}

export function parseImageUnderstandingPolicy(input: unknown): ImageUnderstandingPolicy {
  return ImageUnderstandingPolicySchema.parse(input)
}

export const ConnectionAliasSchema = z
  .string()
  .trim()
  .max(80)
  .transform((value) => value || undefined)

export function normalizeConnectionAlias(alias: string | undefined): string | undefined {
  return alias === undefined ? undefined : ConnectionAliasSchema.parse(alias)
}

const agentRevisionContentSchema = z
  .object({
    displayName: z.string().trim().min(1).max(80),
    persona: z.string().max(64 * 1024),
    personaDocument: PromptDocumentV1Schema.optional(),
    model: AgentModelSelectionSchema,
    capabilities: AgentCapabilityGrantsSchema,
    imagePolicy: ImageUnderstandingPolicySchema,
    dynamicClientApprovalPolicy: DynamicClientApprovalPolicySchema,
    compaction: AgentCompactionPolicySchema,
    subConversationModels: SubConversationModelPolicySchema,
    fallbackModels: FallbackModelsSchema,
    aliases: AgentAliasesSchema.default(() => []),
  })
  .strict()
  .refine(
    (content) =>
      !content.fallbackModels.some(
        (model) => model.provider === content.model.provider && model.model === content.model.model,
      ),
    { message: '备用模型不能和主模型相同。', path: ['fallbackModels'] },
  )

export function parseAgentCapabilityGrants(input: unknown): AgentCapabilityGrants {
  return AgentCapabilityGrantsSchema.parse(input)
}

export function parseStoredAgentCapabilityGrants(input: unknown): AgentCapabilityGrants {
  return AgentCapabilityGrantsSchema.parse(input)
}

const connectionInputSchema = z
  .object({
    adapterKey: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]*$/),
    config: z.json(),
    credentialRefs: z.record(z.string().min(1), z.string().trim().min(1)).default({}),
    activityTriggerDefaults: z.array(AdapterActivityKeySchema).default([]),
    accountKey: z.string().trim().min(1).optional(),
    alias: ConnectionAliasSchema.optional(),
  })
  .strict()

const channelInputSchema = z
  .object({
    connectionId: z.string().trim().min(1),
    platformChannelId: z.string().trim().min(1),
    kind: z.enum(['internal', 'direct', 'group']),
    displayName: z.string().trim().min(1).max(120).optional(),
  })
  .strict()

const observedIdentitySchema = z
  .object({
    connectionId: z.string().trim().min(1),
    channelId: z.string().trim().min(1),
    platformUserId: z.string().trim().min(1),
    displayName: z.string().trim().min(1).max(120).optional(),
    observedAt: z.number().int().safe().nonnegative(),
    self: z.boolean().optional(),
  })
  .strict()

const connectionIdentitySchema = observedIdentitySchema.omit({ channelId: true })

const assertRealPlatformUserId = (platformUserId: string): void => {
  if (platformUserId.trim() === SELF_PLACEHOLDER_PLATFORM_USER_ID)
    throw new Error(`${SELF_PLACEHOLDER_PLATFORM_USER_ID} is reserved for the account placeholder.`)
}

const bindingInputSchema = z
  .object({
    channelId: z.string().trim().min(1),
    agentId: z.string().trim().min(1),
    triggerPolicy: z.enum(['always', 'mentioned-or-replied', 'smart', 'command', 'observe-only']),
    processingFeedback: z.enum(['auto', 'off']).default('auto'),
    localAgentMessages: z.enum(['observe', 'trigger']).default('observe'),
    activityTriggerOverrides: z.record(AdapterActivityKeySchema, z.boolean()).default({}),
    responseTiming: ResponseTimingSettingsSchema.default({}),
  })
  .strict()

const canonicalJson = (value: JsonValue): string => {
  const stack: Array<{ readonly value: JsonValue; readonly close?: string }> = [{ value }]
  let output = ''
  while (stack.length > 0) {
    const current = stack.pop()!
    if (current.close !== undefined) {
      output += current.close
      continue
    }
    const item = current.value
    if (item === null || typeof item === 'boolean' || typeof item === 'number' || typeof item === 'string') {
      output += JSON.stringify(item)
      continue
    }
    if (Array.isArray(item)) {
      output += '['
      stack.push({ value: null, close: ']' })
      for (let index = item.length - 1; index >= 0; index -= 1) {
        if (index < item.length - 1) stack.push({ value: null, close: ',' })
        stack.push({ value: item[index]! })
      }
      continue
    }
    output += '{'
    stack.push({ value: null, close: '}' })
    const entries = Object.entries(item).sort(([left], [right]) => left.localeCompare(right))
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const [key, child] = entries[index]!
      if (index < entries.length - 1) stack.push({ value: null, close: ',' })
      stack.push({ value: child })
      stack.push({ value: null, close: ':' })
      stack.push({ value: null, close: JSON.stringify(key) })
    }
  }
  return output
}

type NormalizedAgentRevisionContent = Omit<
  AgentRevisionContent,
  | 'capabilities'
  | 'imagePolicy'
  | 'personaDocument'
  | 'dynamicClientApprovalPolicy'
  | 'compaction'
  | 'subConversationModels'
  | 'fallbackModels'
  | 'aliases'
> & {
  readonly capabilities: AgentCapabilityGrants
  readonly imagePolicy: ImageUnderstandingPolicy
  readonly personaDocument: PromptDocumentV1
  readonly dynamicClientApprovalPolicy: DynamicClientApprovalPolicy
  readonly compaction: AgentCompactionPolicy
  readonly subConversationModels: SubConversationModelPolicy
  readonly fallbackModels: readonly AgentModelSelection[]
  readonly aliases: readonly string[]
}

const parseAgentRevisionContent = (input: AgentRevisionContent): NormalizedAgentRevisionContent => {
  const parsed = agentRevisionContentSchema.parse(input)
  const personaDocument = normalizePromptDocument(parsed.personaDocument ?? promptDocumentFromText(parsed.persona))
  const persona = promptDocumentPlainText(personaDocument)
  if (parsed.personaDocument !== undefined && persona !== parsed.persona) {
    throw new Error('Agent persona must match the plain-text projection of personaDocument.')
  }
  return {
    displayName: parsed.displayName,
    persona,
    personaDocument,
    model: {
      provider: parsed.model.provider,
      model: parsed.model.model,
      ...(parsed.model.reasoningEffort === undefined ? {} : { reasoningEffort: parsed.model.reasoningEffort }),
    },
    capabilities: parsed.capabilities,
    imagePolicy: parsed.imagePolicy,
    dynamicClientApprovalPolicy: parsed.dynamicClientApprovalPolicy,
    compaction: parseAgentCompactionPolicy(parsed.compaction),
    subConversationModels: subConversationModelPolicy(parsed.subConversationModels),
    fallbackModels: parsed.fallbackModels.map(modelSelection),
    aliases: parsed.aliases,
  }
}

function modelSelection(model: z.infer<typeof AgentModelSelectionSchema>): AgentModelSelection {
  return {
    provider: model.provider,
    model: model.model,
    ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
  }
}

const compactionChoice = (choice: z.infer<typeof AgentCompactionModelChoiceSchema>): AgentCompactionModelChoice =>
  choice.mode === 'follow'
    ? { mode: 'follow' }
    : {
        mode: 'custom',
        model: {
          provider: choice.model.provider,
          model: choice.model.model,
          ...(choice.model.reasoningEffort === undefined ? {} : { reasoningEffort: choice.model.reasoningEffort }),
        },
      }

const compactionChoicePayload = (choice: AgentCompactionModelChoice): JsonValue =>
  choice.mode === 'follow'
    ? { mode: 'follow' }
    : {
        mode: 'custom',
        model: {
          provider: choice.model.provider,
          model: choice.model.model,
          reasoningEffort: choice.model.reasoningEffort ?? null,
        },
      }

const normalizedRevisionPayload = (content: NormalizedAgentRevisionContent): JsonValue => ({
  displayName: content.displayName,
  personaDocument: content.personaDocument,
  model: {
    provider: content.model.provider,
    model: content.model.model,
    reasoningEffort: content.model.reasoningEffort ?? null,
  },
  capabilities: {
    subagents: content.capabilities.subagents,
    fileTools: content.capabilities.fileTools,
    webSearch: content.capabilities.webSearch,
    dynamicCreation: content.capabilities.dynamicCreation,
    developmentShell: content.capabilities.developmentShell,
    unrestrictedFileAccess: content.capabilities.unrestrictedFileAccess,
    // The default leaves the digest of every earlier Revision unchanged; only turning it off is content.
    ...(content.capabilities.scheduledTasks ? {} : { scheduledTasks: false }),
    ...(content.capabilities.codeRun ? { codeRun: true } : {}),
    ...(content.capabilities.commandNetwork ? {} : { commandNetwork: false }),
    ...(content.capabilities.communityFeedbackAuto ? { communityFeedbackAuto: true } : {}),
    ...(content.capabilities.acpHostTools ? { acpHostTools: true } : {}),
    ...(content.capabilities.voiceTranscription ? { voiceTranscription: true } : {}),
    ...(content.capabilities.communityDocs ? {} : { communityDocs: false }),
    ...(content.capabilities.extensionAutonomy === 'manual'
      ? {}
      : { extensionAutonomy: content.capabilities.extensionAutonomy }),
    ...(content.capabilities.extensionRequesters === 'everyone'
      ? {}
      : { extensionRequesters: content.capabilities.extensionRequesters }),
    ...(content.capabilities.extensionConfigRequesters === 'admins'
      ? {}
      : { extensionConfigRequesters: content.capabilities.extensionConfigRequesters }),
    ...(content.capabilities.commandAccounts.length === 0
      ? {}
      : {
          commandAccounts: [...content.capabilities.commandAccounts]
            .map((grant) => ({
              service: grant.service,
              accountId: grant.accountId,
              ...(grant.usage.length === 0 ? {} : { usage: [...grant.usage].sort() }),
            }))
            .sort((left, right) => left.service.localeCompare(right.service)),
        }),
  },
  imagePolicy: {
    history: {
      mode: content.imagePolicy.history.mode,
      detail: content.imagePolicy.history.detail,
      restoreAfterCompaction: {
        recentMessages: content.imagePolicy.history.restoreAfterCompaction.recentMessages,
        maxImages: content.imagePolicy.history.restoreAfterCompaction.maxImages,
      },
      // Absent means no limit, so revisions saved before this setting keep their digest.
      ...(content.imagePolicy.history.maxRequestImages === undefined
        ? {}
        : { maxRequestImages: content.imagePolicy.history.maxRequestImages }),
    },
    textModel:
      content.imagePolicy.textModel.mode === 'disabled'
        ? { mode: 'disabled' }
        : {
            mode: 'auxiliary',
            model: {
              provider: content.imagePolicy.textModel.model.provider,
              model: content.imagePolicy.textModel.model.model,
              reasoningEffort: content.imagePolicy.textModel.model.reasoningEffort ?? null,
            },
            maxTokens: content.imagePolicy.textModel.maxTokens,
          },
  },
  dynamicClientApprovalPolicy: content.dynamicClientApprovalPolicy,
  // Following every default leaves the digest of every earlier Revision unchanged.
  ...(isDefaultCompactionPolicy(content.compaction)
    ? {}
    : {
        compaction: {
          inSession: compactionChoicePayload(content.compaction.inSession),
          newSession: compactionChoicePayload(content.compaction.newSession),
          ...(content.compaction.thresholdRatio === undefined
            ? {}
            : { thresholdRatio: content.compaction.thresholdRatio }),
        },
      }),
  // Offering no candidates leaves the digest of every earlier Revision unchanged.
  ...(content.subConversationModels.candidates.length === 0
    ? {}
    : {
        subConversationModels: {
          candidates: content.subConversationModels.candidates.map((candidate) => ({
            name: candidate.name,
            model: {
              provider: candidate.model.provider,
              model: candidate.model.model,
              reasoningEffort: candidate.model.reasoningEffort ?? null,
            },
            guidance: candidate.guidance,
          })),
          default: content.subConversationModels.default ?? null,
        },
      }),
  // No fallback models leaves the digest of every earlier Revision unchanged.
  ...(content.fallbackModels.length === 0
    ? {}
    : {
        fallbackModels: content.fallbackModels.map((model) => ({
          provider: model.provider,
          model: model.model,
          reasoningEffort: model.reasoningEffort ?? null,
        })),
      }),
  // Likewise for aliases.
  ...(content.aliases.length === 0 ? {} : { aliases: [...content.aliases] }),
})

const digestRevision = (input: AgentRevisionContent): string => {
  const content = parseAgentRevisionContent(input)
  return `v5:sha256:${createHash('sha256')
    .update('nekro-nxt.agent-revision.v5\0')
    .update(canonicalJson(normalizedRevisionPayload(content)))
    .digest('hex')}`
}

const revisionContent = (revision: AgentRevisionRecord): NormalizedAgentRevisionContent => ({
  displayName: revision.displayName,
  persona: revision.persona,
  personaDocument: revision.personaDocument,
  model: revision.model,
  capabilities: revision.capabilities,
  imagePolicy: revision.imagePolicy,
  dynamicClientApprovalPolicy: revision.dynamicClientApprovalPolicy,
  compaction: revision.compaction,
  subConversationModels: revision.subConversationModels,
  fallbackModels: revision.fallbackModels,
  aliases: revision.aliases,
})

/** Revision fields an administrator can tell apart in history; `approvalPolicy` is the dynamic client approval policy. */
export type AgentRevisionChangedField =
  | 'name'
  | 'persona'
  | 'model'
  | 'capabilities'
  | 'imagePolicy'
  | 'approvalPolicy'
  | 'compaction'
  | 'subConversationModels'
  | 'fallbackModels'
  | 'aliases'

const AGENT_REVISION_FIELDS: readonly (readonly [AgentRevisionChangedField, string])[] = [
  ['name', 'displayName'],
  ['persona', 'personaDocument'],
  ['model', 'model'],
  ['capabilities', 'capabilities'],
  ['imagePolicy', 'imagePolicy'],
  ['approvalPolicy', 'dynamicClientApprovalPolicy'],
  ['compaction', 'compaction'],
  ['subConversationModels', 'subConversationModels'],
  ['fallbackModels', 'fallbackModels'],
  ['aliases', 'aliases'],
]

const payloadField = (payload: JsonValue, key: string): JsonValue =>
  payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? (payload[key] ?? null) : null

/** Fields that differ between two Revisions, compared on the same normalized payload as the digest. */
export const diffAgentRevisions = (
  previous: AgentRevisionRecord,
  current: AgentRevisionRecord,
): readonly AgentRevisionChangedField[] => {
  const before = normalizedRevisionPayload(revisionContent(previous))
  const after = normalizedRevisionPayload(revisionContent(current))
  return AGENT_REVISION_FIELDS.filter(
    ([, key]) => canonicalJson(payloadField(before, key)) !== canonicalJson(payloadField(after, key)),
  ).map(([field]) => field)
}

const equivalentRevisionContent = (
  left: NormalizedAgentRevisionContent,
  right: NormalizedAgentRevisionContent,
): boolean => canonicalJson(normalizedRevisionPayload(left)) === canonicalJson(normalizedRevisionPayload(right))

/** Product-domain commit service. Every returned record has already crossed the Repository commit point. */
export class CoreService {
  readonly #repository: CoreRepository
  readonly #now: () => number
  readonly #nextUlid: () => string

  constructor(repository: CoreRepository, options: CoreServiceOptions = {}) {
    this.#repository = repository
    this.#now = options.now ?? Date.now
    this.#nextUlid = options.nextUlid ?? monotonicFactory()
  }

  listAgents(): readonly CreateAgentCommit[] {
    return this.#repository.listAgents()
  }

  createAgent(input: AgentRevisionContent): CreateAgentCommit {
    const content = parseAgentRevisionContent(input)
    const createdAt = this.#timestamp()
    const agentId = AgentIdSchema.parse(`agt_${this.#nextUlid()}`)
    const revisionId = AgentRevisionIdSchema.parse(`arev_${this.#nextUlid()}`)
    const revision: AgentRevisionRecord = {
      ...content,
      id: revisionId,
      agentId,
      revision: 1,
      contentDigest: digestRevision(content),
      createdAt,
    }
    const definition: AgentDefinitionRecord = { id: agentId, currentRevisionId: revisionId, createdAt }
    const commit = { definition, revision }
    this.#repository.createAgent(commit)
    return commit
  }

  createAgentWithChannel(
    input: AgentRevisionContent,
    channelInput: {
      readonly connectionId: ConnectionId
      readonly kind: ChannelRecord['kind']
      readonly platformChannelId?: string
      readonly displayName?: string
      readonly triggerPolicy: BindingTriggerPolicy
    },
  ): CreateAgentWithChannelCommit {
    if (!this.#repository.getConnection(channelInput.connectionId)) {
      throw new Error(`Unknown connection: ${channelInput.connectionId}`)
    }
    const content = parseAgentRevisionContent(input)
    const createdAt = this.#timestamp()
    const agentId = AgentIdSchema.parse(`agt_${this.#nextUlid()}`)
    const revisionId = AgentRevisionIdSchema.parse(`arev_${this.#nextUlid()}`)
    const channelId = ChannelIdSchema.parse(`chn_${this.#nextUlid()}`)
    const revision: AgentRevisionRecord = {
      ...content,
      id: revisionId,
      agentId,
      revision: 1,
      contentDigest: digestRevision(content),
      createdAt,
    }
    const definition: AgentDefinitionRecord = { id: agentId, currentRevisionId: revisionId, createdAt }
    const channel: ChannelRecord = {
      id: channelId,
      connectionId: channelInput.connectionId,
      platformChannelId: channelInput.platformChannelId ?? `internal-${agentId}`,
      kind: channelInput.kind,
      ...(channelInput.displayName === undefined ? {} : { displayName: channelInput.displayName }),
      autoCreatedForAgentId: agentId,
      createdAt,
    }
    const binding: BindingRecord = {
      channelId,
      agentId,
      triggerPolicy: channelInput.triggerPolicy,
      paused: false,
      processingFeedback: 'auto',
      localAgentMessages: 'observe',
      activityTriggerOverrides: {},
      responseTiming: {},
      boundAt: createdAt,
    }
    const commit = { definition, revision, channel, binding }
    this.#repository.createAgentWithChannel(commit)
    return commit
  }

  reviseAgent(agentId: AgentId, expectedCurrentRevisionId: AgentRevisionId, input: AgentRevisionContent) {
    const current = this.#repository.getAgent(agentId)
    if (!current) throw new Error(`Unknown agent: ${agentId}`)
    if (current.definition.currentRevisionId !== expectedCurrentRevisionId) {
      throw new Error(`Agent revision conflict: expected ${expectedCurrentRevisionId}.`)
    }
    // Callers that rebuild a revision without these choices (a capability change, a persona import) keep them.
    const content = parseAgentRevisionContent({
      ...input,
      compaction: input.compaction ?? current.revision.compaction,
      subConversationModels: input.subConversationModels ?? current.revision.subConversationModels,
      fallbackModels: input.fallbackModels ?? current.revision.fallbackModels,
      aliases: input.aliases ?? current.revision.aliases,
    })
    if (equivalentRevisionContent(content, revisionContent(current.revision))) return current
    const digest = digestRevision(content)
    const existing =
      this.#repository.getAgentRevisionByDigest(agentId, digest) ??
      this.#repository
        .listAgentRevisions(agentId)
        .find((candidate) => equivalentRevisionContent(content, revisionContent(candidate)))
    if (existing) {
      const definition = { ...current.definition, currentRevisionId: existing.id }
      this.#repository.activateAgentRevision(definition, existing, expectedCurrentRevisionId)
      return { definition, revision: existing }
    }
    const revision: AgentRevisionRecord = {
      ...content,
      id: AgentRevisionIdSchema.parse(`arev_${this.#nextUlid()}`),
      agentId,
      revision: this.#repository.getNextAgentRevisionNumber(agentId),
      contentDigest: digest,
      createdAt: this.#timestamp(),
    }
    const definition = { ...current.definition, currentRevisionId: revision.id }
    this.#repository.appendAgentRevision(definition, revision, expectedCurrentRevisionId)
    return { definition, revision }
  }

  /** Every Revision of an agent, oldest first, with the fields each one changed from its predecessor. */
  listAgentRevisionHistory(agentId: AgentId): readonly {
    readonly revision: AgentRevisionRecord
    readonly changedFields: readonly AgentRevisionChangedField[]
  }[] {
    if (!this.#repository.getAgent(agentId)) throw new Error(`Unknown agent: ${agentId}`)
    const revisions = [...this.#repository.listAgentRevisions(agentId)].sort(
      (left, right) => left.revision - right.revision,
    )
    return revisions.map((revision, index) => {
      const previous = revisions[index - 1]
      return { revision, changedFields: previous === undefined ? [] : diffAgentRevisions(previous, revision) }
    })
  }

  /**
   * Makes an earlier Revision current again. The existing immutable Revision is re-activated, never copied;
   * running Sessions roll over at their next safe point exactly as for any other revision change.
   */
  restoreAgentRevision(agentId: AgentId, revisionId: AgentRevisionId, expectedCurrentRevisionId: AgentRevisionId) {
    const target = this.#repository.getAgentRevision(revisionId)
    if (!target || target.agentId !== agentId) throw new Error(`Unknown agent revision: ${revisionId}`)
    return this.reviseAgent(agentId, expectedCurrentRevisionId, revisionContent(target))
  }

  /**
   * Replaces the agent's presentation fields. `null` clears a field; `undefined` keeps it. Appearance is
   * deliberately outside AgentRevision, so it never rolls Sessions over.
   */
  updateAgentAppearance(
    agentId: AgentId,
    patch: { readonly hue?: number | null | undefined; readonly avatarAssetId?: AssetId | null | undefined },
  ): AgentAppearance {
    const current = this.#repository.getAgent(agentId)
    if (!current) throw new Error(`Unknown agent: ${agentId}`)
    if (
      patch.hue !== undefined &&
      patch.hue !== null &&
      (!Number.isInteger(patch.hue) || patch.hue < 0 || patch.hue > 359)
    ) {
      throw new TypeError('Agent hue must be an integer between 0 and 359.')
    }
    const previous = current.definition.appearance ?? {}
    const hue = patch.hue === undefined ? previous.hue : (patch.hue ?? undefined)
    const avatarAssetId =
      patch.avatarAssetId === undefined ? previous.avatarAssetId : (patch.avatarAssetId ?? undefined)
    const appearance: AgentAppearance = {
      ...(hue === undefined ? {} : { hue }),
      ...(avatarAssetId === undefined ? {} : { avatarAssetId }),
    }
    this.#repository.updateAgentAppearance(agentId, appearance, this.#timestamp())
    return appearance
  }

  /** Removes an intelligent-agent from active product state while preserving immutable history. */
  deleteAgent(agentId: AgentId): void {
    if (!this.#repository.getAgent(agentId)) throw new Error(`Unknown agent: ${agentId}`)
    this.#repository.tombstoneAgent(agentId, this.#timestamp())
  }

  createConnection(input: {
    readonly adapterKey: string
    readonly config: JsonValue
    readonly credentialRefs?: Readonly<Record<string, string>>
    readonly activityTriggerDefaults?: readonly AdapterActivityKey[]
    readonly accountKey?: string
    readonly alias?: string
  }): ConnectionRecord {
    const parsed = connectionInputSchema.parse(input)
    const record: ConnectionRecord = {
      id: ConnectionIdSchema.parse(`con_${this.#nextUlid()}`),
      adapterKey: parsed.adapterKey,
      ...(parsed.accountKey === undefined ? {} : { accountKey: parsed.accountKey }),
      config: parsed.config,
      credentialRefs: parsed.credentialRefs,
      activityTriggerDefaults: parsed.activityTriggerDefaults,
      createdAt: this.#timestamp(),
      ...(parsed.alias === undefined ? {} : { alias: parsed.alias }),
    }
    this.#repository.createConnection(record)
    return record
  }

  updateConnectionAlias(connectionId: ConnectionId, alias?: string): ConnectionRecord {
    const current = this.#repository.getConnection(connectionId)
    if (!current) throw new Error(`Unknown connection: ${connectionId}`)
    const normalizedAlias = normalizeConnectionAlias(alias)
    this.#repository.updateConnectionAlias(connectionId, normalizedAlias)
    if (normalizedAlias === undefined) {
      return {
        id: current.id,
        adapterKey: current.adapterKey,
        ...(current.accountKey === undefined ? {} : { accountKey: current.accountKey }),
        config: current.config,
        credentialRefs: current.credentialRefs,
        activityTriggerDefaults: current.activityTriggerDefaults,
        createdAt: current.createdAt,
      }
    }
    return { ...current, alias: normalizedAlias }
  }

  updateConnectionConfig(connectionId: ConnectionId, config: JsonValue): ConnectionRecord {
    const current = this.#repository.getConnection(connectionId)
    if (!current) throw new Error('Unknown connection: ' + connectionId)
    const parsedConfig = JsonValueSchema.parse(config)
    this.#repository.updateConnectionConfig(connectionId, parsedConfig)
    return { ...current, config: parsedConfig }
  }

  updateConnectionProvisioning(
    connectionId: ConnectionId,
    input: { readonly config: JsonValue; readonly credentialRefs: Readonly<Record<string, string>> },
  ): ConnectionRecord {
    const current = this.#repository.getConnection(connectionId)
    if (!current) throw new Error('Unknown connection: ' + connectionId)
    const parsed = connectionInputSchema.parse({
      adapterKey: current.adapterKey,
      ...(current.accountKey === undefined ? {} : { accountKey: current.accountKey }),
      config: input.config,
      credentialRefs: input.credentialRefs,
      activityTriggerDefaults: current.activityTriggerDefaults,
      ...(current.alias === undefined ? {} : { alias: current.alias }),
    })
    this.#repository.updateConnectionProvisioning(connectionId, parsed.config, parsed.credentialRefs)
    return { ...current, config: parsed.config, credentialRefs: parsed.credentialRefs }
  }

  updateConnectionActivityTriggerDefaults(
    connectionId: ConnectionId,
    activityKeys: readonly AdapterActivityKey[],
  ): ConnectionRecord {
    const current = this.#repository.getConnection(connectionId)
    if (!current) throw new Error(`Unknown connection: ${connectionId}`)
    const parsed = z.array(AdapterActivityKeySchema).parse(activityKeys)
    if (new Set(parsed).size !== parsed.length) throw new Error('Connection activity defaults must be unique.')
    this.#repository.updateConnectionActivityTriggerDefaults(connectionId, parsed)
    return { ...current, activityTriggerDefaults: parsed }
  }

  archiveConnection(connectionId: ConnectionId): ArchivedConnectionRecord {
    const current = this.#repository.getConnection(connectionId)
    if (!current) throw new Error(`Unknown connection: ${connectionId}`)
    const archivedAt = this.#timestamp()
    this.#repository.archiveConnection(connectionId, archivedAt)
    return { ...current, archivedAt }
  }

  restoreConnection(connectionId: ConnectionId): ConnectionRecord {
    const archived = this.#repository.getArchivedConnection(connectionId)
    if (!archived) throw new Error(`Unknown archived connection: ${connectionId}`)
    this.#repository.restoreConnection(connectionId)
    return {
      id: archived.id,
      adapterKey: archived.adapterKey,
      ...(archived.accountKey === undefined ? {} : { accountKey: archived.accountKey }),
      ...(archived.alias === undefined ? {} : { alias: archived.alias }),
      config: archived.config,
      credentialRefs: archived.credentialRefs,
      activityTriggerDefaults: archived.activityTriggerDefaults,
      createdAt: archived.createdAt,
    }
  }

  purgeConnection(connectionId: ConnectionId): void {
    if (!this.#repository.getConnection(connectionId) && !this.#repository.getArchivedConnection(connectionId)) {
      throw new Error(`Unknown connection: ${connectionId}`)
    }
    this.#repository.purgeConnection(connectionId)
  }

  listArchivedConnections(): readonly ArchivedConnectionRecord[] {
    return this.#repository.listArchivedConnections()
  }

  listConnections(): readonly ConnectionRecord[] {
    return this.#repository.listConnectionIdsByAdapter().flatMap((id) => {
      const connection = this.#repository.getConnection(id)
      return connection ? [connection] : []
    })
  }

  getConnection(connectionId: ConnectionId): ConnectionRecord | undefined {
    return this.#repository.getConnection(connectionId)
  }

  listConnectionsByAdapter(adapterKey: string): readonly ConnectionRecord[] {
    return this.#repository.listConnectionIdsByAdapter(adapterKey).flatMap((id) => {
      const connection = this.#repository.getConnection(id)
      return connection ? [connection] : []
    })
  }

  ensurePlatformIdentity(input: {
    readonly connectionId: ConnectionId
    readonly platformUserId: string
    readonly displayName?: string
    readonly observedAt: number
    /** The Adapter recognises this platform user as its own account. */
    readonly self?: boolean
  }): PlatformIdentityRecord {
    const parsed = connectionIdentitySchema.parse(input)
    assertRealPlatformUserId(parsed.platformUserId)
    if (!this.#repository.getConnection(input.connectionId)) {
      throw new Error(`Unknown connection: ${input.connectionId}`)
    }
    return this.#repository.ensurePlatformIdentity({
      id: PlatformIdentityIdSchema.parse(`pid_${this.#nextUlid()}`),
      connectionId: input.connectionId,
      platformUserId: parsed.platformUserId,
      ...(parsed.displayName === undefined ? {} : { displayName: parsed.displayName }),
      ...(parsed.self === true ? { self: 'member' as const } : {}),
    })
  }

  /** The Adapter reports the platform user id of the account this connection runs as (e.g. after login). */
  reportConnectionAccount(input: {
    readonly connectionId: ConnectionId
    readonly platformUserId: string
    readonly displayName?: string
    readonly observedAt: number
  }): PlatformIdentityRecord {
    const identity = this.ensurePlatformIdentity({ ...input, self: true })
    if (identity.self !== 'account') this.#repository.markAccountIdentity(input.connectionId, identity.id)
    return { ...identity, self: 'account' }
  }

  /** The platform user id the connection last reported as its own account, when it could tell. */
  connectionAccountPlatformUserId(connectionId: ConnectionId): string | undefined {
    return this.#repository.getAccountIdentity(connectionId)?.platformUserId
  }

  /**
   * The channel member that stands for the connection's own account. It always exists: the reported account when the
   * Adapter told it, otherwise a member it marked as itself, otherwise a placeholder identity with no platform id.
   */
  ensureSelfChannelMember(channelId: ChannelId): ChannelMemberRecord {
    const existing = this.#repository.findSelfChannelMember(channelId)
    const channel = this.#repository.getChannel(channelId)
    if (!channel) throw new Error(`Unknown channel: ${channelId}`)
    const account = this.#repository.getAccountIdentity(channel.connectionId)
    if (existing !== undefined) {
      const identity = this.#repository.getPlatformIdentity(existing.platformIdentityId)
      if (account === undefined || identity?.id === account.id) return existing
    }
    const identity =
      account ??
      this.#repository.ensurePlatformIdentity({
        id: PlatformIdentityIdSchema.parse(`pid_${this.#nextUlid()}`),
        connectionId: channel.connectionId,
        platformUserId: SELF_PLACEHOLDER_PLATFORM_USER_ID,
        self: 'member',
      })
    return this.#repository.ensureChannelMember({
      id: ChannelMemberIdSchema.parse(`mbr_${this.#nextUlid()}`),
      channelId,
      platformIdentityId: identity.id,
      ...(identity.displayName === undefined ? {} : { displayName: identity.displayName }),
    })
  }

  createChannel(input: {
    readonly connectionId: ConnectionId
    readonly platformChannelId: string
    readonly kind: ChannelRecord['kind']
    readonly displayName?: string
  }): ChannelRecord {
    const parsed = channelInputSchema.parse(input)
    if (!this.#repository.getConnection(input.connectionId))
      throw new Error(`Unknown connection: ${input.connectionId}`)
    const record: ChannelRecord = {
      id: ChannelIdSchema.parse(`chn_${this.#nextUlid()}`),
      connectionId: input.connectionId,
      platformChannelId: parsed.platformChannelId,
      kind: parsed.kind,
      ...(parsed.displayName === undefined ? {} : { displayName: parsed.displayName }),
      createdAt: this.#timestamp(),
    }
    this.#repository.createChannel(record)
    return this.#repository.getChannel(record.id)!
  }

  /** Removes a Channel from active product state while preserving its immutable facts. */
  deleteChannel(channelId: ChannelId): void {
    if (!this.#repository.getChannel(channelId)) throw new Error(`Unknown channel: ${channelId}`)
    this.#repository.tombstoneChannel(channelId, this.#timestamp())
  }

  ensureChannel(input: {
    readonly connectionId: ConnectionId
    readonly platformChannelId: string
    readonly kind: ChannelRecord['kind']
    readonly displayName?: string
    readonly observedAt: number
  }): ChannelRecord {
    const parsed = channelInputSchema.extend({ observedAt: z.number().int().safe().nonnegative() }).parse(input)
    if (!this.#repository.getConnection(input.connectionId)) {
      throw new Error(`Unknown connection: ${input.connectionId}`)
    }
    return this.#repository.ensureChannel({
      id: ChannelIdSchema.parse(`chn_${this.#nextUlid()}`),
      connectionId: input.connectionId,
      platformChannelId: parsed.platformChannelId,
      kind: parsed.kind,
      ...(parsed.displayName === undefined ? {} : { displayName: parsed.displayName }),
      createdAt: parsed.observedAt,
    })
  }

  updateChannelDisplayName(
    channelId: ChannelId,
    displayName: string,
    source: 'local' | 'platform' = 'local',
  ): ChannelRecord {
    const parsed = z.string().trim().max(120).parse(displayName)
    const current = this.#repository.getChannel(channelId)
    if (!current) throw new Error(`Unknown channel: ${channelId}`)
    if (!parsed && (source === 'platform' || current.kind === 'internal' || !current.platformDisplayName))
      throw new Error('还没有可用的平台名称，请填写频道名称。')
    this.#repository.updateChannelDisplayName(channelId, parsed, source)
    return this.#repository.getChannel(channelId)!
  }

  observeChannelMember(input: {
    readonly connectionId: ConnectionId
    readonly channelId: ChannelId
    readonly platformUserId: string
    readonly displayName?: string
    readonly observedAt: number
    /** The Adapter recognises this member as its own account. */
    readonly self?: boolean
  }): { readonly identity: PlatformIdentityRecord; readonly member: ChannelMemberRecord } {
    const parsed = observedIdentitySchema.parse(input)
    const channel = this.#repository.getChannel(input.channelId)
    if (!channel || channel.connectionId !== input.connectionId) {
      throw new Error(`Channel ${input.channelId} does not belong to connection ${input.connectionId}.`)
    }
    const identity = this.ensurePlatformIdentity({
      connectionId: input.connectionId,
      platformUserId: parsed.platformUserId,
      ...(parsed.displayName === undefined ? {} : { displayName: parsed.displayName }),
      observedAt: parsed.observedAt,
      ...(parsed.self === true ? { self: true } : {}),
    })
    const member = this.#repository.ensureChannelMember({
      id: ChannelMemberIdSchema.parse(`mbr_${this.#nextUlid()}`),
      channelId: input.channelId,
      platformIdentityId: identity.id,
      ...(parsed.displayName === undefined ? {} : { displayName: parsed.displayName }),
    })
    return { identity, member }
  }

  /**
   * Who a channel member is relative to this host: the channel's own account, or the account another local connection
   * of the same Adapter reported (with that connection's channel for the same platform channel, when it has one).
   * Only reported account ids are compared, so a placeholder or a guessed name never matches.
   */
  describeChannelMember(
    channelId: ChannelId,
    memberId: ChannelMemberId,
  ):
    | { readonly kind: 'self' }
    | { readonly kind: 'local-account'; readonly connectionId: ConnectionId; readonly channelId?: ChannelId }
    | { readonly kind: 'member' }
    | undefined {
    const channel = this.#repository.getChannel(channelId)
    const member = this.#repository.getChannelMember(memberId)
    if (!channel || !member || member.channelId !== channelId) return undefined
    const identity = this.#repository.getPlatformIdentity(member.platformIdentityId)
    if (!identity) return undefined
    if (identity.self !== undefined) return { kind: 'self' }
    const local = this.#localAccounts(channel).find((account) => account.platformUserId === identity.platformUserId)
    if (local === undefined) return { kind: 'member' }
    return {
      kind: 'local-account',
      connectionId: local.connectionId,
      ...(local.channelId === undefined ? {} : { channelId: local.channelId }),
    }
  }

  /**
   * Accounts other local connections of the same Adapter reported, with their channel for the same platform channel.
   * Each also gets a member in this channel, so the agent can reference it like any member it has seen.
   */
  localAccountMembers(
    channelId: ChannelId,
    observedAt: number,
  ): readonly {
    readonly connectionId: ConnectionId
    readonly channelId: ChannelId
    readonly member: ChannelMemberRecord
  }[] {
    const channel = this.#repository.getChannel(channelId)
    if (!channel || channel.kind === 'internal') return []
    return this.#localAccounts(channel).flatMap((account) => {
      if (account.channelId === undefined) return []
      const { member } = this.observeChannelMember({
        connectionId: channel.connectionId,
        channelId,
        platformUserId: account.platformUserId,
        ...(account.displayName === undefined ? {} : { displayName: account.displayName }),
        observedAt,
      })
      return [{ connectionId: account.connectionId, channelId: account.channelId, member }]
    })
  }

  /** Read-only form of {@link localAccountMembers}: other local connections' accounts and their channel, if any. */
  listLocalAccounts(
    channelId: ChannelId,
  ): readonly { readonly connectionId: ConnectionId; readonly channelId?: ChannelId }[] {
    const channel = this.#repository.getChannel(channelId)
    if (!channel || channel.kind === 'internal') return []
    return this.#localAccounts(channel).map((account) => ({
      connectionId: account.connectionId,
      ...(account.channelId === undefined ? {} : { channelId: account.channelId }),
    }))
  }

  #localAccounts(channel: ChannelRecord) {
    const connection = this.#repository.getConnection(channel.connectionId)
    if (!connection) return []
    return this.#repository.listConnectionIdsByAdapter(connection.adapterKey).flatMap((otherId) => {
      if (otherId === channel.connectionId) return []
      const account = this.#repository.getAccountIdentity(otherId)
      if (account === undefined) return []
      const otherChannel = this.#repository.getChannelByPlatformId(otherId, channel.platformChannelId)
      return [
        {
          connectionId: otherId,
          platformUserId: account.platformUserId,
          ...(account.displayName === undefined ? {} : { displayName: account.displayName }),
          ...(otherChannel === undefined ? {} : { channelId: otherChannel.id }),
        },
      ]
    })
  }

  resolveChannelMemberIdentity(
    connectionId: ConnectionId,
    channelId: ChannelId,
    memberId: ChannelMemberId,
  ): PlatformIdentityRecord | undefined {
    const channel = this.#repository.getChannel(channelId)
    if (!channel || channel.connectionId !== connectionId) return undefined
    const member = this.#repository.getChannelMember(memberId)
    if (!member || member.channelId !== channelId) return undefined
    const identity = this.#repository.getPlatformIdentity(member.platformIdentityId)
    return identity?.connectionId === connectionId ? identity : undefined
  }

  getChannel(channelId: ChannelId): ChannelRecord | undefined {
    return this.#repository.getChannel(channelId)
  }

  getChannelByPlatformId(connectionId: ConnectionId, platformChannelId: string): ChannelRecord | undefined {
    return this.#repository.getChannelByPlatformId(connectionId, platformChannelId)
  }

  listChannelsByConnection(connectionId: ConnectionId): readonly ChannelRecord[] {
    return this.#repository.listChannelIdsByConnection(connectionId).flatMap((id) => {
      const channel = this.#repository.getChannel(id)
      return channel ? [channel] : []
    })
  }

  listPlatformUsers(): readonly PlatformUserDirectoryRecord[] {
    return this.#repository.listPlatformUsers()
  }

  resolvePlatformMessage(
    connectionId: ConnectionId,
    channelId: ChannelId,
    platformMessageId: string,
  ): PlatformMessageReferenceRecord | undefined {
    return this.#repository.resolvePlatformMessage(connectionId, channelId, platformMessageId)
  }

  resolveLogicalMessagePlatformId(
    connectionId: ConnectionId,
    channelId: ChannelId,
    logicalMessageId: LogicalMessageId,
  ): string | undefined {
    return this.#repository.resolveLogicalMessagePlatformId(connectionId, channelId, logicalMessageId)
  }

  createBinding(input: {
    readonly channelId: ChannelId
    readonly agentId: AgentId
    readonly triggerPolicy: BindingTriggerPolicy
    readonly processingFeedback?: 'auto' | 'off'
    readonly localAgentMessages?: 'observe' | 'trigger'
    readonly activityTriggerOverrides?: Readonly<Record<AdapterActivityKey, boolean>>
    readonly responseTiming?: ResponseTimingSettings
  }): BindingRecord {
    const parsed = bindingInputSchema.parse(input)
    if (!this.#repository.getChannel(input.channelId)) throw new Error(`Unknown channel: ${input.channelId}`)
    if (!this.#repository.getAgent(input.agentId)) throw new Error(`Unknown agent: ${input.agentId}`)
    const existing = this.#repository.getBinding(input.channelId)
    if (existing) throw new Error(`Channel is already bound to ${existing.agentId}.`)
    const record: BindingRecord = {
      channelId: input.channelId,
      agentId: input.agentId,
      triggerPolicy: parsed.triggerPolicy,
      paused: false,
      processingFeedback:
        input.processingFeedback ?? this.#repository.getChannel(input.channelId)?.preferredProcessingFeedback ?? 'auto',
      localAgentMessages: parsed.localAgentMessages,
      activityTriggerOverrides: parsed.activityTriggerOverrides,
      responseTiming: parsed.responseTiming,
      boundAt: this.#timestamp(),
    }
    return this.#repository.replaceBinding(record)
  }

  replaceBinding(input: {
    readonly channelId: ChannelId
    readonly agentId: AgentId
    readonly triggerPolicy: BindingTriggerPolicy
    readonly processingFeedback?: 'auto' | 'off'
    readonly localAgentMessages?: 'observe' | 'trigger'
    readonly activityTriggerOverrides?: Readonly<Record<AdapterActivityKey, boolean>>
    readonly responseTiming?: ResponseTimingSettings
  }): BindingRecord {
    const parsed = bindingInputSchema.parse(input)
    if (!this.#repository.getChannel(input.channelId)) throw new Error(`Unknown channel: ${input.channelId}`)
    if (!this.#repository.getAgent(input.agentId)) throw new Error(`Unknown agent: ${input.agentId}`)
    const previous = this.#repository.getBinding(input.channelId)
    return this.#repository.replaceBinding({
      channelId: input.channelId,
      agentId: input.agentId,
      triggerPolicy: parsed.triggerPolicy,
      // Editing the rule keeps the pause; a different agent starts unpaused.
      paused: previous?.agentId === input.agentId && previous.paused,
      processingFeedback:
        input.processingFeedback ?? this.#repository.getChannel(input.channelId)?.preferredProcessingFeedback ?? 'auto',
      localAgentMessages: parsed.localAgentMessages,
      activityTriggerOverrides: parsed.activityTriggerOverrides,
      responseTiming: parsed.responseTiming,
      boundAt: this.#timestamp(),
    })
  }

  clearBinding(channelId: ChannelId): void {
    if (!this.#repository.getChannel(channelId)) throw new Error(`Unknown channel: ${channelId}`)
    this.#repository.clearBinding(channelId)
  }

  listBindings(channelId: ChannelId): readonly BindingRecord[] {
    return this.#repository.listBindings(channelId)
  }

  appendInbound(event: AdapterChannelInboundEvent): AppendChannelEventCommit {
    const connection = this.#repository.getConnection(event.connectionId)
    if (!connection || connection.adapterKey !== event.adapterKey) {
      throw new Error(`Inbound adapter does not own connection ${event.connectionId}.`)
    }
    const channel = this.#repository.getChannel(event.channelId)
    if (!channel || channel.connectionId !== event.connectionId) {
      throw new Error(`Inbound channel ${event.channelId} does not belong to connection ${event.connectionId}.`)
    }
    if (event.senderMemberId !== undefined) {
      const member = this.#repository.getChannelMember(event.senderMemberId)
      if (!member || member.channelId !== event.channelId) {
        throw new Error(`Inbound sender ${event.senderMemberId} does not belong to channel ${event.channelId}.`)
      }
    }
    const searchText = messagePartsSearchText(event.parts)
    const target =
      event.targetLogicalMessageId !== undefined
        ? this.#repository.resolveLogicalMessage(event.connectionId, event.channelId, event.targetLogicalMessageId)
        : event.targetPlatformMessageId === undefined
          ? undefined
          : this.#repository.resolvePlatformMessage(event.connectionId, event.channelId, event.targetPlatformMessageId)
    if (event.targetLogicalMessageId !== undefined && target === undefined) {
      throw new Error('Inbound target logical message does not belong to this Connection and Channel.')
    }
    const record: ChannelEventRecord = {
      id: ChannelEventIdSchema.parse(`evt_${this.#nextUlid()}`),
      logicalMessageId: LogicalMessageIdSchema.parse(`msg_${this.#nextUlid()}`),
      channelId: event.channelId,
      ...(event.platformMessageId === undefined ? {} : { platformMessageId: event.platformMessageId }),
      kind: event.kind,
      ...(event.activityKey === undefined ? {} : { activityKey: event.activityKey }),
      ...(event.targetPlatformMessageId === undefined
        ? {}
        : { targetPlatformMessageId: event.targetPlatformMessageId }),
      ...(target === undefined ? {} : { targetLogicalMessageId: target.logicalMessageId }),
      ...(event.senderMemberId === undefined ? {} : { senderMemberId: event.senderMemberId }),
      parts: event.parts,
      sourceTimestamp: event.platformTimestamp,
      receivedAt: event.receivedAt,
      dedupeKey: event.dedupeKey,
      ...(event.facts === undefined ? {} : { facts: event.facts }),
      searchText,
    }
    const occurrences = event.assetOccurrences ?? []
    for (const occurrence of occurrences) {
      const part = record.parts[occurrence.partIndex]
      if (part === undefined || !messagePartAssetIds(part).includes(occurrence.assetId)) {
        throw new Error(`Asset occurrence does not match message part ${occurrence.partIndex}.`)
      }
    }
    return this.#repository.appendChannelEvent(record, occurrences)
  }

  appendConnectionInbound(event: AdapterConnectionInboundEvent): AppendConnectionEventCommit {
    const connection = this.#repository.getConnection(event.connectionId)
    if (!connection || connection.adapterKey !== event.adapterKey) {
      throw new Error(`Inbound adapter does not own connection ${event.connectionId}.`)
    }
    for (const identityId of [event.actorIdentityId, event.subjectIdentityId]) {
      if (identityId === undefined) continue
      const identity = this.#repository.getPlatformIdentity(identityId)
      if (!identity || identity.connectionId !== event.connectionId) {
        throw new Error(`Inbound identity ${identityId} does not belong to connection ${event.connectionId}.`)
      }
    }
    const record: ConnectionEventRecord = {
      id: ConnectionEventIdSchema.parse(`cev_${this.#nextUlid()}`),
      connectionId: event.connectionId,
      activityKey: event.activityKey,
      summary: event.summary,
      ...(event.actorIdentityId === undefined ? {} : { actorIdentityId: event.actorIdentityId }),
      ...(event.subjectIdentityId === undefined ? {} : { subjectIdentityId: event.subjectIdentityId }),
      sourceTimestamp: event.sourceTimestamp,
      receivedAt: event.receivedAt,
      dedupeKey: event.dedupeKey,
      ...(event.facts === undefined ? {} : { facts: event.facts }),
    }
    return this.#repository.appendConnectionEvent(record)
  }

  listConnectionEvents(
    connectionId: ConnectionId,
    options?: Parameters<CoreRepository['listConnectionEvents']>[1],
  ): readonly ConnectionEventRecord[] {
    if (!this.#repository.getConnection(connectionId)) throw new Error(`Unknown connection: ${connectionId}`)
    return this.#repository.listConnectionEvents(connectionId, options)
  }

  #timestamp(): number {
    const value = this.#now()
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Clock must return a non-negative integer.')
    return value
  }
}

export { canonicalJson, digestRevision }

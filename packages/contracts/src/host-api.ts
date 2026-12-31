import { CommandCatalogEntrySchema, CommandExecutionRecordSchema, CommandPolicySchema } from './commands.js'
import { z } from 'zod'
import {
  hostLogDebugLeaseSchema,
  hostLogDebugRequestSchema,
  hostLogEntrySchema,
  hostLogPageSchema,
  hostLogSettingsSchema,
  hostLogSourceSchema,
  hostLogStatusSchema,
} from './logs.js'
import {
  EXTENSION_DOWNLOAD_MAX_BYTES,
  EXTENSION_DOWNLOAD_MIN_BYTES,
  McpServerFormSchema,
} from './extension-capabilities.js'
import {
  BoundCredentialsSchema,
  CredentialBindingsRequestSchema,
  CreateCredentialRequestSchema,
  CredentialsViewSchema,
  CredentialUsesViewSchema,
  RemoveCredentialRequestSchema,
  RemoveCredentialResultSchema,
  ReplaceCredentialValueRequestSchema,
  SetModelProviderAccessRequestSchema,
  UpdateCredentialRequestSchema,
} from './credentials.js'
import {
  AddLinkedAccountRequestSchema,
  LinkedAccountMethodSchema,
  LinkedAccountPlatformIdSchema,
  LinkedAccountUsesViewSchema,
  LinkedAccountViewSchema,
  LocalGithubLoginSchema,
  RemoveLinkedAccountRequestSchema,
  ReplaceLinkedAccountTokenRequestSchema,
} from './linked-accounts.js'
import { HostUpgradeSummarySchema, RuntimeCompatibilityDiagnosticSchema } from './runtime-compatibility.js'
import { AgentAliasesSchema, ResponseTimingSettingsSchema } from './response-timing.js'
import { CompactionThresholdRatioSchema } from './compaction-threshold.js'
import {
  AgentIdSchema,
  AgentRevisionIdSchema,
  AuthoringAttemptIdSchema,
  SubConversationIdSchema,
  AuthoringTaskIdSchema,
  AssetIdSchema,
  ChannelEventIdSchema,
  AdapterActivityKeySchema,
  ChannelIdSchema,
  ChannelMemberIdSchema,
  ConnectionIdSchema,
  CredentialIdSchema,
  LinkedAccountIdSchema,
  ConnectionEventIdSchema,
  DshPluginEntryIdSchema,
  DshPluginPackageIdSchema,
  ExtensionIdSchema,
  ExtensionRevisionIdSchema,
  HostUiPageInstanceIdSchema,
  EpisodeIdSchema,
  JsonValueSchema,
  LogicalMessageIdSchema,
  RichExtensionSchema,
  RichTargetUrlSchema,
  OutboundIntentIdSchema,
  PlatformIdentityIdSchema,
  PromptDocumentV1Schema,
  promptDocumentPlainText,
} from './domain.js'
import {
  ClientNotificationSchema,
  ManagementDeviceIdSchema,
  ManagementDeviceViewSchema,
  ManagementLoginCodeSchema,
  ManagementPairingCodeSchema,
  ManagementLoginRequestViewSchema,
  ManagementPasskeyViewSchema,
  ManagementSignInViewSchema,
} from './management-api.js'
import { ConfigSchemaDocumentSchema } from './config-schema.js'
import {
  CommunityExtensionDetailSchema,
  CommunityExtensionSummarySchema,
  CommunityExtensionSortSchema,
  CommunityFreshnessSchema,
  CommunityListingInputSchema,
  CommunityReleaseIdSchema,
  CommunityReviewStatusSchema,
  CommunityStatusSchema,
  CommunityEndpointSchema,
  CommunitySyncSchema,
  CommunityMyExtensionSchema,
  CommunityReviewReportSchema,
} from './community.js'
import {
  COMMUNITY_PERSONA_AVATAR_TYPES,
  COMMUNITY_PERSONA_MAX_LENGTH,
  CommunityMyPersonaSchema,
  CommunityMyPersonasSchema,
  CommunityPersonaDetailSchema,
  CommunityPersonaIdSchema,
  CommunityPersonaRevisionIdSchema,
  CommunityPersonaSummarySchema,
} from './community-personas.js'
import {
  DshNxtHostUiSchema,
  EMPTY_EXTENSION_UI_CONTRIBUTIONS,
  ExtensionUiContributionsSchema,
  PanelContributionSchema,
  RichKindSchema,
  HostPageContributionSchema,
  HostIconNameSchema,
  HostUiKitComponentNameSchema,
  HostUiPageGeometryEvidenceSchema,
  HostUiPageEntrySchema,
  HostUiPermissionDeclarationSchema,
  ExtensionPanelAnchorSchema,
  ExtensionPermissionsSchema,
  ExtensionProvideSchema,
} from './extension-ui.js'

const EmptyParamsSchema = z.object({}).strict()
const NoRequestBodySchema = z.undefined()
const NonEmptyStringSchema = z.string().trim().min(1)
const DynamicIdSchema = NonEmptyStringSchema

const DynamicAttemptStatusSchema = z.enum([
  'awaiting-approval',
  'starting-host',
  'client-pending',
  'running',
  'waiting',
  'rejected',
  'failed',
  'cancelled',
  'stopped',
])

const DynamicHalfStateSchema = z
  .object({
    status: z.enum(['absent', 'pending', 'stopped', 'running', 'waiting', 'failed']),
    waitingFor: z.array(z.string()),
    error: z.string().optional(),
  })
  .strict()

const DynamicAttemptErrorSchema = z
  .object({
    phase: z.enum(['approval', 'host-load', 'host-apply', 'client-load', 'client-apply', 'client-render']),
    message: z.string(),
    stack: z.string().optional(),
    /** A render failure also names the contribution slot that failed and whether its frame gave up. */
    slot: NonEmptyStringSchema.optional(),
    abdicated: z.boolean().optional(),
    pluginId: DynamicIdSchema,
    packageId: DynamicIdSchema,
    pluginRunId: DynamicIdSchema,
  })
  .strict()

const DynamicLatestRunSchema = z
  .object({
    pluginRunId: DynamicIdSchema,
    packageId: DynamicIdSchema,
    mode: z.enum(['run', 'update']),
    status: DynamicAttemptStatusSchema,
    approvalRequestId: DynamicIdSchema.optional(),
    requiresApproval: z.boolean().optional(),
    host: DynamicHalfStateSchema,
    client: DynamicHalfStateSchema,
    error: DynamicAttemptErrorSchema.optional(),
  })
  .strict()

const AuthoringTaskStatusSchema = z.enum([
  'working',
  'awaiting-approval',
  'running',
  'ready',
  'repairing',
  'failed',
  'interrupted',
  'stopped',
  'completed',
  'paused',
])

const AuthoringAttemptStateSchema = z.enum([
  'drafting',
  'preflight-failed',
  'awaiting-approval',
  'starting-host',
  'loading-client',
  'verifying',
  'active',
  'failed',
  'rejected',
  'stopped',
])

const AuthoringAttemptSummarySchema = z
  .object({
    id: AuthoringAttemptIdSchema,
    ordinal: z.number().int().positive(),
    name: z.string(),
    purpose: z.string(),
    state: AuthoringAttemptStateSchema,
    riskDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    host: DynamicHalfStateSchema,
    client: DynamicHalfStateSchema,
    error: z
      .object({
        phase: z.enum([
          'preflight',
          'approval',
          'host-load',
          'host-apply',
          'client-load',
          'client-apply',
          'client-render',
          'verification',
          'settlement',
          'restore',
        ]),
        message: z.string(),
        repairable: z.boolean(),
      })
      .strict()
      .optional(),
    /** Verified without loading its interface, because no browser was available; the interface itself is unchecked. */
    uiUnverified: z.boolean().optional(),
    createdAt: z.number().int().nonnegative(),
    settledAt: z.number().int().nonnegative().optional(),
  })
  .strict()

const AuthoringTaskSummarySchema = z
  .object({
    id: AuthoringTaskIdSchema,
    agentId: AgentIdSchema,
    channelId: ChannelIdSchema,
    episodeId: EpisodeIdSchema,
    title: z.string(),
    requirementSummary: z.string(),
    status: AuthoringTaskStatusSchema,
    /** `create` builds a new extension; `revise` changes `targetExtensionId` starting from `baseRevisionId`. */
    kind: z.enum(['create', 'revise']).default('create'),
    targetExtensionId: ExtensionIdSchema.optional(),
    baseRevisionId: ExtensionRevisionIdSchema.optional(),
    referenceRevisionId: ExtensionRevisionIdSchema.optional(),
    /** Why the task is paused; it continues when the agent picks it up in a later conversation. */
    pausedReason: z.string().optional(),
    /** The conversation the task runs in is live, so its candidate can be previewed directly. */
    live: z.boolean().default(false),
    approvalPolicy: z.enum(['risk-stable', 'fully-automatic']),
    approvedRiskDigest: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    revision: z.number().int().positive(),
    activeAttempt: AuthoringAttemptSummarySchema.optional(),
    candidateAttempt: AuthoringAttemptSummarySchema.optional(),
    /** Latest attempt that still carries product verification evidence; it can be restored as the candidate. */
    verifiedAttempt: AuthoringAttemptSummarySchema.optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict()
const ConnectionAliasInputSchema = z
  .string()
  .trim()
  .max(80)
  .transform((value) => value || undefined)
const ConnectionAliasOutputSchema = z.string().trim().min(1).max(80)

export const HostApiErrorSchema = z
  .object({
    error: z
      .object({
        code: NonEmptyStringSchema,
        message: z.string(),
      })
      .strict(),
  })
  .strict()

// Reserved, versioned with the agent's model selection. Never registered as a DSH LLM provider.
export const ANTIGRAVITY_ENGINE = 'nxt:acp:antigravity'
const AgentModelSchema = z
  .object({
    provider: NonEmptyStringSchema,
    model: NonEmptyStringSchema,
    reasoningEffort: NonEmptyStringSchema.optional(),
  })
  .strict()

/**
 * An enable or disable request of one agent extension that has not settled: `waiting` until the agent reaches a safe
 * gap (its current reply ends), or `failed` with the reason until the next request replaces it.
 */
/** What one approval asks the user to grant and whether the current grant already covers it. */
export const ExtensionPermissionRequirementSchema = z
  .object({
    declaration: HostUiPermissionDeclarationSchema,
    permissionDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    approvalRequired: z.boolean(),
  })
  .strict()

export type ExtensionPermissionRequirement = z.output<typeof ExtensionPermissionRequirementSchema>

export const ExtensionActivationTransitionSchema = z
  .object({
    agentId: AgentIdSchema,
    target: z.enum(['enabled', 'disabled']),
    extensionRevisionId: ExtensionRevisionIdSchema.optional(),
    state: z.enum(['waiting', 'failed']),
    message: z.string().optional(),
    since: z.number().int().safe().nonnegative(),
  })
  .strict()

/** An install or version switch still waiting for the agents using the extension, or the one that failed last. */
export const ExtensionInstallTransitionSchema = z
  .object({
    extensionRevisionId: ExtensionRevisionIdSchema,
    state: z.enum(['waiting', 'failed']),
    message: z.string().optional(),
    since: z.number().int().safe().nonnegative(),
  })
  .strict()

export const ImageUnderstandingPolicyApiSchema = z
  .object({
    history: z
      .object({
        mode: z.literal('persistent-distinct'),
        detail: z.enum(['low', 'auto', 'high']),
        restoreAfterCompaction: z
          .object({
            recentMessages: z.number().int().min(1).max(100),
            maxImages: z.number().int().min(0).max(50),
          })
          .strict(),
        /** The most images one model request carries; absent means no limit. Optional for older hosts. */
        maxRequestImages: z.number().int().min(1).max(100).optional(),
      })
      .strict(),
    textModel: z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('disabled') }).strict(),
      z
        .object({
          mode: z.literal('auxiliary'),
          model: AgentModelSchema,
          maxTokens: z.number().int().min(256).max(8192),
        })
        .strict(),
    ]),
  })
  .strict()

export const CommandAccountUsageSchema = z.enum(['read', 'issues', 'pull-requests', 'push'])
/** What the user wants a granted account used for; told to the agent only. */
export type CommandAccountUsage = z.output<typeof CommandAccountUsageSchema>

/**
 * One linked account the agent's commands act as, at most one per platform (`service`). Grants saved before linked
 * accounts name the account without its `acc_` prefix; both forms resolve to the same account.
 */
const CommandAccountGrantSchema = z
  .object({
    service: LinkedAccountPlatformIdSchema,
    accountId: NonEmptyStringSchema.max(72),
    /** Told to the agent as guidance, not enforced; empty gives no hint. */
    usage: z.array(CommandAccountUsageSchema).max(4).default([]),
  })
  .strict()

const AgentCapabilitiesSchema = z
  .object({
    subagents: z.boolean(),
    fileTools: z.boolean(),
    webSearch: z.boolean(),
    dynamicCreation: z.boolean(),
    developmentShell: z.boolean(),
    unrestrictedFileAccess: z.boolean(),
    /** Absent in older clients means on. */
    scheduledTasks: z.boolean().default(true),
    /** Tools are called from one TypeScript program (`run_code`); takes effect only with `developmentShell`. */
    codeRun: z.boolean().default(false),
    /** Network for commands; absent in older clients means on. */
    commandNetwork: z.boolean().default(true),
    communityFeedbackAuto: z.boolean().default(false),
    /** Antigravity may invoke enabled extensions and individually granted host tools. */
    acpHostTools: z.boolean().optional(),
    /** Voice messages reach the agent with a transcript (附加功能 F10). */
    voiceTranscription: z.boolean().default(false),
    /** Looking up the community site's user documentation; absent in older clients means on. */
    communityDocs: z.boolean().default(true),
    /** Linked accounts this agent's commands act as, one per platform; absent in older clients means none. */
    commandAccounts: z.array(CommandAccountGrantSchema).max(8).default([]),
    /**
     * What the agent may do with extensions without the console: `manual` only develops and test-runs, `confirm` asks
     * an administrator in the channel for every step, `autonomous` takes ordinary steps that only affect itself.
     */
    extensionAutonomy: z.enum(['manual', 'confirm', 'autonomous']).default('manual'),
    /** Whose requests make the agent develop or change extensions: anyone in the channel, or administrators only. */
    extensionRequesters: z.enum(['everyone', 'admins']).default('everyone'),
    /**
     * Whose requests make the agent change extension configuration. With `everyone`, members may only have it change
     * ordinary fields of its own configuration; network fields, the host layer and credentials still need an
     * administrator.
     */
    extensionConfigRequesters: z.enum(['everyone', 'admins']).default('admins'),
  })
  .strict()

export const DynamicClientApprovalPolicySchema = z.enum(['manual', 'automatic'])

export const NotificationEventKeySchema = z.enum([
  'dynamic-client-approval-requested',
  'community-feedback-update',
  'credential-requested',
  'extension-notification',
])
export type NotificationEventKey = z.output<typeof NotificationEventKeySchema>

export const NotificationSettingsViewSchema = z
  .object({
    revision: z.number().int().positive().optional(),
    system: z.object({ enabled: z.boolean() }).strict(),
    bark: z
      .object({
        enabled: z.boolean(),
        serverUrl: z.url(),
        deviceKeyConfigured: z.boolean(),
      })
      .strict(),
    /** Defaults read an older host's view, which has none of these channels. */
    browserPush: z.object({ enabled: z.boolean() }).strict().default({ enabled: false }),
    wecom: z
      .object({ enabled: z.boolean(), webhookConfigured: z.boolean() })
      .strict()
      .default({ enabled: false, webhookConfigured: false }),
    ntfy: z
      .object({
        enabled: z.boolean(),
        serverUrl: z.url(),
        topicConfigured: z.boolean(),
        tokenConfigured: z.boolean(),
      })
      .strict()
      .default({ enabled: false, serverUrl: 'https://ntfy.sh', topicConfigured: false, tokenConfigured: false }),
    events: z
      .object({
        'dynamic-client-approval-requested': z.boolean(),
        'community-feedback-update': z.boolean().default(true),
        'credential-requested': z.boolean().default(true),
        'extension-notification': z.boolean().default(true),
      })
      .strict(),
  })
  .strict()

export const UpdateNotificationSettingsRequestSchema = z
  .object({
    expectedRevision: z.number().int().positive().optional(),
    system: z.object({ enabled: z.boolean() }).strict(),
    bark: z
      .object({
        enabled: z.boolean(),
        serverUrl: z.url(),
        deviceKey: z.string().trim().min(1).max(2048).optional(),
        clearDeviceKey: z.boolean().optional(),
      })
      .strict(),
    /** Channels an older client leaves out keep their stored values. */
    browserPush: z.object({ enabled: z.boolean() }).strict().optional(),
    wecom: z
      .object({
        enabled: z.boolean(),
        webhookUrl: z.url().max(2048).optional(),
        clearWebhookUrl: z.boolean().optional(),
      })
      .strict()
      .optional(),
    ntfy: z
      .object({
        enabled: z.boolean(),
        serverUrl: z.url(),
        topic: z.string().trim().min(1).max(64).optional(),
        token: z.string().trim().min(1).max(512).optional(),
        clearToken: z.boolean().optional(),
      })
      .strict()
      .optional(),
    events: z
      .object({
        'dynamic-client-approval-requested': z.boolean(),
        'community-feedback-update': z.boolean().optional(),
        'credential-requested': z.boolean().optional(),
        'extension-notification': z.boolean().optional(),
      })
      .strict(),
  })
  .strict()
  .refine((value) => !(value.bark.deviceKey !== undefined && value.bark.clearDeviceKey === true), {
    message: '不能同时更新并清除 Bark Device Key。',
    path: ['bark'],
  })

export const TestBarkNotificationRequestSchema = z
  .object({ serverUrl: z.url(), deviceKey: z.string().trim().min(1).max(2048).optional() })
  .strict()

export const TestWecomNotificationRequestSchema = z.object({ webhookUrl: z.url().max(2048).optional() }).strict()

export const TestNtfyNotificationRequestSchema = z
  .object({
    serverUrl: z.url(),
    topic: z.string().trim().min(1).max(64).optional(),
    token: z.string().trim().min(1).max(512).optional(),
  })
  .strict()

export const AccessSettingsViewSchema = z.object({ publicOrigin: z.url().optional() }).strict()

/** A browser subscribed to push; the settings page names it by `id`, never by its endpoint. */
export const PushSubscriptionViewSchema = z
  .object({
    id: z.string().regex(/^[a-f0-9]{32}$/u),
    deviceId: ManagementDeviceIdSchema,
    deviceLabel: z.string().min(1).max(80),
    label: z.string().min(1).max(80),
    createdAt: z.number().int().nonnegative(),
    lastDeliveredAt: z.number().int().nonnegative().optional(),
  })
  .strict()

export const RegisterPushSubscriptionRequestSchema = z
  .object({
    endpoint: z.url().max(2048),
    keys: z.object({ p256dh: z.string().min(1).max(256), auth: z.string().min(1).max(64) }).strict(),
    label: z.string().trim().min(1).max(80),
  })
  .strict()

/**
 * `bootId` names this run of the instance and is returned only to clients that sent `boot`, so older clients keep the
 * shape they parse strictly. A cursor from another run is replaced by the current baseline.
 */
export const ClientNotificationFeedResponseSchema = z
  .object({
    cursor: z.number().int().nonnegative(),
    notifications: z.array(ClientNotificationSchema),
    bootId: z.string().min(1).max(64).optional(),
  })
  .strict()

/** Longest a client may hold the notification request open waiting for news. */
export const CLIENT_NOTIFICATION_MAX_WAIT_SECONDS = 30

/** Which model writes one kind of compaction summary: that kind's default, or a model chosen for this agent. */
export const AgentCompactionModelChoiceSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('follow') }).strict(),
  z.object({ mode: z.literal('custom'), model: AgentModelSchema }).strict(),
])

/**
 * In-session compaction follows the main model by default, so the replayed conversation hits the provider's cache;
 * compaction into a new session follows the host's compaction model. `thresholdRatio` is the share of the context
 * window at which the conversation compacts; omitted uses the default.
 */
export const AgentCompactionPolicySchema = z
  .object({
    inSession: AgentCompactionModelChoiceSchema,
    newSession: AgentCompactionModelChoiceSchema,
    thresholdRatio: CompactionThresholdRatioSchema.optional(),
  })
  .strict()

/** The host's idle compaction threshold, summary model and wait limit. */
export const CompactionSettingsSchema = z
  .object({
    /** Minimum context occupancy for idle rollover; older settings inherit 50%. */
    idleThresholdPercent: z.number().int().min(1).max(100).default(50),
    newSessionModel: z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('main') }).strict(),
      z.object({ mode: z.literal('custom'), model: AgentModelSchema }).strict(),
    ]),
    /** Past this the new session starts with a fallback note instead of a summary. */
    timeoutSeconds: z.number().int().min(15).max(900),
    engineHandoff: z.enum(['quick', 'summary', 'fresh']).optional(),
  })
  .strict()

export type CompactionSettings = z.output<typeof CompactionSettingsSchema>

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
  idleThresholdPercent: 50,
  newSessionModel: { mode: 'main' },
  timeoutSeconds: 180,
}

export const FALLBACK_MODEL_LIMIT = 3

/**
 * Models an agent switches to, in order, when its main model has used up its quota or stays unavailable after the
 * usual retries. Empty leaves the main model alone, as before fallback models existed.
 */
export const AgentFallbackModelsSchema = z
  .array(AgentModelSchema)
  .max(FALLBACK_MODEL_LIMIT)
  .refine(
    (models) => new Set(models.map((model) => `${model.provider}\0${model.model}`)).size === models.length,
    '备用模型不能重复。',
  )

/** Why a channel conversation left its main model. */
export const ModelFallbackReasonSchema = z.enum(['quota', 'rate-limit', 'unavailable'])
export type ModelFallbackReason = z.output<typeof ModelFallbackReasonSchema>

/** How long a model that failed is passed over before conversations try it again. */
/** 设置 → 存储 → 扩展下载上限: the most one extension download (`files.fromUrl`) may write. */
export const ExtensionDownloadSettingsSchema = z
  .object({ maxBytes: z.number().int().min(EXTENSION_DOWNLOAD_MIN_BYTES).max(EXTENSION_DOWNLOAD_MAX_BYTES) })
  .strict()
export type ExtensionDownloadSettings = z.output<typeof ExtensionDownloadSettingsSchema>

export const ModelFallbackSettingsSchema = z
  .object({
    /** After rate limits, server errors, timeouts or empty replies that outlasted the usual retries. */
    unavailableCooldownMinutes: z.number().int().min(1).max(240),
    /** After the quota or balance ran out. */
    quotaCooldownMinutes: z.number().int().min(5).max(1440),
  })
  .strict()

export type ModelFallbackSettings = z.output<typeof ModelFallbackSettingsSchema>

export const DEFAULT_MODEL_FALLBACK_SETTINGS: ModelFallbackSettings = {
  unavailableCooldownMinutes: 10,
  quotaCooldownMinutes: 60,
}

/** The name an agent passes to open a sub-conversation on its main model; no candidate may take it. */
export const SUB_CONVERSATION_MAIN_MODEL = '主模型'

export const SUB_CONVERSATION_MODEL_LIMITS = { candidates: 8, name: 20, guidance: 200 } as const

/**
 * Models an agent may open sub-conversations with, each named so the agent can pick it and described so it knows
 * when to. Without a `default`, a sub-conversation opened without naming a model follows the main model.
 */
export const AgentSubConversationModelsSchema = z
  .object({
    candidates: z
      .array(
        z
          .object({
            // Names are listed to the agent separated by commas, so they carry none and no line breaks.
            name: z
              .string()
              .trim()
              .min(1, '请填写子对话模型的名称。')
              .max(SUB_CONVERSATION_MODEL_LIMITS.name)
              .regex(/^[^\s,，、]+(?: [^\s,，、]+)*$/u, '子对话模型的名称不能含换行、逗号或顿号。')
              .refine((name) => name !== SUB_CONVERSATION_MAIN_MODEL, `「${SUB_CONVERSATION_MAIN_MODEL}」是保留名称。`),
            model: AgentModelSchema,
            guidance: z.string().trim().max(SUB_CONVERSATION_MODEL_LIMITS.guidance),
          })
          .strict(),
      )
      .max(SUB_CONVERSATION_MODEL_LIMITS.candidates),
    default: z.string().trim().min(1).optional(),
  })
  .strict()
  .superRefine((policy, context) => {
    const names = policy.candidates.map((candidate) => candidate.name)
    if (new Set(names).size !== names.length)
      context.addIssue({ code: 'custom', message: '子对话模型的名称不能重复。' })
    if (policy.default !== undefined && !names.includes(policy.default)) {
      context.addIssue({ code: 'custom', message: '默认的子对话模型不在候选里。' })
    }
  })

export type AgentSubConversationModels = z.output<typeof AgentSubConversationModelsSchema>

export const NO_SUB_CONVERSATION_MODELS: AgentSubConversationModels = { candidates: [] }

const AgentRevisionRequestContentSchema = z
  .object({
    displayName: z.string().trim().min(1).max(80),
    persona: z
      .string()
      .max(64 * 1024)
      .default(''),
    personaDocument: PromptDocumentV1Schema.optional(),
    model: AgentModelSchema,
    imagePolicy: ImageUnderstandingPolicyApiSchema.optional(),
    dynamicClientApprovalPolicy: DynamicClientApprovalPolicySchema.optional(),
    compaction: AgentCompactionPolicySchema.optional(),
    subConversationModels: AgentSubConversationModelsSchema.optional(),
    fallbackModels: AgentFallbackModelsSchema.optional(),
    aliases: AgentAliasesSchema.optional(),
  })
  .strict()

const validatePersonaDocumentProjection = (
  value: z.output<typeof AgentRevisionRequestContentSchema>,
  context: z.core.$RefinementCtx<z.output<typeof AgentRevisionRequestContentSchema>>,
): void => {
  if (value.personaDocument !== undefined && promptDocumentPlainText(value.personaDocument) !== value.persona) {
    context.addIssue({
      code: 'custom',
      message: '人设文本必须与结构化人设文档一致。',
      path: ['personaDocument'],
      input: value,
    })
  }
}

const CreateAgentRequestSchema = AgentRevisionRequestContentSchema.extend({
  capabilities: AgentCapabilitiesSchema.optional(),
}).superRefine((value, context) => {
  validatePersonaDocumentProjection(value, context)
})

const ReviseAgentRequestSchema = AgentRevisionRequestContentSchema.extend({
  expectedCurrentRevisionId: AgentRevisionIdSchema,
}).superRefine((value, context) => {
  validatePersonaDocumentProjection(value, context)
})

// Defaults that fill capabilities for older clients must not
// reset them in a partial update.
const UpdateAgentCapabilitiesRequestSchema = AgentCapabilitiesSchema.partial()
  .extend({
    scheduledTasks: z.boolean().optional(),
    codeRun: z.boolean().optional(),
    commandNetwork: z.boolean().optional(),
    communityFeedbackAuto: z.boolean().optional(),
    voiceTranscription: z.boolean().optional(),
    communityDocs: z.boolean().optional(),
    commandAccounts: z.array(CommandAccountGrantSchema).max(8).optional(),
    extensionAutonomy: z.enum(['manual', 'confirm', 'autonomous']).optional(),
    extensionRequesters: z.enum(['everyone', 'admins']).optional(),
    extensionConfigRequesters: z.enum(['everyone', 'admins']).optional(),
  })
  .strict()
  .refine((value) => Object.values(value).some((entry) => entry !== undefined), '至少提供一个能力。')

const TriggerPolicySchema = z.enum(['always', 'mentioned-or-replied', 'smart', 'command', 'observe-only'])

export const WorkTreeOrderSchema = z
  .object({
    agentIds: z.array(AgentIdSchema),
    channelIdsByAgent: z.record(AgentIdSchema, z.array(ChannelIdSchema)),
    unboundChannelIds: z.array(ChannelIdSchema),
  })
  .strict()

export type WorkTreeOrder = z.output<typeof WorkTreeOrderSchema>

/** The group key of 「未接线」 in `collapsedGroupIds`; agent groups use the agent id. */
export const UNBOUND_CHANNEL_GROUP_ID = 'unbound'

/**
 * How the console arranges its channel list: pinned channels in their order and the groups it has collapsed. Shared
 * by every device signed in to the console; it never changes bindings.
 */
export const ChannelListViewSchema = z
  .object({
    pinnedChannelIds: z.array(ChannelIdSchema).max(200),
    collapsedGroupIds: z.array(z.union([AgentIdSchema, z.literal(UNBOUND_CHANNEL_GROUP_ID)])).max(500),
  })
  .strict()

export type ChannelListView = z.output<typeof ChannelListViewSchema>

const SnapshotMessagePartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string() }).strict(),
  z
    .object({ type: z.literal('mention'), memberId: ChannelMemberIdSchema, displayName: z.string().optional() })
    .strict(),
  z
    .object({
      type: z.literal('image'),
      assetId: AssetIdSchema,
      alt: z.string().optional(),
      sticker: z.literal(true).optional(),
    })
    .strict(),
  z.object({ type: z.literal('file'), assetId: AssetIdSchema, name: z.string().optional() }).strict(),
  z.object({ type: z.literal('audio'), assetId: AssetIdSchema }).strict(),
  z.object({ type: z.literal('quote'), messageId: LogicalMessageIdSchema }).strict(),
  z
    .object({
      type: z.literal('rich'),
      adapterKey: z.string().trim().min(1).max(64),
      kind: z.string().trim().min(1).max(64),
      summary: z.string().trim().min(1).max(500),
      title: z.string().trim().min(1).max(200).optional(),
      source: z.string().trim().min(1).max(80).optional(),
      targetUrl: RichTargetUrlSchema.optional(),
      previewAssetId: AssetIdSchema.optional(),
      extension: RichExtensionSchema.optional(),
    })
    .strict(),
])

/** Omission keeps the normal delivery to both the external channel and its agent. */
export const ConsoleAudienceSchema = z.enum(['agent-only', 'channel-only'])
export type ConsoleAudience = z.output<typeof ConsoleAudienceSchema>

export const HostSnapshotMessageSchema = z
  .object({
    id: z.union([ChannelEventIdSchema, OutboundIntentIdSchema]),
    channelId: ChannelIdSchema,
    role: z.enum(['member', 'agent', 'system']),
    parts: z.array(SnapshotMessagePartSchema),
    sender: z
      .object({
        memberId: ChannelMemberIdSchema,
        displayName: z.string().optional(),
        /** The sender is the account of this agent on this host, answering the channel through another connection. */
        localAgentId: AgentIdSchema.optional(),
      })
      .strict()
      .optional(),
    mentionedConnectionAccount: z.boolean().optional(),
    activityKey: AdapterActivityKeySchema.optional(),
    targetLogicalMessageId: LogicalMessageIdSchema.optional(),
    occurredAt: z.number().finite(),
    deliveryState: z.enum(['planned', 'sending', 'sent', 'partially-sent', 'failed', 'unknown']).optional(),
    /** Latest administrator resolution of an unsettled delivery; history keeps the original receipt state. */
    deliveryResolution: z
      .object({
        action: z.enum(['retry', 'confirm-delivered']),
        resolvedAt: z.number().int().safe().nonnegative(),
      })
      .strict()
      .optional(),
    origin: z.enum(['admin-console', 'command', 'extension-notice']).optional(),
    audience: ConsoleAudienceSchema.optional(),
    command: CommandExecutionRecordSchema.optional(),
    /** A host notice about extension work: a request an administrator must confirm, or what an action did. */
    extensionNotice: z.object({ requestNumber: z.number().int().positive().optional() }).strict().optional(),
    /** What the agent's inbound hooks decided for this message, when anything differs from the default. */
    inboundHook: z
      .object({
        trigger: z.enum(['default', 'suppress', 'force']),
        hidden: z.boolean(),
        annotation: z.string().optional(),
        /** What NekroNXT itself added for the agent, such as the transcript of a voice message. */
        hostAnnotations: z.array(z.object({ label: z.string(), text: z.string() }).strict()).optional(),
        extensions: z.array(z.string()),
        problems: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    /** Extensions that processed the agent's message before it was sent; `followUp` marks a message one appended. */
    outboundProcessing: z
      .object({
        extensions: z.array(z.string()),
        rewritten: z.boolean(),
        followUp: z.literal(true).optional(),
      })
      .strict()
      .optional(),
    /** A scheduled task came due: a Host fact shown as a notice, not a member message. */
    scheduledTask: z
      .object({ label: z.string(), extensionName: z.string().optional(), note: z.string().optional() })
      .strict()
      .optional(),
    /** The agent finished waiting for someone to finish speaking: a Host fact shown as a notice. */
    responseWait: z
      .object({
        displayName: z.string().optional(),
        cause: z.enum(['quiet', 'limit']),
        waitedSeconds: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
  })
  .strict()

export type HostSnapshotMessage = z.output<typeof HostSnapshotMessageSchema>

export const HostConnectionEventSchema = z
  .object({
    id: ConnectionEventIdSchema,
    connectionId: ConnectionIdSchema,
    activityKey: AdapterActivityKeySchema,
    summary: z.string(),
    actor: z.object({ identityId: PlatformIdentityIdSchema, displayName: z.string().optional() }).strict().optional(),
    subject: z.object({ identityId: PlatformIdentityIdSchema, displayName: z.string().optional() }).strict().optional(),
    occurredAt: z.number().int().safe().nonnegative(),
  })
  .strict()

export type HostConnectionEvent = z.output<typeof HostConnectionEventSchema>

const PlatformUserChannelPreviewSchema = z
  .object({
    id: ChannelIdSchema,
    displayName: z.string().trim().min(1).max(120).optional(),
    kind: z.enum(['internal', 'direct', 'group']),
  })
  .strict()

const PlatformUserFacetAdapterSchema = z
  .object({ key: NonEmptyStringSchema, displayName: NonEmptyStringSchema, userCount: z.number().int().nonnegative() })
  .strict()

const PlatformUserFacetConnectionSchema = z
  .object({
    id: ConnectionIdSchema,
    adapterKey: NonEmptyStringSchema,
    displayName: NonEmptyStringSchema,
    userCount: z.number().int().nonnegative(),
  })
  .strict()

export const PlatformUserListResponseSchema = z
  .object({
    total: z.number().int().nonnegative(),
    items: z.array(
      z
        .object({
          identityId: PlatformIdentityIdSchema,
          displayName: z.string().trim().min(1).max(120).optional(),
          adapter: z.object({ key: NonEmptyStringSchema, displayName: NonEmptyStringSchema }).strict(),
          connection: z.object({ id: ConnectionIdSchema, displayName: NonEmptyStringSchema }).strict(),
          activeChannelCount: z.number().int().nonnegative(),
          channelPreview: z.array(PlatformUserChannelPreviewSchema).max(3),
          historicalOnly: z.boolean(),
          /** Listed in Settings → Administrators. */
          administrator: z.boolean().default(false),
        })
        .strict(),
    ),
    facets: z
      .object({
        adapters: z.array(PlatformUserFacetAdapterSchema),
        connections: z.array(PlatformUserFacetConnectionSchema),
      })
      .strict(),
    nextCursor: PlatformIdentityIdSchema.optional(),
  })
  .strict()

export type PlatformUserListResponse = z.output<typeof PlatformUserListResponseSchema>

export const ChannelFactSseItemSchema = z
  .object({
    kind: z.enum(['inbound', 'outbound']),
    sourceId: z.union([ChannelEventIdSchema, OutboundIntentIdSchema]),
    message: HostSnapshotMessageSchema,
  })
  .strict()

export const ChannelFactSseDataSchema = z
  .object({
    channelId: ChannelIdSchema,
    revision: z.number().int().positive(),
    items: z.array(ChannelFactSseItemSchema).min(1),
  })
  .strict()

export const ChannelRuntimePhaseSchema = z.enum([
  'idle',
  'thinking',
  'using-tool',
  'compacting',
  'waiting-input',
  'unavailable',
])

export const ChannelRuntimeUsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative().optional(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    cacheWriteTokens: z.number().int().nonnegative().optional(),
    reasoningTokens: z.number().int().nonnegative().optional(),
  })
  .strict()

/** The latest progress a running extension tool reported. */
export const ChannelRuntimeToolProgressSchema = z
  .object({ text: z.string().min(1).max(200), fraction: z.number().min(0).max(1).optional() })
  .strict()
export type ChannelRuntimeToolProgress = z.output<typeof ChannelRuntimeToolProgressSchema>

const channelRuntimeToolFields = {
  callId: NonEmptyStringSchema,
  name: NonEmptyStringSchema,
  displayName: NonEmptyStringSchema,
  state: z.enum(['running', 'succeeded', 'failed']),
  inputPreview: z.string().optional(),
  resultPreview: z.string().optional(),
  wroteToChannel: z.boolean().optional(),
  /** `cancelled`: an extension stopped the message before it was sent. */
  deliveryState: z.enum(['sent', 'partially-sent', 'failed', 'unknown', 'cancelled']).optional(),
  durationMs: z.number().int().nonnegative().optional(),
  /** Set while the tool runs and has reported progress. */
  progress: ChannelRuntimeToolProgressSchema.optional(),
}

export const ChannelRuntimeToolSchema = z
  .object({
    ...channelRuntimeToolFields,
    /** Source of a `run_code` program. */
    code: z.string().optional(),
    /** Tools a `run_code` program called, in the order they started. */
    children: z.array(z.object(channelRuntimeToolFields).strict()).optional(),
  })
  .strict()

export const ChannelRuntimeStepSchema = z
  .object({
    step: z.number().int().nonnegative(),
    tools: z.array(ChannelRuntimeToolSchema),
    internalOutput: z
      .object({
        kind: z.literal('internal-output'),
        text: z.string().optional(),
        reasoning: z.string().optional(),
      })
      .strict()
      .optional(),
    durationMs: z.number().int().nonnegative().optional(),
    firstTokenMs: z.number().int().nonnegative().optional(),
    /** Part of `firstTokenMs` spent before the request left NekroNXT: image preparation and upload. */
    beforeRequestMs: z.number().int().nonnegative().optional(),
    /** Images uploaded again although the previous request already carried them. */
    reuploadedImages: z.number().int().positive().optional(),
    usage: ChannelRuntimeUsageSchema.optional(),
  })
  .strict()

/** One message that entered the model's input during a turn: channel admissions and host or DSH injections. */
export const ChannelRuntimeInputSchema = z
  .object({
    messageId: z.string().min(1),
    /** DSH `user/message` source kind, e.g. `nekro-nxt-channel` or `nekro-nxt-handoff`. */
    source: z.string().min(1),
    /** Channel Events carried by a channel admission. */
    eventCount: z.number().int().positive().optional(),
    preview: z.string().optional(),
    at: z.number().int().safe().nonnegative().optional(),
  })
  .strict()

export const ChannelRuntimeTurnSchema = z
  .object({
    turn: z.number().int().nonnegative(),
    state: z.enum(['in-progress', 'completed', 'unreplied', 'aborted', 'error', 'max-tokens', 'interrupted']),
    producedReply: z.boolean(),
    responseState: z.enum(['not-required', 'pending', 'sent', 'finished', 'protocol-failed', 'interrupted']),
    error: z.object({ code: NonEmptyStringSchema, message: z.string() }).strict().optional(),
    steps: z.array(ChannelRuntimeStepSchema),
    durationMs: z.number().int().nonnegative().optional(),
    /** Session log time the turn opened. */
    startedAt: z.number().int().safe().nonnegative().optional(),
    /** Session log time the turn closed; absent while it is still running. */
    endedAt: z.number().int().safe().nonnegative().optional(),
    /** Newest Channel Event of the admission that opened this turn; absent for non-channel turns. */
    triggerEventId: ChannelEventIdSchema.optional(),
    /** Messages that entered the model's input during the turn, in log order; absent when there were none. */
    inputs: z.array(ChannelRuntimeInputSchema).optional(),
  })
  .strict()

export const ChannelRuntimeOccupancySchema = z
  .object({
    projectedTokens: z.number().int().nonnegative(),
    contextWindow: z.number().int().positive(),
    breakdown: z
      .object({
        systemTokens: z.number().int().nonnegative(),
        toolsTokens: z.number().int().nonnegative(),
        messageTokens: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    /** Pictures in the conversation; their tokens are not in the breakdown, so they make up most of the rest. */
    imageCount: z.number().int().nonnegative().optional(),
  })
  .strict()

export const ChannelRuntimeCacheSampleSchema = z
  .object({
    turn: z.number().int().nonnegative(),
    step: z.number().int().nonnegative(),
    at: z.number().nonnegative().optional(),
    uncachedInputTokens: z.number().int().nonnegative(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    cacheWriteTokens: z.number().int().nonnegative().optional(),
  })
  .strict()

export const ChannelRuntimeCacheSchema = z
  .object({
    scope: z.literal('episode'),
    aggregate: z
      .object({
        usageRequestCount: z.number().int().nonnegative(),
        observedRequestCount: z.number().int().nonnegative(),
        shareRequestCount: z.number().int().nonnegative(),
        hitRequestCount: z.number().int().nonnegative(),
        uncachedInputTokens: z.number().int().nonnegative(),
        cacheReadTokens: z.number().int().nonnegative(),
        cacheWriteTokens: z.number().int().nonnegative(),
        averageRequestReadShare: z.number().min(0).max(1).optional(),
      })
      .strict(),
    recent: z
      .object({
        windowSize: z.number().int().positive(),
        samples: z.array(ChannelRuntimeCacheSampleSchema),
      })
      .strict(),
  })
  .strict()

export const ChannelRuntimePerformanceSampleSchema = z
  .object({
    turn: z.number().int().nonnegative(),
    step: z.number().int().nonnegative(),
    at: z.number().nonnegative().optional(),
    firstTokenMs: z.number().int().nonnegative().optional(),
    decodeMs: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
  })
  .strict()

export const ChannelRuntimePerformanceSchema = z
  .object({
    scope: z.literal('episode'),
    aggregate: z
      .object({
        steps: z.number().int().nonnegative(),
        llmMs: z.number().nonnegative(),
        toolMs: z.number().nonnegative(),
        ttftMs: z.number().nonnegative(),
        ttftSteps: z.number().int().nonnegative(),
        decodeMs: z.number().nonnegative(),
        decodeTokens: z.number().int().nonnegative(),
        decodeSteps: z.number().int().nonnegative(),
        retryCount: z.number().int().nonnegative(),
        retryDelayMs: z.number().nonnegative(),
      })
      .strict(),
    recent: z
      .object({
        windowSize: z.number().int().positive(),
        samples: z.array(ChannelRuntimePerformanceSampleSchema),
      })
      .strict(),
  })
  .strict()

/** What the agent remembered or looked up, newest first; the admin sees it, the model does not. */
export const ChannelMemoryActivitySchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('backlog-folded'),
      at: z.number().nonnegative().optional(),
      foldedCount: z.number().int().nonnegative(),
      shownCount: z.number().int().nonnegative(),
      foldedImageCount: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('history-search'),
      at: z.number().nonnegative().optional(),
      query: z.string(),
      hits: z.number().int().nonnegative(),
      sender: z.string().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('notes-updated'),
      at: z.number().nonnegative().optional(),
      revision: z.number().int().nonnegative(),
      chars: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('member-notes-updated'),
      at: z.number().nonnegative().optional(),
      memberId: z.string(),
      name: z.string().optional(),
      chars: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('idle-review'),
      at: z.number().nonnegative().optional(),
      quietMinutes: z.number().int().nonnegative(),
    })
    .strict(),
])

export type ChannelMemoryActivity = z.output<typeof ChannelMemoryActivitySchema>

export const ChannelRuntimeProjectionSchema = z
  .object({
    channelId: ChannelIdSchema,
    agentId: AgentIdSchema.optional(),
    episodeId: EpisodeIdSchema.optional(),
    phase: ChannelRuntimePhaseSchema,
    summary: z.string(),
    recovery: z.object({ failedAt: z.number().int().nonnegative(), canClear: z.boolean() }).strict().optional(),
    /** A compaction under way: inside the current session, or before a new session opens. */
    compaction: z
      .object({
        kind: z.enum(['in-session', 'new-session']),
        startedAt: z.number().int().nonnegative(),
        wait: z.object({ id: z.uuid(), model: NonEmptyStringSchema, deadline: z.number().int() }).strict().optional(),
      })
      .strict()
      .optional(),
    /** The last compaction started by hand that failed, until another one starts. */
    compactionFailure: z.object({ message: z.string(), at: z.number().int().nonnegative() }).strict().optional(),
    /** The conversation runs on a fallback model; it tries the main model again at a new message after `retryMainAt`. */
    modelFallback: z
      .object({
        model: AgentModelSchema,
        reason: ModelFallbackReasonSchema,
        since: z.number().int().nonnegative(),
        retryMainAt: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    pendingInjectCount: z.number().int().nonnegative(),
    occupancy: ChannelRuntimeOccupancySchema.optional(),
    cache: ChannelRuntimeCacheSchema.optional(),
    performance: ChannelRuntimePerformanceSchema.optional(),
    memory: z.array(ChannelMemoryActivitySchema).optional(),
    turns: z.array(ChannelRuntimeTurnSchema),
  })
  .strict()

export const ChannelRuntimeSseDataSchema = ChannelRuntimeProjectionSchema.extend({
  revision: z.number().int().positive(),
  truncated: z.boolean().optional(),
}).strict()

export const ChannelRuntimeContextSchema = z
  .object({
    available: z.boolean(),
    route: z
      .object({
        provider: z.string(),
        model: z.string(),
        contextWindow: z.number().int().positive().optional(),
        reasoningEffort: z.string().optional(),
        temperature: z.number().optional(),
        maxTokens: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    instructions: z.array(
      z.object({ role: z.enum(['system', 'developer']), text: z.string(), truncated: z.boolean() }).strict(),
    ),
    tools: z.array(
      z.object({ name: z.string(), description: z.string().optional(), parameters: z.string().optional() }).strict(),
    ),
    changes: z.array(
      z
        .object({
          at: z.number().nonnegative().optional(),
          reason: z.enum(['initial', 'resume', 'change', 'series']),
          toolCount: z.number().int().nonnegative(),
        })
        .strict(),
    ),
    /** The latest system prompt by part, in prompt order; tokens are a characters-per-token estimate. */
    promptSections: z
      .array(
        z
          .object({ label: z.string(), chars: z.number().int().nonnegative(), tokens: z.number().int().nonnegative() })
          .strict(),
      )
      .optional(),
    /** Capability packs the conversation can load and has loaded; absent when it keeps every tool resident. */
    capabilityPacks: z
      .object({ available: z.array(z.string()), loaded: z.array(z.string()) })
      .strict()
      .optional(),
  })
  .strict()

const ChannelPromptPartSchema = z
  .object({
    document: PromptDocumentV1Schema,
    /** Notes only: the agent may not rewrite them. */
    locked: z.boolean(),
    /** 0 before the first save; send it back as `expectedRevision`. */
    revision: z.number().int().nonnegative(),
    maxChars: z.number().int().positive(),
    updatedBy: z.enum(['admin', 'agent']).optional(),
    updatedAt: z.number().int().nonnegative().optional(),
    revisions: z.array(
      z
        .object({
          revision: z.number().int().positive(),
          document: PromptDocumentV1Schema,
          updatedBy: z.enum(['admin', 'agent']),
          updatedAt: z.number().int().nonnegative(),
        })
        .strict(),
    ),
  })
  .strict()

/**
 * What the agent answering a channel reads about it, each part with recent earlier versions to restore: the admin's
 * instructions (system prompt) and the agent's own notes (runtime context).
 */
export const ChannelPromptViewSchema = z
  .object({ instructions: ChannelPromptPartSchema, notes: ChannelPromptPartSchema })
  .strict()

/**
 * How much of a channel's unread backlog reaches the agent at once, and when it looks back on its own. Uncertain
 * trade-offs stay per channel: a busy meme group and a long tabletop session want different budgets.
 */
export const ChannelContextPolicySchema = z
  .object({
    /** Text characters of a backlog read message by message; older messages collapse into one line. 0: no limit. */
    backlogTextChars: z.number().int().nonnegative().max(1_000_000),
    /** Backlog images shown as pictures, newest first; the rest stay references the agent can open. */
    backlogImages: z.number().int().nonnegative().max(20),
    /** Quiet minutes after which the agent reviews the conversation and updates its notes. 0: off. */
    idleReviewMinutes: z
      .number()
      .int()
      .nonnegative()
      .max(24 * 60),
  })
  .strict()

export type ChannelContextPolicy = z.output<typeof ChannelContextPolicySchema>

export const DEFAULT_CHANNEL_CONTEXT_POLICY: ChannelContextPolicy = Object.freeze({
  backlogTextChars: 40_000,
  backlogImages: 6,
  idleReviewMinutes: 45,
})

export const ChannelContextPolicyViewSchema = z
  .object({
    policy: ChannelContextPolicySchema,
    defaults: ChannelContextPolicySchema,
    /** False while the channel follows the defaults. */
    custom: z.boolean(),
  })
  .strict()

export type ChannelContextPolicyView = z.output<typeof ChannelContextPolicyViewSchema>

/** One desktop installer of a release; `urls` lists the sources to try in order. */
export const ProductDownloadSchema = z
  .object({
    platform: z.enum(['mac', 'win', 'linux']),
    arch: z.enum(['arm64', 'x64']),
    name: z.string().min(1),
    size: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    urls: z.array(z.string().url()).min(1),
  })
  .strict()

export type ProductDownload = z.output<typeof ProductDownloadSchema>

/** Whether a newer release exists on the build's own channel; development builds are never compared. */
export const ProductUpdateStatusSchema = z
  .object({
    channel: z.enum(['stable', 'preview', 'development']),
    currentVersion: z.string(),
    /** Short commit of a release build. */
    currentCommit: z.string().optional(),
    state: z.enum(['unknown', 'up-to-date', 'available', 'failed', 'unsupported']),
    latest: z
      .object({
        version: z.string(),
        commit: z.string().optional(),
        url: z.string().url(),
        publishedAt: z.number().int().nonnegative().optional(),
        /** Desktop installers of this release; the desktop app downloads its own and checks size and digest. */
        downloads: z.array(ProductDownloadSchema).optional(),
      })
      .strict()
      .optional(),
    checkedAt: z.number().int().nonnegative().optional(),
    error: z.string().optional(),
    autoCheck: z.boolean(),
  })
  .strict()

export type ProductUpdateStatus = z.output<typeof ProductUpdateStatusSchema>

/**
 * The exit code of a requested restart (#123). Desktop starts the service again when its process ends with it; a
 * container comes back through its restart policy, which treats any non-zero code as a reason to restart.
 */
export const HOST_RESTART_EXIT_CODE = 75

/** Whether this service can restart itself, what brings it back, and roughly how long that takes. */
export const HostRestartStatusSchema = z
  .object({
    /** False where nothing would start the process again, e.g. an embedded or test host. */
    supported: z.boolean(),
    /** `desktop`: the desktop app starts it again; `server`: the container restart policy does. */
    hostKind: z.enum(['desktop', 'server']),
    estimatedSeconds: z.number().int().positive(),
  })
  .strict()

export type HostRestartStatus = z.output<typeof HostRestartStatusSchema>

/** Pause between consecutive messages an agent sends to one channel; longer messages wait a little longer. */
export const MessagePacingSchema = z.enum(['off', 'fast', 'normal', 'slow'])

export type MessagePacing = z.output<typeof MessagePacingSchema>

export const DEFAULT_MESSAGE_PACING: MessagePacing = 'normal'

export const MessagePacingSettingsSchema = z.object({ pacing: MessagePacingSchema }).strict()

/**
 * A conversation of its own under a channel's conversation (docs/NekroNxt界面交互模型.md §5.6): the agent opens one
 * for a separate piece of work, and the host opens scripted ones to check creation candidates. It has its own log
 * and context, and is shown under its channel.
 */
export const AntigravityChildActivitySchema = z
  .object({
    task: z.string().max(4000),
    model: z.string().max(160).optional(),
    events: z
      .array(
        z
          .object({
            at: z.number().int().nonnegative(),
            kind: z.enum(['report', 'instruction', 'tool', 'failed']),
            text: z.string().max(4000),
          })
          .strict(),
      )
      .max(40),
  })
  .strict()
export type AntigravityChildActivity = z.output<typeof AntigravityChildActivitySchema>

export const SubConversationSchema = z
  .object({
    id: SubConversationIdSchema,
    channelId: ChannelIdSchema,
    episodeId: EpisodeIdSchema,
    agentId: AgentIdSchema,
    title: z.string().min(1).max(200),
    /** `agent`: the agent opened it with a tool; `host`: NekroNXT opened it, such as to check a candidate. */
    openedBy: z.enum(['agent', 'host']),
    /** `model`: the agent's model talks in it; `script`: the host plays fixed tool calls. */
    driver: z.enum(['model', 'script']),
    engine: z.literal('antigravity').optional(),
    status: z.enum(['open', 'closed']),
    closeReason: z.enum(['completed', 'closed-by-agent', 'closed-by-admin', 'failed', 'conversation-ended']).optional(),
    /** What it handed back to the channel's conversation when it ended. */
    summary: z.string().max(4000).optional(),
    authoringTaskId: AuthoringTaskIdSchema.optional(),
    /** The model a model-driven sub-conversation talks in; absent for scripts and ones opened before it was kept. */
    model: AgentModelSchema.optional(),
    createdAt: z.number().int().nonnegative(),
    /** When its log last changed while open; absent until then. */
    lastActivityAt: z.number().int().nonnegative().optional(),
    closedAt: z.number().int().nonnegative().optional(),
  })
  .strict()

export type SubConversation = z.output<typeof SubConversationSchema>

/** How long ended sub-conversations are kept before they are cleaned up. */
export const SubConversationRetentionSchema = z.enum(['1d', '3d', '7d', '30d', 'never'])
export type SubConversationRetention = z.output<typeof SubConversationRetentionSchema>
export const DEFAULT_SUB_CONVERSATION_RETENTION: SubConversationRetention = '7d'
export const SubConversationSettingsSchema = z.object({ retention: SubConversationRetentionSchema }).strict()

/** `keyword`: SQLite keyword search only; `builtin`: keywords fused with the built-in semantic model. */
export const RetrievalModeSchema = z.enum(['keyword', 'builtin'])
export type RetrievalMode = z.output<typeof RetrievalModeSchema>

/** Search used by extension indexes (表情包与扩展素材能力 §6.4); the model itself is the `retrieval` add-on. */
export const RetrievalStatusSchema = z
  .object({
    mode: RetrievalModeSchema,
    vectors: z
      .object({
        documents: z.number().int().nonnegative(),
        embedded: z.number().int().nonnegative(),
        state: z.enum(['idle', 'running', 'ready']),
        error: z.string().optional(),
      })
      .strict(),
  })
  .strict()
export type RetrievalStatus = z.output<typeof RetrievalStatusSchema>

/** Where the Host keeps restore points it takes before an upgrade, or none. */
export const UpgradeBackupModeSchema = z.enum(['data', 'directory', 'off'])
export const UpgradeBackupSettingsSchema = z
  .object({
    mode: UpgradeBackupModeSchema,
    /** The chosen directory when `mode` is `directory`. */
    directory: z.string().nullable(),
    /** Set through the server's environment; the settings page cannot change it. */
    locked: z.boolean(),
    /** Restore points kept; older ones are removed after an upgrade succeeds. */
    keep: z.number().int().positive(),
    /** Restore points currently in the chosen place. */
    usage: z.object({ count: z.number().int().nonnegative(), bytes: z.number().int().nonnegative() }).strict(),
  })
  .strict()
export type UpgradeBackupSettings = z.output<typeof UpgradeBackupSettingsSchema>

/** What the agent keeps about individual members of one channel; each note comes with that member's messages. */
export const ChannelMemberNotesViewSchema = z
  .object({
    notes: z.array(
      z
        .object({
          memberId: ChannelMemberIdSchema,
          displayName: z.string().optional(),
          text: z.string(),
          updatedBy: z.enum(['admin', 'agent']),
          updatedAt: z.number().int().nonnegative(),
        })
        .strict(),
    ),
    maxChars: z.number().int().positive(),
  })
  .strict()

export type ChannelMemberNotesView = z.output<typeof ChannelMemberNotesViewSchema>

export type ChannelRuntimePhase = z.output<typeof ChannelRuntimePhaseSchema>
export type ChannelRuntimeUsage = z.output<typeof ChannelRuntimeUsageSchema>
export type ChannelRuntimeOccupancy = z.output<typeof ChannelRuntimeOccupancySchema>
export type ChannelRuntimeCacheSample = z.output<typeof ChannelRuntimeCacheSampleSchema>
export type ChannelRuntimeCache = z.output<typeof ChannelRuntimeCacheSchema>
export type ChannelRuntimePerformanceSample = z.output<typeof ChannelRuntimePerformanceSampleSchema>
export type ChannelRuntimePerformance = z.output<typeof ChannelRuntimePerformanceSchema>
export type ChannelRuntimeProjection = z.output<typeof ChannelRuntimeProjectionSchema>
export type ChannelRuntimeContext = z.output<typeof ChannelRuntimeContextSchema>
export type ChannelRuntimeInput = z.output<typeof ChannelRuntimeInputSchema>
export type ChannelPromptView = z.output<typeof ChannelPromptViewSchema>
export type ChannelRuntimeSseData = z.output<typeof ChannelRuntimeSseDataSchema>
export type ChannelFactSseData = z.output<typeof ChannelFactSseDataSchema>

const AdapterConnectionCreationSchema = z
  .object({
    mode: z.enum(['schema-form', 'qr-login']),
    actionLabel: z.string().trim().min(1).optional(),
    pendingLabel: z.string().trim().min(1).optional(),
  })
  .strict()

const AdapterConnectionDescriptorSchema = z
  .object({
    key: NonEmptyStringSchema,
    displayName: z.string(),
    description: z.string(),
    provisioning: z.enum(['user-created', 'system-singleton']),
    aliasEditable: z.boolean(),
    channelDiscovery: z.enum(['host-created', 'adapter-observed']),
    channelKinds: z.array(z.enum(['internal', 'direct', 'group'])).min(1),
    activities: z.array(
      z
        .object({
          key: AdapterActivityKeySchema,
          scope: z.enum(['channel', 'connection']),
          displayName: z.string().trim().min(1),
          description: z.string().trim().min(1),
          icon: HostIconNameSchema.optional(),
          triggerable: z.boolean(),
          channelKinds: z.array(z.enum(['internal', 'direct', 'group'])).optional(),
          directedAt: z.enum(['member', 'message']).optional(),
        })
        .strict(),
    ),
    features: z
      .object({
        processingFeedback: z
          .object({ channelKinds: z.array(z.enum(['direct', 'group'])).min(1) })
          .strict()
          .optional(),
      })
      .strict(),
    diagnostics: z.object({ receive: z.boolean(), send: z.boolean() }).strict(),
    creation: AdapterConnectionCreationSchema.optional(),
    /** Typed platform actions the Adapter offers to agent extensions (`ctx.nxt.platform`). */
    platformActions: z
      .array(
        z
          .object({
            name: z.string().regex(/^[a-z0-9_]{1,64}$/u),
            title: z.string(),
            description: z.string(),
            risk: z.enum(['low', 'admin']),
            channelKinds: z.array(z.enum(['direct', 'group'])).min(1),
            parameters: z
              .object({
                type: z.literal('object'),
                properties: z.record(z.string(), JsonValueSchema),
                required: z.array(z.string()).optional(),
              })
              .strict(),
          })
          .strict(),
      )
      .optional(),
    rawApi: z.object({ description: z.string() }).strict().optional(),
    configSchema: ConfigSchemaDocumentSchema,
  })
  .strict()

const AdapterCapabilityStateSchema = z
  .object({
    state: z.enum(['available', 'disabled', 'unsupported', 'degraded', 'unknown']),
    reason: z.string().optional(),
  })
  .strict()

const ActivityTriggerOverridesSchema = z.record(AdapterActivityKeySchema, z.boolean())

export const HostSyncCursorSchema = z
  .object({
    epoch: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/u),
    sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()

export const AgentAppearanceSchema = z
  .object({
    hue: z.number().int().min(0).max(359).optional(),
    avatarAssetId: AssetIdSchema.optional(),
  })
  .strict()

export type AgentAppearance = z.output<typeof AgentAppearanceSchema>

/** Upper bound of a reported unread count; `unreadCapped` marks that more exist. */
export const CHANNEL_UNREAD_COUNT_CAP = 99

export const ChannelActivitySummarySchema = z
  .object({
    lastActivityAt: z.number().int().safe().nonnegative().optional(),
    lastMessage: z
      .object({
        role: z.enum(['member', 'agent', 'admin', 'system']),
        author: z.string().max(120),
        preview: z.string().max(160),
        occurredAt: z.number().int().safe().nonnegative(),
      })
      .strict()
      .optional(),
    unreadCount: z.number().int().nonnegative().max(CHANNEL_UNREAD_COUNT_CAP),
    unreadCapped: z.boolean(),
  })
  .strict()

export type ChannelActivitySummary = z.output<typeof ChannelActivitySummarySchema>

export const AttentionItemSchema = z
  .object({
    /** Stable fingerprint; a recurrence of the same condition gets a new fingerprint. */
    id: z.string().min(1).max(200),
    kind: z.enum([
      'delivery-unconfirmed',
      'delivery-failed',
      'turn-failed',
      'authoring-approval',
      'connection-unhealthy',
      'antigravity-account',
      'agent-model-unavailable',
      'agent-vision-unavailable',
      'logs-unavailable',
      'community-feedback',
      'extension-update',
    ]),
    severity: z.enum(['critical', 'warning', 'info']),
    subject: z
      .object({
        kind: z.enum([
          'outbound',
          'channel',
          'authoring-task',
          'connection',
          'agent',
          'engine',
          'logs',
          'community-feedback',
          'extension-update',
        ]),
        id: NonEmptyStringSchema,
      })
      .strict(),
    related: z
      .object({
        channelId: ChannelIdSchema.optional(),
        agentId: AgentIdSchema.optional(),
        connectionId: ConnectionIdSchema.optional(),
        taskId: AuthoringTaskIdSchema.optional(),
        outboundId: OutboundIntentIdSchema.optional(),
      })
      .strict(),
    title: z.string().min(1).max(120),
    detail: z.string().max(400),
    action: z
      .object({
        kind: z.enum([
          'open-channel',
          'resolve-delivery',
          'open-authoring-task',
          'open-connection',
          'open-antigravity',
          'open-agent',
          'open-logs',
          'open-community-feedback',
          'open-extension-updates',
        ]),
        label: z.string().min(1).max(40),
      })
      .strict(),
    /**
     * The shared cause several items come from: a connection (its outage and the deliveries it failed) or an agent
     * (its failed turns and unusable models). Dismissing by cause keeps it quiet until the cause recovers.
     */
    cause: z
      .object({ key: z.string().min(1).max(200), label: z.string().min(1).max(120) })
      .strict()
      .optional(),
    /** The troubleshooting section for this kind of problem, a stable-channel address at nxt.nekro.ai/docs. */
    help: z.string().url().startsWith('https://nxt.nekro.ai/docs/').max(300).optional(),
    occurredAt: z.number().int().safe().nonnegative(),
  })
  .strict()

export type AttentionItem = z.output<typeof AttentionItemSchema>

export const AttentionListSchema = z
  .object({
    revision: z.string().min(1),
    items: z.array(AttentionItemSchema).max(200),
  })
  .strict()

export const ChannelPendingContextSchema = z
  .object({
    channelId: ChannelIdSchema,
    episodeId: EpisodeIdSchema.optional(),
    items: z.array(
      z
        .object({
          admissionId: NonEmptyStringSchema,
          /** `next-step`: injected at the next safe step boundary; `next-turn`: waits for a later turn. */
          target: z.enum(['next-step', 'next-turn']),
          events: z.array(
            z
              .object({
                eventId: ChannelEventIdSchema,
                author: z.string().max(120),
                preview: z.string().max(160),
                receivedAt: z.number().int().safe().nonnegative(),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
  })
  .strict()

export type ChannelPendingContext = z.output<typeof ChannelPendingContextSchema>

export const ACTIVITY_MAX_WINDOW_MS = 24 * 60 * 60 * 1000
export const ACTIVITY_MIN_BUCKET_MS = 60 * 1000
export const ACTIVITY_MAX_BUCKETS = 288

const ActivityDurationSchema = z.string().regex(/^[1-9][0-9]{0,4}[mh]$/u)

export const activityDurationMs = (value: string): number => {
  const amount = Number(value.slice(0, -1))
  return value.endsWith('h') ? amount * 60 * 60 * 1000 : amount * 60 * 1000
}

export const ActivityQuerySchema = z
  .object({
    window: ActivityDurationSchema.default('2h'),
    bucket: ActivityDurationSchema.default('5m'),
  })
  .strict()
  .superRefine((value, context) => {
    const window = activityDurationMs(value.window)
    const bucket = activityDurationMs(value.bucket)
    if (window > ACTIVITY_MAX_WINDOW_MS)
      context.addIssue({ code: 'custom', path: ['window'], message: '统计窗口不能超过 24 小时。' })
    if (bucket < ACTIVITY_MIN_BUCKET_MS)
      context.addIssue({ code: 'custom', path: ['bucket'], message: '统计间隔不能小于 1 分钟。' })
    if (bucket > window) context.addIssue({ code: 'custom', path: ['bucket'], message: '统计间隔不能大于统计窗口。' })
    if (window / bucket > ACTIVITY_MAX_BUCKETS) {
      context.addIssue({ code: 'custom', path: ['bucket'], message: `统计桶不能超过 ${ACTIVITY_MAX_BUCKETS} 个。` })
    }
  })

export const ChannelActivitySeriesSchema = z
  .object({
    from: z.number().int().safe().nonnegative(),
    to: z.number().int().safe().nonnegative(),
    bucketMs: z.number().int().positive(),
    channels: z.array(
      z
        .object({
          channelId: ChannelIdSchema,
          counts: z.array(z.number().int().nonnegative()).max(ACTIVITY_MAX_BUCKETS),
          total: z.number().int().nonnegative(),
        })
        .strict(),
    ),
  })
  .strict()

export type ChannelActivitySeries = z.output<typeof ChannelActivitySeriesSchema>

export const ScheduledTaskIdSchema = z.string().regex(/^job_[0-9A-Za-z]+$/u)

/**
 * One scheduled task of an agent in one channel. `chat` tasks come from the agent's scheduling tools; `declared` and
 * `runtime` tasks belong to an extension (Manifest plan or `ctx.nxt.jobs`).
 */
export const ScheduledTaskSchema = z
  .object({
    id: ScheduledTaskIdSchema,
    agentId: AgentIdSchema,
    channelId: ChannelIdSchema,
    source: z.enum(['chat', 'declared', 'runtime']),
    extensionId: ExtensionIdSchema.optional(),
    extensionName: z.string().optional(),
    label: z.string(),
    note: z.string().optional(),
    schedule: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('once'), at: z.number().int().safe() }).strict(),
      z.object({ kind: z.literal('cron'), cron: z.string(), timezone: z.string() }).strict(),
    ]),
    /** `inactive`: the owning extension is disabled for this agent, so the task stays silent. */
    state: z.enum(['scheduled', 'paused', 'finished', 'inactive']),
    nextRunAt: z.number().int().safe().optional(),
    lastFiredAt: z.number().int().safe().optional(),
    createdAt: z.number().int().safe(),
  })
  .strict()

export type ScheduledTask = z.output<typeof ScheduledTaskSchema>

/** Programs and models NekroNXT installs on request (附加功能); `<data root>/runtimes`, left out of backups. */
export const AddonIdSchema = z.enum(['media', 'speech', 'retrieval', 'node', 'github-cli', 'git-bash', 'browser'])
export type AddonId = z.output<typeof AddonIdSchema>

/** `extension`: used by extensions; `agent`: used by agents' commands; `host`: used by NekroNXT itself. */
export const AddonGroupSchema = z.enum(['extension', 'agent', 'host'])
export type AddonGroup = z.output<typeof AddonGroupSchema>

/**
 * `installed`: downloaded and ready; `available`: usable without installing (bundled, found on this device, cloud);
 * `needs-config`: usable once configured (cloud).
 */
export const AddonStateSchema = z.enum([
  'not-installed',
  'installing',
  'installed',
  'failed',
  'unsupported',
  'available',
  'needs-config',
])
export type AddonState = z.output<typeof AddonStateSchema>

const AddonProgressSchema = z
  .object({
    receivedBytes: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative().optional(),
  })
  .strict()

/** One way an add-on can be provided, such as a program found on this device or one NekroNXT downloads. */
export const AddonProviderStatusSchema = z
  .object({
    id: NonEmptyStringSchema,
    title: NonEmptyStringSchema,
    summary: z.string(),
    state: AddonStateSchema,
    /** `bundled`: installed with NekroNXT; `system`: found on this device; `downloaded`: fetched by NekroNXT. */
    source: z.enum(['bundled', 'system', 'downloaded', 'cloud']).optional(),
    /** The installed version, or the one an install fetches. */
    version: z.string().optional(),
    resources: z
      .object({
        /** Approximate for this system and processor. */
        downloadBytes: z.number().int().nonnegative().optional(),
        /** Measured from its own folder after install. */
        installedBytes: z.number().int().nonnegative().optional(),
        memoryBytes: z.number().int().nonnegative().optional(),
        /** Short differences worth comparing, such as languages or speed. */
        notes: z.array(z.string()).default([]),
      })
      .strict(),
    /** One entry per component that carries its own license. */
    licenses: z
      .array(z.object({ component: z.string().optional(), name: NonEmptyStringSchema, url: z.url() }).strict())
      .default([]),
    /** Where downloads come from, for display. */
    sources: z.array(z.string()).default([]),
    progress: AddonProgressSchema.optional(),
    error: z.string().optional(),
    /** Other add-ons it needs to work. */
    dependsOn: z.array(AddonIdSchema).default([]),
    installable: z.boolean(),
    removable: z.boolean(),
  })
  .strict()
export type AddonProviderStatus = z.output<typeof AddonProviderStatusSchema>

/** One add-on (a capability) as 设置 → 附加功能 shows it; the registry on the server is its only source. */
export const AddonStatusSchema = z
  .object({
    id: AddonIdSchema,
    group: AddonGroupSchema,
    title: NonEmptyStringSchema,
    summary: z.string(),
    /** Who relies on it, as labels people recognise. */
    usedBy: z.array(z.string()),
    /** The selected provider's state, or, while none can be used, the one closest to usable. */
    state: AddonStateSchema,
    progress: AddonProgressSchema.optional(),
    /** The provider in use; absent while none can be used. */
    selected: NonEmptyStringSchema.optional(),
    /** In declared order; providers that do not exist on this device are left out. */
    providers: z.array(AddonProviderStatusSchema),
  })
  .strict()
export type AddonStatus = z.output<typeof AddonStatusSchema>

/** Languages speech recognition can be asked for; `auto` lets the provider tell. */
export const SpeechLanguageSchema = z.enum(['auto', 'zh', 'en', 'ja', 'ko', 'yue'])
export type SpeechLanguage = z.output<typeof SpeechLanguageSchema>

/** The cloud provider of the `speech` add-on: a provider from 设置 → 模型 and the transcription model it serves. */
export const SpeechCloudSettingsSchema = z
  .object({
    provider: NonEmptyStringSchema,
    model: z.string().trim().min(1).max(200),
    /** Used when a caller does not name a language. */
    language: SpeechLanguageSchema.optional(),
  })
  .strict()
export type SpeechCloudSettings = z.output<typeof SpeechCloudSettingsSchema>

export const SpeechSettingsSchema = z
  .object({
    cloud: SpeechCloudSettingsSchema.nullable(),
    /** Configured providers with an OpenAI-compatible address, the ones cloud transcription can use. */
    providers: z.array(z.object({ provider: NonEmptyStringSchema, displayName: z.string() }).strict()),
  })
  .strict()
export type SpeechSettings = z.output<typeof SpeechSettingsSchema>

/** Whether a capability that needs an add-on can run now; details live in `addons`. */
export const AddonAvailabilitySchema = z.object({ available: z.boolean() }).strict()
export type AddonAvailability = z.output<typeof AddonAvailabilitySchema>

/** A platform's own program that linked accounts work through, such as the GitHub CLI. */
export const LinkedAccountPlatformToolSchema = z
  .object({
    /** The add-on it is installed as (`AddonStatus.id`). */
    id: z.enum(['github-cli']),
    name: z.string(),
  })
  .strict()

/** 设置 → 关联账号: every platform the host supports, with its accounts and tools. */
export const LinkedAccountsViewSchema = z
  .object({
    platforms: z.array(
      z
        .object({
          id: LinkedAccountPlatformIdSchema,
          name: z.string(),
          addMethods: z.array(LinkedAccountMethodSchema),
          tool: LinkedAccountPlatformToolSchema.optional(),
          accounts: z.array(LinkedAccountViewSchema),
        })
        .strict(),
    ),
    /** Logins found in the local GitHub CLI; empty when it is missing or not logged in. */
    localGithubLogins: z.array(LocalGithubLoginSchema),
  })
  .strict()
export type LinkedAccountsView = z.output<typeof LinkedAccountsViewSchema>

export const RemoveLinkedAccountResultSchema = z.discriminatedUnion('removed', [
  z.object({ removed: z.literal(true), view: LinkedAccountsViewSchema }).strict(),
  z.object({ removed: z.literal(false), grantedAgentIds: z.array(AgentIdSchema) }).strict(),
])
export type RemoveLinkedAccountResult = z.output<typeof RemoveLinkedAccountResultSchema>

/** An extension action an agent asked an administrator to confirm, or one it took on its own. */
export const ExtensionRequestSchema = z
  .object({
    number: z.number().int().positive(),
    kind: z.string(),
    agentId: AgentIdSchema,
    channelId: ChannelIdSchema.nullable(),
    extensionId: ExtensionIdSchema.nullable(),
    summary: z.string(),
    status: z.enum(['pending', 'approved', 'rejected', 'expired', 'completed', 'failed', 'superseded', 'withdrawn']),
    autonomous: z.boolean(),
    resultMessage: z.string().nullable(),
    decidedBy: z.string().nullable(),
    createdAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative(),
    decidedAt: z.number().int().nonnegative().nullable(),
  })
  .strict()
export type ExtensionRequestView = z.output<typeof ExtensionRequestSchema>

export const HostSnapshotSchema = z
  .object({
    communityFeedback: CommunityFeedbackSnapshotSchema.optional(),
    upgrade: HostUpgradeSummarySchema.optional(),
    cursor: HostSyncCursorSchema,
    diagnosticsSampledAt: z.number().int().nonnegative(),
    productMetadata: z
      .object({
        displayName: NonEmptyStringSchema,
        organizationName: NonEmptyStringSchema,
        version: NonEmptyStringSchema,
        releaseId: NonEmptyStringSchema,
        repositoryUrl: z.url(),
        licenseSpdx: NonEmptyStringSchema.nullable(),
        dshVersion: NonEmptyStringSchema.optional(),
      })
      .strict()
      .optional(),
    models: z.array(
      z
        .object({
          provider: NonEmptyStringSchema,
          providerName: NonEmptyStringSchema,
          id: NonEmptyStringSchema,
          name: z.string(),
          description: z.string().optional(),
          inputModalities: z.array(z.string()).optional(),
          /** Tokens the model reads at most; absent when the adapter does not say. */
          contextWindow: z.number().int().positive().optional(),
          /** Selectable thinking levels, least to most; absent when the model offers no choice. */
          reasoning: z
            .object({
              efforts: z.array(z.object({ id: NonEmptyStringSchema, name: z.string() }).strict()).min(1),
              defaultEffort: NonEmptyStringSchema.optional(),
            })
            .strict()
            .optional(),
          /**
           * How this model's route sends the images already in a conversation, from its kind of route: `uploaded`
           * reuses uploaded files, `resent` sends every image again with each request, `unknown` when that cannot be
           * told in advance. Read-only; absent from older hosts.
           */
          requestImages: z.enum(['uploaded', 'resent', 'unknown']).optional(),
        })
        .strict(),
    ),
    capabilityAvailability: z
      .object({
        subagents: z.object({ available: z.boolean() }).strict(),
        /** The `node` add-on that `run_code` needs. */
        codeRun: AddonAvailabilitySchema.optional(),
        /** The `github-cli` add-on that commands use with a GitHub account. */
        githubCli: AddonAvailabilitySchema.optional(),
        /** The `browser` add-on that checks candidates when no page is open. */
        verificationBrowser: AddonAvailabilitySchema.optional(),
        /** The `speech` add-on that voice message transcription needs. */
        speechRecognition: AddonAvailabilitySchema.optional(),
        /**
         * What this host can confine for commands beyond file writes; optional in older hosts. `childOutput: false` means
         * confined commands cannot read the output of programs they start (Windows, #96); older hosts omit it.
         */
        commandConfinement: z
          .object({ childOutput: z.boolean().optional(), readScope: z.boolean(), networkControl: z.boolean() })
          .strict()
          .optional(),
        webSearch: z
          .object({
            unavailableReason: z.string().optional(),
            provider: z.literal('deepseek-official'),
            available: z.boolean(),
            credentialConfigured: z.boolean(),
            credentialReference: NonEmptyStringSchema,
            maxUsesPerCall: z.number().int().nonnegative(),
            maxResultsPerCall: z.number().int().nonnegative(),
            timeoutMs: z.number().int().nonnegative(),
          })
          .strict(),
      })
      .strict(),
    connectionAdapters: z.array(AdapterConnectionDescriptorSchema),
    notificationSettings: NotificationSettingsViewSchema,
    agents: z.array(
      z
        .object({
          id: AgentIdSchema,
          displayName: z.string(),
          persona: z.string(),
          personaDocument: PromptDocumentV1Schema,
          model: AgentModelSchema,
          capabilities: AgentCapabilitiesSchema,
          imagePolicy: ImageUnderstandingPolicyApiSchema,
          dynamicClientApprovalPolicy: DynamicClientApprovalPolicySchema,
          /** Optional for older hosts, whose agents always follow both defaults. */
          compaction: AgentCompactionPolicySchema.optional(),
          /** Optional for older hosts, whose agents offer no candidates. */
          subConversationModels: AgentSubConversationModelsSchema.optional(),
          /** Optional for older hosts, whose agents have no fallback models. */
          fallbackModels: AgentFallbackModelsSchema.optional(),
          /** Optional for older hosts, whose agents have no aliases. */
          aliases: AgentAliasesSchema.optional(),
          /**
           * Enabled extensions that process the agent's messages before they are sent, in the order they run. Absent
           * when none does.
           */
          outboundOrder: z.array(ExtensionIdSchema).optional(),
          imageDiagnostics: z
            .object({
              route: z
                .object({
                  mode: z.enum(['direct', 'delegated', 'unavailable']),
                  provider: z.string().optional(),
                  model: z.string().optional(),
                })
                .strict(),
              activeSessions: z.number().int().nonnegative(),
              residentImages: z.number().int().nonnegative(),
              duplicateImagesSkipped: z.number().int().nonnegative(),
              lastInspection: z
                .object({
                  mode: z.enum(['direct', 'delegated']),
                  imageCount: z.number().int().nonnegative(),
                  provider: z.string().optional(),
                  model: z.string().optional(),
                  cacheHit: z.boolean(),
                  usage: ChannelRuntimeUsageSchema.optional(),
                  errorCode: z.string().optional(),
                })
                .strict()
                .optional(),
              lastRestoration: z
                .object({
                  compactionId: z.string(),
                  candidateCount: z.number().int().nonnegative(),
                  restoredCount: z.number().int().nonnegative(),
                  skippedCount: z.number().int().nonnegative(),
                  error: z.string().optional(),
                })
                .strict()
                .optional(),
              blockers: z.array(z.string()),
              /**
               * How the main model's route sends images already in the conversation: `uploaded` reuses uploaded files,
               * `resent` sends every image in full with each request (also when a recent request fell back to that),
               * `unknown` when the route cannot be told in advance. Absent from older hosts.
               */
              requestImages: z.enum(['uploaded', 'resent', 'unknown']).optional(),
            })
            .strict(),
          currentRevisionId: AgentRevisionIdSchema,
          runtimeStatus: z.enum(['idle', 'running']),
          runtimePhase: ChannelRuntimePhaseSchema.default('idle'),
          createdAt: z.number().finite(),
          channels: z.array(ChannelIdSchema),
          appearance: AgentAppearanceSchema.default({}),
        })
        .strict(),
    ),
    channels: z.array(
      z
        .object({
          id: ChannelIdSchema,
          connectionId: ConnectionIdSchema,
          platformChannelId: NonEmptyStringSchema,
          kind: z.enum(['internal', 'group', 'direct']),
          displayName: z.string().optional(),
          localDisplayName: z.string().optional(),
          platformDisplayName: z.string().optional(),
          boundAgentId: AgentIdSchema.optional(),
          runtimePhase: ChannelRuntimePhaseSchema.default('idle'),
          activity: ChannelActivitySummarySchema.default({ unreadCount: 0, unreadCapped: false }),
          /** Other agents on this host that answer the same platform channel through another connection; absent when none. */
          localAgentIds: z.array(AgentIdSchema).min(1).optional(),
          bindings: z.array(
            z
              .object({
                channelId: ChannelIdSchema,
                agentId: AgentIdSchema,
                triggerPolicy: TriggerPolicySchema,
                /** Channel pause, independent of the response rule. */
                paused: z.boolean().default(false),
                processingFeedback: z.enum(['auto', 'off']).default('auto'),
                /** Absent means `observe`. */
                localAgentMessages: z.enum(['observe', 'trigger']).optional(),
                activityTriggerOverrides: ActivityTriggerOverridesSchema.default({}),
                /** Absent on older hosts; missing keys use the defaults. */
                responseTiming: ResponseTimingSettingsSchema.optional(),
                boundAt: z.number().int().safe().nonnegative(),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
    workTreeOrder: WorkTreeOrderSchema.default({
      agentIds: [],
      channelIdsByAgent: {},
      unboundChannelIds: [],
    }),
    channelListView: ChannelListViewSchema.default({ pinnedChannelIds: [], collapsedGroupIds: [] }),
    messages: z.array(HostSnapshotMessageSchema),
    connections: z.array(
      z
        .object({
          id: ConnectionIdSchema,
          adapterKey: NonEmptyStringSchema,
          alias: ConnectionAliasOutputSchema.optional(),
          activityTriggerDefaults: z.array(AdapterActivityKeySchema).default([]),
          configuredSecrets: z.array(z.string()).optional(),
          boundCredentials: BoundCredentialsSchema.optional(),
          status: z
            .object({
              state: z.enum(['stopped', 'connecting', 'connected', 'reconnecting', 'failed']),
              message: z.string().optional(),
              credentialConfigured: z.boolean(),
              proactiveSend: z.boolean(),
              accountReference: z.string().optional(),
              implementation: z
                .object({
                  name: z.string().optional(),
                  version: z.string().optional(),
                  protocolVersion: z.string().optional(),
                })
                .strict()
                .optional(),
              optionalCapabilities: z
                .record(z.string(), z.enum(['unknown', 'available', 'unsupported', 'degraded']))
                .optional(),
              activities: z.record(z.string(), AdapterCapabilityStateSchema).default({}),
              processingFeedback: AdapterCapabilityStateSchema.optional(),
            })
            .strict()
            .default({ state: 'stopped', credentialConfigured: false, proactiveSend: false, activities: {} }),
          channelCount: z.number().int().nonnegative(),
          knownChannels: z.array(
            z.object({ id: ChannelIdSchema, name: z.string(), kind: z.enum(['internal', 'group', 'direct']) }).strict(),
          ),
          lastInbound: z
            .object({
              channelId: ChannelIdSchema,
              platformMessageId: NonEmptyStringSchema,
              receivedAt: z.number().int().safe().nonnegative(),
            })
            .strict()
            .optional(),
          receiveTest: z.lazy(() => ConnectionTestResultSchema).optional(),
          sendTest: z.lazy(() => ConnectionTestResultSchema).optional(),
          configuration: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
        })
        .strict(),
    ),
    archivedConnections: z
      .array(
        z
          .object({
            id: ConnectionIdSchema,
            adapterKey: NonEmptyStringSchema,
            alias: ConnectionAliasOutputSchema.optional(),
            channelCount: z.number().int().nonnegative(),
            archivedAt: z.number().int().safe().nonnegative(),
          })
          .strict(),
      )
      .default([]),
    extensions: z.array(
      z
        .object({
          id: ExtensionIdSchema,
          /** What the latest Revision provides; listing and filtering only. */
          provides: z.array(ExtensionProvideSchema),
          slug: NonEmptyStringSchema,
          displayName: z.string(),
          description: z.string(),
          createdByAgentId: AgentIdSchema.optional(),
          /** The Revision of another extension this one was branched from. */
          branchOf: z
            .object({
              extensionId: ExtensionIdSchema,
              revisionId: ExtensionRevisionIdSchema,
              /** Present while the original is on this machine. */
              displayName: z.string().optional(),
            })
            .strict()
            .optional(),
          /** Shape version of the data stored on this machine. */
          dataVersion: z.number().int().positive().default(1),
          /** The unfinished revise task of this extension, if any. */
          openRevisionTaskId: AuthoringTaskIdSchema.optional(),
          /** Whether this machine publishes (`owner`) or follows the line on each community. */
          communityLinks: z
            .array(z.object({ communityUrl: z.string(), role: z.enum(['owner', 'subscriber']) }).strict())
            .default([]),
          revisions: z.array(
            z
              .object({
                id: ExtensionRevisionIdSchema,
                revisionNumber: z.number().int().positive(),
                /** Version number from the lineage, `v3` (or `v3·2` for a second Revision of the same generation). */
                versionLabel: z.string(),
                parentRevisionId: ExtensionRevisionIdSchema.optional(),
                origin: z.enum(['authored', 'file', 'community', 'branch']),
                authoringTaskId: AuthoringTaskIdSchema.optional(),
                dataVersion: z.number().int().positive(),
                /** Community releases this Revision is; installs and publishes from here both record one. */
                releases: z
                  .array(
                    z
                      .object({
                        communityUrl: z.string(),
                        releaseId: CommunityReleaseIdSchema,
                        number: z.number().int().positive().nullable(),
                        publisherHandle: z.string(),
                        via: z.enum(['install', 'publish']),
                        recordedAt: z.number().int().nonnegative(),
                      })
                      .strict(),
                  )
                  .default([]),
                format: z.enum(['current', 'unavailable']).optional(),
                ui: ExtensionUiContributionsSchema.default(EMPTY_EXTENSION_UI_CONTRIBUTIONS),
                /** The host instance's configuration form (`config.host`). */
                hostConfigSchema: ConfigSchemaDocumentSchema.optional(),
                /** Each enabled agent's configuration form (`config.agent`). */
                agentConfigSchema: ConfigSchemaDocumentSchema.optional(),
                /** 扩展包自带图标的读取路径（同源、按摘要寻址、可长期缓存）；没有图标时缺省。 */
                iconUrl: z
                  .string()
                  .regex(/^\/api\/extensions\/[^/]+\/revisions\/[^/]+\/icon\/[a-f0-9]{64}\.(?:svg|png|webp)$/u)
                  .optional(),
                createdAt: z.number().int().safe().nonnegative(),
                provides: z.array(ExtensionProvideSchema),
                /** Whether this Revision can be enabled for agents (agent-layer contributions or capabilities). */
                agentLayer: z.boolean(),
                contributions: z.array(z.string()),
                verification: z
                  .object({
                    verifiedAt: z.number().int().nonnegative(),
                    dshVersion: z.string(),
                    contractVersion: z.string(),
                    hostBuilt: z.boolean(),
                    clientBuilt: z.boolean(),
                    buildKey: z.string(),
                    toolInvocationCount: z.number().int().nonnegative(),
                    rpcMethods: z.array(z.string()),
                    renderedPanels: z.array(z.string()).default([]),
                    renderedToolViews: z.array(z.string()).default([]),
                    renderedMessageRenderers: z.array(z.string()).default([]),
                    renderedPages: z.array(HostPageContributionSchema).max(8).optional(),
                    usedUiComponents: z.array(HostUiKitComponentNameSchema).optional(),
                    pageGeometry: z.array(HostUiPageGeometryEvidenceSchema).max(8).optional(),
                    permissions: ExtensionPermissionsSchema.optional(),
                    /** Installing this Revision on the machine, against the current host grant. */
                    hostPermission: ExtensionPermissionRequirementSchema.optional(),
                    /** Enabling this Revision for an agent that has no grant yet. */
                    agentPermission: ExtensionPermissionRequirementSchema.optional(),
                    adapter: z
                      .object({
                        apiVersion: z.literal(2),
                        key: NonEmptyStringSchema,
                        descriptorDigest: z.string().regex(/^[a-f0-9]{64}$/u),
                        registered: z.boolean(),
                        started: z.boolean(),
                        stopped: z.boolean(),
                        inboundCommitted: z.boolean(),
                        outboundReceipt: z.enum(['sent', 'failed', 'unknown']),
                      })
                      .strict()
                      .optional(),
                  })
                  .strict()
                  .optional(),
              })
              .strict(),
          ),
          activations: z.array(
            z
              .object({
                agentId: AgentIdSchema,
                extensionRevisionId: ExtensionRevisionIdSchema,
                /** Secret fields are removed; `configuredSecrets` lists those the Host stores. */
                config: JsonValueSchema,
                configuredSecrets: z.array(z.string()).optional(),
                boundCredentials: BoundCredentialsSchema.optional(),
                activatedAt: z.number().int().safe().nonnegative(),
                runtime: z
                  .object({
                    status: z.enum(['active', 'restore-failed', 'dispose-failed']),
                    message: z.string().optional(),
                    observedAt: z.number().int().safe().nonnegative(),
                  })
                  .optional(),
                /** Latest connection attempt of each MCP server this Activation declares. */
                mcpServers: z
                  .array(
                    z
                      .object({
                        name: z.string(),
                        state: z.enum(['connecting', 'connected', 'unavailable', 'missing-credentials']),
                        toolCount: z.number().int().nonnegative().optional(),
                        missing: z.array(z.string()).optional(),
                        message: z.string().optional(),
                        observedAt: z.number().int().safe().nonnegative(),
                      })
                      .strict(),
                  )
                  .optional(),
              })
              .strict(),
          ),
          /** Present only while some agent's enable or disable request is waiting or has failed. */
          activationTransitions: z.array(ExtensionActivationTransitionSchema).optional(),
          /** Present only while an install or version switch is waiting or has failed. */
          installTransition: ExtensionInstallTransitionSchema.optional(),
          installation: z
            .object({
              extensionRevisionId: ExtensionRevisionIdSchema,
              installedAt: z.number().int().safe().nonnegative(),
              /** Secret fields are removed; `configuredSecrets` lists those the Host stores. */
              config: JsonValueSchema.default({}),
              configuredSecrets: z.array(z.string()).optional(),
              boundCredentials: BoundCredentialsSchema.optional(),
              runtime: z
                .object({
                  status: z.enum(['active', 'restore-failed', 'dispose-failed']),
                  message: z.string().optional(),
                  observedAt: z.number().int().safe().nonnegative(),
                })
                .optional(),
            })
            .strict()
            .optional(),
          /** Installing the latest Revision on this machine, against the current host grant. */
          hostPermission: ExtensionPermissionRequirementSchema.optional(),
          hostClientDiagnostic: z
            .object({
              revisionId: ExtensionRevisionIdSchema,
              status: z.enum(['loaded', 'failed']),
              message: z.string().optional(),
              observedAt: z.number().int().safe().nonnegative(),
            })
            .strict()
            .optional(),
          clientDiagnostics: z.array(
            z
              .object({
                agentId: AgentIdSchema,
                revisionId: ExtensionRevisionIdSchema,
                status: z.enum(['loaded', 'failed']),
                message: z.string().optional(),
                observedAt: z.number().int().nonnegative(),
              })
              .strict(),
          ),
        })
        .strict(),
    ),
    hostUi: z
      .object({
        preferencesRevision: z.number().int().nonnegative(),
        pages: z.array(HostUiPageEntrySchema),
      })
      .strict()
      .default({ preferencesRevision: 0, pages: [] }),
    dynamic: z.array(
      z
        .object({
          agentId: AgentIdSchema,
          episodeId: EpisodeIdSchema,
          pluginId: DynamicIdSchema,
          packageId: DynamicIdSchema.optional(),
          currentPackageId: DynamicIdSchema.optional(),
          nextPackageId: DynamicIdSchema.optional(),
          approvalRequestId: DynamicIdSchema.optional(),
          status: DynamicAttemptStatusSchema,
          activeRun: z.object({ pluginRunId: DynamicIdSchema, packageId: DynamicIdSchema }).strict().optional(),
          latestRun: DynamicLatestRunSchema.optional(),
          packages: z.array(
            z
              .object({
                packageId: DynamicIdSchema,
                name: z.string(),
                purpose: z.string(),
                hasHostHalf: z.boolean(),
                hasClientHalf: z.boolean(),
              })
              .strict(),
          ),
          policy: z
            .object({
              turn: z.number().int().nonnegative(),
              primaryPluginId: DynamicIdSchema.optional(),
              consecutiveFailures: z.number().int().nonnegative(),
              repeatedFingerprintCount: z.number().int().nonnegative(),
              lastErrorFingerprint: z.string().optional(),
              blockedReason: z.string().optional(),
            })
            .strict(),
        })
        .strict(),
    ),
    authoringTasks: z.array(AuthoringTaskSummarySchema).default([]),
    /** Open sub-conversations, and the most recently ended ones of each channel. */
    subConversations: z.array(SubConversationSchema).default([]),
    addons: z.array(AddonStatusSchema).default([]),
    scheduledTasks: z.array(ScheduledTaskSchema).default([]),
    /** Extension requests waiting for an administrator. */
    extensionRequests: z.array(ExtensionRequestSchema).default([]),
  })
  .strict()

export const CHANNEL_COMPOSER_MAX_ATTACHMENTS = 20
export const CHANNEL_COMPOSER_MAX_BYTES = 64 * 1024 * 1024

const MessageInputPartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().trim().min(1) }).strict(),
  z.object({ type: z.literal('mention'), memberId: ChannelMemberIdSchema }).strict(),
  z.object({ type: z.literal('image'), assetId: AssetIdSchema, alt: z.string().trim().max(500).optional() }).strict(),
  z.object({ type: z.literal('file'), assetId: AssetIdSchema, name: z.string().trim().max(255).optional() }).strict(),
])

const SendChannelMessageRequestSchema = z
  .object({
    parts: z
      .array(MessageInputPartSchema)
      .min(1)
      .max(256)
      .refine(
        (parts) =>
          parts.filter((part) => part.type === 'image' || part.type === 'file').length <=
          CHANNEL_COMPOSER_MAX_ATTACHMENTS,
        '每条消息最多添加 20 个附件。',
      ),
    clientEventId: NonEmptyStringSchema.optional(),
    senderMemberId: ChannelMemberIdSchema.optional(),
    audience: ConsoleAudienceSchema.optional(),
  })
  .strict()
  .refine(
    (body) => body.parts.every((part) => part.type !== 'text' || [...part.text].length <= 64 * 1024),
    'Message text must not exceed 64 KiB.',
  )

const DynamicErrorDetailsSchema = z.object({ message: z.string(), stack: z.string().optional() }).strict()
const DynamicRenderFailureSchema = z
  .object({
    slot: NonEmptyStringSchema,
    message: z.string(),
    stack: z.string().optional(),
    abdicated: z.boolean(),
  })
  .strict()
const DynamicRunResolutionSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), pluginRunId: DynamicIdSchema, waitingFor: z.array(z.string()).optional() }).strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum(['rejected', 'host-half-failed', 'client-half-failed']),
      pluginRunId: DynamicIdSchema.optional(),
      startedHere: z.boolean().optional(),
      message: z.string().optional(),
      stack: z.string().optional(),
    })
    .strict(),
])

const DynamicRunResponseSchema = z.discriminatedUnion('ok', [
  z
    .object({
      ok: z.literal(true),
      status: z.enum(['awaiting-approval', 'starting', 'running']),
      pluginId: DynamicIdSchema,
      packageId: DynamicIdSchema,
      pluginRunId: DynamicIdSchema,
      waitingFor: z.array(z.string()),
      clientWaitingFor: z.array(z.string()).optional(),
      currentPackageId: DynamicIdSchema.optional(),
      nextPackageId: DynamicIdSchema.optional(),
      mode: z.enum(['run', 'update']),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      reason: z.enum([
        'plugin-missing',
        'package-missing',
        'invalid-mode',
        'transition-in-flight',
        'host-half-failed',
        'client-half-failed',
        'rejected',
        'cancelled',
        'not-running',
      ]),
      message: z.string(),
      stack: z.string().optional(),
    })
    .strict(),
])

const DynamicInventoryRowSchema = z
  .object({
    pluginId: DynamicIdSchema,
    agentId: NonEmptyStringSchema,
    packages: z.array(
      z
        .object({
          packageId: DynamicIdSchema,
          name: z.string(),
          purpose: z.string(),
          hasHostHalf: z.boolean(),
          hasClientHalf: z.boolean(),
        })
        .strict(),
    ),
    currentPackageId: DynamicIdSchema.optional(),
    nextPackageId: DynamicIdSchema.optional(),
    activeRun: z.object({ pluginRunId: DynamicIdSchema, packageId: DynamicIdSchema }).strict().optional(),
    latestRun: DynamicLatestRunSchema.optional(),
  })
  .strict()

export const DshPluginCatalogEntrySchema = z
  .object({
    packageName: NonEmptyStringSchema,
    packageVersion: NonEmptyStringSchema,
    origin: z.enum(['builtin', 'profile', 'dynamic', 'installed']),
    settingsNamespaces: z.array(NonEmptyStringSchema),
    loadError: z.object({ code: NonEmptyStringSchema, message: NonEmptyStringSchema }).strict().optional(),
    packageId: DshPluginPackageIdSchema.optional(),
    installSource: z.enum(['registry', 'tarball', 'imported']).optional(),
    /** Published by the DSH maintainers on npm for the DSH release this build runs. */
    official: z.boolean().optional(),
    /** Third-party installed plugins: whether an administrator allowed them to submit images to the model. */
    imageSubmission: z.boolean().optional(),
    installedAt: z.number().int().safe().nonnegative().optional(),
    clientUiDetected: z.boolean().optional(),
    hostUi: DshNxtHostUiSchema.optional(),
    approvedBuilds: z.array(NonEmptyStringSchema).optional(),
    entries: z
      .array(
        z
          .object({
            id: DshPluginEntryIdSchema,
            entryKey: NonEmptyStringSchema,
            moduleName: NonEmptyStringSchema,
            suggestedScope: z.enum(['host', 'agent']),
            selectedScope: z.enum(['host', 'agent']).optional(),
            config: JsonValueSchema,
            /** Host services this official entry declared and received; known once it has loaded. */
            grantedServices: z.array(NonEmptyStringSchema).optional(),
            activations: z.array(
              z
                .object({
                  targetKey: NonEmptyStringSchema,
                  target: z.enum(['host', 'agent']),
                  agentId: AgentIdSchema.optional(),
                  activatedAt: z.number().int().safe().nonnegative(),
                  diagnostic: z
                    .object({
                      status: z.enum(['active', 'pending', 'load-failed', 'restore-failed', 'dispose-failed']),
                      phase: z.enum(['import', 'dependency', 'apply', 'update', 'dispose', 'restore']),
                      message: z.string().optional(),
                      /** Services a pending entry still waits for. */
                      waitingFor: z.array(NonEmptyStringSchema).optional(),
                      /** The waited-for services this entry can never receive, since only official plugins get them. */
                      restrictedServices: z.array(NonEmptyStringSchema).optional(),
                      observedAt: z.number().int().safe().nonnegative(),
                    })
                    .optional(),
                })
                .strict(),
            ),
          })
          .strict(),
      )
      .optional(),
  })
  .strict()

export const DshSettingsNamespaceSchema = z
  .object({
    ns: NonEmptyStringSchema,
    schema: JsonValueSchema,
    resolved: JsonValueSchema,
    base: JsonValueSchema.optional(),
    user: JsonValueSchema.optional(),
    applies: z.enum(['live', 'restart']),
    secrets: z.array(z.object({ path: z.array(z.string()), set: z.boolean() }).strict()),
    revision: z.number().int().nonnegative(),
    writable: z.boolean(),
    owner: z.object({ packageName: NonEmptyStringSchema, packageVersion: NonEmptyStringSchema }).strict().optional(),
  })
  .strict()

export const DshSettingsPathSchema = z.array(z.string().min(1).max(200)).min(1).max(32)

export const DshSettingsPathOperationSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('set'), path: DshSettingsPathSchema, value: JsonValueSchema }).strict(),
  z.object({ op: z.literal('unset'), path: DshSettingsPathSchema }).strict(),
])

export const DshSettingsMutationRequestSchema = z
  .object({
    expectedRevision: z.number().int().nonnegative(),
    ops: z.array(DshSettingsPathOperationSchema).min(1).max(128),
  })
  .strict()

export const DshCredentialRefSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/u)
  .max(200)

export const DshCredentialViewSchema = z
  .object({ configured: z.boolean(), source: z.string().optional(), writable: z.boolean() })
  .strict()

export const DshSettingsChangedSseDataSchema = z
  .object({ namespace: NonEmptyStringSchema, revision: z.number().int().nonnegative() })
  .strict()

export const DshCredentialsChangedSseDataSchema = z.object({ ref: DshCredentialRefSchema }).strict()

export const DynamicChangedSseDataSchema = z.object({ agentId: AgentIdSchema }).strict()

export const HostSseStatusDataSchema = z
  .object({
    ok: z.boolean(),
    message: z.string(),
    replay: z.enum(['none', 'complete', 'expired']).optional(),
  })
  .strict()

export const DshPluginOperationSseDataSchema = z
  .object({
    operationId: z.string().uuid(),
    kind: z.enum(['inspect', 'install']),
    phase: z.enum(['download', 'dependencies', 'build-scripts', 'validation', 'publish']),
    status: z.enum(['running', 'done', 'failed']),
    message: z.string(),
  })
  .strict()

export const HostSseEventSchema = z.discriminatedUnion('event', [
  z.object({ event: z.literal('snapshot-changed'), data: z.object({ changed: z.literal(true) }).strict() }).strict(),
  z.object({ event: z.literal('channel-fact'), data: ChannelFactSseDataSchema }).strict(),
  z.object({ event: z.literal('connection-fact'), data: HostConnectionEventSchema }).strict(),
  z.object({ event: z.literal('runtime'), data: ChannelRuntimeSseDataSchema }).strict(),
  z.object({ event: z.literal('extensions-changed'), data: z.object({ changed: z.literal(true) }).strict() }).strict(),
  z.object({ event: z.literal('dsh-plugins-changed'), data: z.object({ changed: z.literal(true) }).strict() }).strict(),
  z.object({ event: z.literal('dsh-plugin-operation'), data: DshPluginOperationSseDataSchema }).strict(),
  z.object({ event: z.literal('dynamic-changed'), data: DynamicChangedSseDataSchema }).strict(),
  z.object({ event: z.literal('dsh-settings-changed'), data: DshSettingsChangedSseDataSchema }).strict(),
  z.object({ event: z.literal('dsh-credentials-changed'), data: DshCredentialsChangedSseDataSchema }).strict(),
  z.object({ event: z.literal('status'), data: HostSseStatusDataSchema }).strict(),
  z
    .object({ event: z.literal('attention-changed'), data: z.object({ revision: z.string().min(1) }).strict() })
    .strict(),
  z
    .object({
      event: z.literal('binding-change'),
      data: z
        .object({
          operationId: NonEmptyStringSchema,
          channelId: ChannelIdSchema,
          kind: z.enum(['bind', 'replace', 'clear']),
          step: NonEmptyStringSchema,
          status: z.enum(['running', 'skipped', 'done', 'failed']),
          message: z.string(),
        })
        .strict(),
    })
    .strict(),
])

export type HostSseEvent = z.output<typeof HostSseEventSchema>

/** Request content a model accepts; `image` enables native vision for agents using the model. */
export const LlmModelInputModalitiesSchema = z.array(z.enum(['text', 'image'])).min(1)

/** Thinking levels a model offers, least to most; the ids are the adapter's own. */
export const LlmModelReasoningEffortsSchema = z.array(NonEmptyStringSchema).min(1)

/**
 * The value sent upstream for each declared thinking level, keyed by level id; `null` sends nothing and only suits
 * `off`. Reads list only values that differ from the default (the level's own id; nothing for `off`); a save that
 * leaves a level out keeps the value the model already has.
 */
export const LlmModelReasoningEffortValuesSchema = z.record(NonEmptyStringSchema, NonEmptyStringSchema.nullable())

export const LlmProviderModelSchema = z
  .object({
    id: NonEmptyStringSchema,
    name: NonEmptyStringSchema,
    contextWindow: z.number().int().positive().optional(),
    maxTokens: z.number().int().positive().optional(),
    inputModalities: LlmModelInputModalitiesSchema.optional(),
    reasoningEfforts: LlmModelReasoningEffortsSchema.optional(),
    reasoningEffortValues: LlmModelReasoningEffortValuesSchema.optional(),
  })
  .strict()

export const LlmDiscoveredModelSchema = z
  .object({
    id: NonEmptyStringSchema,
    name: NonEmptyStringSchema.optional(),
    contextWindow: z.number().int().positive().optional(),
    maxTokens: z.number().int().positive().optional(),
    inputModalities: LlmModelInputModalitiesSchema.optional(),
    reasoningEfforts: LlmModelReasoningEffortsSchema.optional(),
    reasoningEffortValues: LlmModelReasoningEffortValuesSchema.optional(),
  })
  .strict()

export const LlmProviderCredentialSchema = z
  .object({ configured: z.boolean(), source: z.string().optional(), writable: z.boolean() })
  .strict()

/**
 * The latest connection test that still describes the provider's saved address, protocol and API key. Tests made
 * before one of those changed are dropped. Never carries a key, request or response body.
 */
export const LlmProviderTestResultSchema = z
  .object({
    /** Epoch milliseconds when the test finished. */
    at: z.number().int().nonnegative(),
    ok: z.boolean(),
    /** Short failure reason shown to the user; absent when the test passed. */
    message: z.string().max(240).optional(),
    /** The model the test asked. */
    model: NonEmptyStringSchema.optional(),
  })
  .strict()

export const LlmProviderViewSchema = z
  .object({
    provider: NonEmptyStringSchema,
    displayName: z.string(),
    settingsNs: NonEmptyStringSchema,
    settingsPath: z.array(NonEmptyStringSchema),
    settingsRevision: z.number().int().nonnegative(),
    declared: z.boolean(),
    active: z.boolean(),
    configured: z.boolean(),
    baseURL: z.string().optional(),
    api: NonEmptyStringSchema.optional(),
    credential: LlmProviderCredentialSchema.optional(),
    models: z.array(LlmProviderModelSchema),
    /** The model list was edited on this host; built-in providers can restore their own catalog. */
    modelsCustomized: z.boolean(),
    /** The provider's adapter can list the models its endpoint offers. */
    discoverable: z.boolean(),
    /** `null` when the current configuration was never tested; absent from hosts that do not record tests. */
    lastTest: LlmProviderTestResultSchema.nullable().optional(),
    /** Present when the provider can sign in with a subscription account instead of an API key. */
    subscription: z
      .object({
        label: NonEmptyStringSchema,
        /** The route uses the signed-in account rather than an API key. */
        active: z.boolean(),
        accountLabel: z.string().nullable(),
      })
      .strict()
      .optional(),
  })
  .strict()

export const SubscriptionStatusSchema = z
  .object({
    provider: NonEmptyStringSchema,
    label: NonEmptyStringSchema,
    usageUrl: z.url(),
    available: z.boolean(),
    mode: z.enum(['unconfigured', 'api-key', 'subscription']),
    activeAccountId: z.string().nullable(),
    accounts: z.array(
      z
        .object({
          id: NonEmptyStringSchema,
          label: NonEmptyStringSchema,
          email: z.string().nullable(),
          createdAt: z.number().int().nonnegative(),
        })
        .strict(),
    ),
    login: z
      .object({
        id: NonEmptyStringSchema,
        status: z.enum(['running', 'authorized', 'cancelled', 'failed']),
        notices: z.array(
          z.object({ message: z.string(), url: z.string().optional(), code: z.string().optional() }).strict(),
        ),
        prompt: z
          .object({
            id: NonEmptyStringSchema,
            kind: z.enum(['text', 'secret', 'select']),
            message: z.string(),
            placeholder: z.string().optional(),
            options: z
              .array(z.object({ id: z.string(), label: z.string(), description: z.string().optional() }).strict())
              .optional(),
          })
          .strict()
          .nullable(),
        error: z.string().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict()

export const LlmProviderSettingsSchema = z
  .object({
    writable: z.boolean(),
    protocols: z.array(NonEmptyStringSchema),
    providers: z.array(LlmProviderViewSchema),
  })
  .strict()

export const ConnectionTestResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('received'),
      channelId: ChannelIdSchema,
      platformMessageId: NonEmptyStringSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal('sent'),
      channelId: ChannelIdSchema,
      platformMessageId: NonEmptyStringSchema.optional(),
    })
    .strict(),
  z
    .object({
      status: z.enum(['waiting-for-message', 'needs-channel', 'needs-target', 'not-connected']),
      message: z.string(),
    })
    .strict(),
  z
    .object({
      status: z.literal('failed'),
      kind: NonEmptyStringSchema,
      message: z.string(),
      retryAfterMs: z.number().int().nonnegative().optional(),
    })
    .strict(),
])

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
type AnySchema = z.ZodType

export interface HostApiContract<
  Method extends HttpMethod = HttpMethod,
  Params extends AnySchema = AnySchema,
  Request extends AnySchema = AnySchema,
  Response extends AnySchema = AnySchema,
  ErrorSchema extends AnySchema = AnySchema,
> {
  readonly method: Method
  readonly timeoutMs?: number
  readonly responseFormat?: 'json' | 'bytes'
  readonly invalidatesSnapshot?: boolean
  encodeRequest?(input: z.output<Request>): {
    readonly body: string | Uint8Array
    readonly headers: Readonly<Record<string, string>>
  }
  readonly path: string
  readonly params: Params
  readonly request: Request
  readonly response: Response
  readonly error: ErrorSchema
  readonly parseParams: (input: unknown) => z.output<Params>
  readonly parseRequest: (input: unknown) => z.output<Request>
  readonly parseResponse: (input: unknown) => z.output<Response>
  readonly parseError: (input: unknown) => z.output<ErrorSchema>
}

/** 扩展包导入检查的结果：本地文件与社区下载共用同一确认步骤。 */
export const ExtensionImportInspectionSchema = z
  .object({
    token: NonEmptyStringSchema,
    extensionId: ExtensionIdSchema,
    revisionId: ExtensionRevisionIdSchema,
    slug: NonEmptyStringSchema,
    displayName: NonEmptyStringSchema,
    provides: z.array(ExtensionProvideSchema),
    idempotent: z.boolean(),
    slugConflict: z.boolean(),
  })
  .strict()

const defineContract = <
  const Method extends HttpMethod,
  Params extends AnySchema,
  Request extends AnySchema,
  Response extends AnySchema,
>(
  contract: Omit<
    HostApiContract<Method, Params, Request, Response, typeof HostApiErrorSchema>,
    'parseParams' | 'parseRequest' | 'parseResponse' | 'parseError'
  >,
): HostApiContract<Method, Params, Request, Response, typeof HostApiErrorSchema> => ({
  ...contract,
  parseParams: (input) => contract.params.parse(input),
  parseRequest: (input) => contract.request.parse(input),
  parseResponse: (input) => contract.response.parse(input),
  parseError: (input) => contract.error.parse(input),
})

const agentParam = z.object({ agentId: AgentIdSchema }).strict()
const credentialParam = z.object({ credentialId: CredentialIdSchema }).strict()
const linkedAccountParam = z.object({ accountId: LinkedAccountIdSchema }).strict()
const agentRevisionParam = z.object({ agentId: AgentIdSchema, revisionId: AgentRevisionIdSchema }).strict()

export const AgentRevisionChangedFieldSchema = z.enum([
  'name',
  'persona',
  'model',
  'capabilities',
  'imagePolicy',
  'approvalPolicy',
  'compaction',
  'subConversationModels',
  'fallbackModels',
  'aliases',
])

export const AgentRevisionHistorySchema = z
  .object({
    agentId: AgentIdSchema,
    currentRevisionId: AgentRevisionIdSchema,
    /** Newest first. `changedFields` compares each Revision with the one numbered just before it. */
    revisions: z.array(
      z
        .object({
          id: AgentRevisionIdSchema,
          revision: z.number().int().positive(),
          createdAt: z.number().int().nonnegative(),
          displayName: z.string(),
          model: z.object({ provider: z.string(), model: z.string() }).strict(),
          changedFields: z.array(AgentRevisionChangedFieldSchema),
          current: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict()
export type AgentRevisionHistory = z.output<typeof AgentRevisionHistorySchema>
const channelParam = z.object({ channelId: ChannelIdSchema }).strict()
const connectionParam = z.object({ connectionId: ConnectionIdSchema }).strict()
const agentExtensionParam = z.object({ agentId: AgentIdSchema, extensionId: ExtensionIdSchema }).strict()

const PermissionApprovalSchema = z.object({ permissionDigest: z.string().regex(/^[a-f0-9]{64}$/u) }).strict()

/**
 * What keeps a version from being cleaned up: in use, enabled for an agent, released to a community, kept by hand,
 * the start of a branch, the base of an open revision, needed by 回到上一个版本, or named by a pending request.
 */
export const ExtensionRevisionProtectionSchema = z.enum([
  'installed',
  'active',
  'released',
  'kept',
  'branch',
  'revising',
  'undo',
  'request',
])
export type ExtensionRevisionProtection = z.output<typeof ExtensionRevisionProtectionSchema>

/** One version of one line in the lineage view of an extension family. */
export const ExtensionLineageNodeSchema = z
  .object({
    revisionId: ExtensionRevisionIdSchema,
    extensionId: ExtensionIdSchema,
    label: z.string(),
    parentRevisionId: ExtensionRevisionIdSchema.optional(),
    origin: z.enum(['authored', 'file', 'community', 'branch']),
    createdAt: z.number().int().nonnegative(),
    current: z.boolean(),
    releaseNumbers: z.array(z.number().int().positive()),
    /** Marked by an administrator to keep. */
    kept: z.boolean(),
    /** Why the version cannot be cleaned up; absent when it can. */
    protectedBy: ExtensionRevisionProtectionSchema.optional(),
  })
  .strict()

/** Every line of the family an extension belongs to: the original and every branch of a branch on this machine. */
export const ExtensionLineageSchema = z
  .object({
    lines: z.array(
      z
        .object({
          extensionId: ExtensionIdSchema,
          displayName: z.string(),
          branchOf: z
            .object({ extensionId: ExtensionIdSchema, revisionId: ExtensionRevisionIdSchema })
            .strict()
            .optional(),
          nodes: z.array(ExtensionLineageNodeSchema),
        })
        .strict(),
    ),
  })
  .strict()

const DataChangeCountSchema = z
  .object({
    added: z.number().int().nonnegative(),
    overwritten: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
  })
  .strict()

/** Where a data migration takes data from. */
export const ExtensionDataSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('extension'), extensionId: ExtensionIdSchema }).strict(),
  z.object({ kind: z.literal('snapshot'), snapshotId: z.string().min(1).max(80) }).strict(),
  z.object({ kind: z.literal('package'), token: z.string().min(1).max(80) }).strict(),
])

export const ExtensionDataMigrationInputSchema = z
  .object({
    source: ExtensionDataSourceSchema,
    mode: z.enum(['overwrite', 'replace']),
    /** Storage of a source agent goes to the mapped agent here; unmapped agents are skipped. */
    agentMap: z.record(z.string(), AgentIdSchema).optional(),
    /** Also move the host and agent configuration (never credentials) the same way. */
    includeConfig: z.boolean().optional(),
  })
  .strict()

export const ExtensionDataPreviewSchema = z
  .object({
    diff: z
      .object({ storage: DataChangeCountSchema, index: DataChangeCountSchema, library: DataChangeCountSchema })
      .strict(),
    destructive: z.boolean(),
    sourceDataVersion: z.number().int().positive(),
    targetDataVersion: z.number().int().positive(),
    needsMigration: z.boolean(),
    /** Configuration fields that would change, when configuration moves too. */
    config: z
      .object({
        hostFields: z.array(z.string()),
        agents: z.array(z.object({ agentId: AgentIdSchema, fields: z.array(z.string()) }).strict()),
      })
      .strict()
      .optional(),
  })
  .strict()

export const ExtensionDataStateSchema = z
  .object({
    dataVersion: z.number().int().positive(),
    counts: z
      .object({
        storage: z.number().int().nonnegative(),
        index: z.number().int().nonnegative(),
        library: z.number().int().nonnegative(),
      })
      .strict(),
    snapshots: z.array(
      z
        .object({
          id: z.string(),
          reason: z.enum(['switch', 'migration', 'manual']),
          label: z.string(),
          dataVersion: z.number().int().positive(),
          byteSize: z.number().int().nonnegative(),
          createdAt: z.number().int().nonnegative(),
        })
        .strict(),
    ),
  })
  .strict()

export const ExtensionDataPackageInspectionSchema = z
  .object({
    token: z.string(),
    extensionId: z.string(),
    displayName: z.string(),
    dataVersion: z.number().int().positive(),
    exportedAt: z.number().int().nonnegative(),
    agents: z.array(z.object({ id: z.string(), name: z.string() }).strict()),
    counts: z
      .object({
        storage: z.number().int().nonnegative(),
        index: z.number().int().nonnegative(),
        library: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict()

export const AdministratorSchema = z
  .object({
    connectionId: ConnectionIdSchema,
    connectionName: z.string(),
    platformUserId: z.string(),
    identityId: PlatformIdentityIdSchema.optional(),
    displayName: z.string(),
    addedVia: z.enum(['console', 'claim']),
    addedAt: z.number().int().nonnegative(),
  })
  .strict()

const extensionParam = z.object({ extensionId: ExtensionIdSchema }).strict()

export const ExtensionConfigVersionSourceSchema = z.enum(['console', 'agent', 'chat-admin', 'revert', 'auto-revert'])
export type ExtensionConfigVersionSource = z.output<typeof ExtensionConfigVersionSourceSchema>

/**
 * One saved state of an extension's host configuration or of one agent's configuration. Versions are numbered per
 * extension, layer and agent; reverting writes an old one again as a new version. Secret fields only show whether
 * they were set and which named credential they were bound to.
 */
export const ExtensionConfigVersionSchema = z
  .object({
    id: z.number().int().positive(),
    extensionId: ExtensionIdSchema,
    layer: z.enum(['host', 'agent']),
    agentId: AgentIdSchema.nullable(),
    version: z.number().int().positive(),
    config: JsonValueSchema,
    configuredSecrets: z.array(z.string()).optional(),
    boundCredentials: z.record(z.string(), CredentialIdSchema).optional(),
    source: ExtensionConfigVersionSourceSchema,
    actorAgentId: AgentIdSchema.nullable(),
    requesterMemberId: z.string().nullable(),
    reason: z.string().nullable(),
    createdAt: z.number().int().nonnegative(),
  })
  .strict()
export type ExtensionConfigVersion = z.output<typeof ExtensionConfigVersionSchema>

const extensionConfigVersionParam = z
  .object({
    extensionId: ExtensionIdSchema,
    /** Decimal text of the version id; the path builder only takes strings. */
    versionId: z.string().regex(/^[1-9]\d{0,15}$/u),
  })
  .strict()
const dshPluginPackageParam = z.object({ packageId: DshPluginPackageIdSchema }).strict()
const dshPluginEntryParam = z.object({ entryId: DshPluginEntryIdSchema }).strict()
const extensionRevisionParam = z
  .object({ extensionId: ExtensionIdSchema, revisionId: ExtensionRevisionIdSchema })
  .strict()
const dshSettingsParam = z.object({ namespace: NonEmptyStringSchema }).strict()
const dshCredentialParam = z.object({ ref: DshCredentialRefSchema }).strict()
const llmProviderParam = z.object({ provider: NonEmptyStringSchema }).strict()
const authoringTaskParam = z.object({ taskId: AuthoringTaskIdSchema }).strict()
const subConversationParam = z.object({ conversationId: SubConversationIdSchema }).strict()
const scheduledTaskParam = z.object({ taskId: ScheduledTaskIdSchema }).strict()
const authoringAttemptParam = z.object({ taskId: AuthoringTaskIdSchema, attemptId: AuthoringAttemptIdSchema }).strict()

const DshPluginInstallInspectionSchema = z
  .object({
    token: NonEmptyStringSchema,
    operationId: z.string().uuid().optional(),
    packageName: NonEmptyStringSchema,
    packageVersion: NonEmptyStringSchema,
    packageDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    lockfileDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    blockedBuilds: z.array(NonEmptyStringSchema),
    clientUiDetected: z.boolean(),
    hostUi: DshNxtHostUiSchema.optional(),
    entries: z.array(
      z
        .object({
          entryKey: NonEmptyStringSchema,
          moduleName: NonEmptyStringSchema,
          suggestedScope: z.enum(['host', 'agent']),
        })
        .strict(),
    ),
  })
  .strict()

const BinaryUploadRequestSchema = z
  .object({
    bytes: z.instanceof(Uint8Array),
    fileName: z.string().max(255).optional(),
    operationId: z.string().uuid().optional(),
  })
  .strict()
const encodeBinaryUpload = (input: z.output<typeof BinaryUploadRequestSchema>) => ({
  body: input.bytes,
  headers: {
    'content-type': 'application/octet-stream',
    ...(input.fileName === undefined ? {} : { 'x-file-name': input.fileName }),
    ...(input.operationId === undefined ? {} : { 'x-operation-id': input.operationId }),
  },
})

export const HostApiContracts = {
  listCommands: defineContract({
    method: 'GET',
    path: '/api/commands',
    params: z.object({ channelId: ChannelIdSchema.optional() }).strict(),
    request: NoRequestBodySchema,
    response: z
      .object({
        commands: z.array(CommandCatalogEntrySchema),
        problems: z.array(z.string()),
        /** Host-wide behavior: whether platform members without a grant are told so. */
        settings: z.object({ unauthorizedFeedback: z.boolean() }).strict(),
        /** Present when a channel was requested. */
        channel: z
          .object({
            kind: z.enum(['internal', 'direct', 'group']),
            /** The channel is an external group where commands must address the account. */
            requiresMention: z.boolean(),
            bareCommands: z.boolean(),
          })
          .strict()
          .optional(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  executeCommand: defineContract({
    method: 'POST',
    path: '/api/commands/execute',
    params: EmptyParamsSchema,
    request: z
      .object({ channelId: ChannelIdSchema, text: z.string().min(1).max(16000), requestId: z.string().min(1).max(200) })
      .strict(),
    response: CommandExecutionRecordSchema,
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  getCommandExecution: defineContract({
    method: 'GET',
    path: '/api/commands/executions/:executionId',
    params: z.object({ executionId: z.string().min(1) }).strict(),
    request: NoRequestBodySchema,
    response: CommandExecutionRecordSchema,
    error: HostApiErrorSchema,
  }),
  setCommandPolicy: defineContract({
    method: 'PUT',
    path: '/api/commands/policy',
    params: EmptyParamsSchema,
    request: z
      .object({
        scope: z.union([z.literal('global'), ChannelIdSchema]),
        name: z.string().min(1),
        policy: CommandPolicySchema,
      })
      .strict(),
    response: z.object({ saved: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  listCommandMembers: defineContract({
    method: 'GET',
    path: '/api/commands/members/:channelId',
    params: z.object({ channelId: ChannelIdSchema }).strict(),
    request: NoRequestBodySchema,
    response: z
      .object({
        members: z.array(
          z
            .object({
              identityId: PlatformIdentityIdSchema,
              displayName: z.string(),
              platformUserId: z.string(),
              authorized: z.boolean(),
            })
            .strict(),
        ),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  setCommandSettings: defineContract({
    method: 'PUT',
    path: '/api/commands/settings',
    params: EmptyParamsSchema,
    request: z.object({ unauthorizedFeedback: z.boolean() }).strict(),
    response: z.object({ saved: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  setCommandChannelSettings: defineContract({
    method: 'PUT',
    path: '/api/commands/channel-settings',
    params: EmptyParamsSchema,
    request: z.object({ channelId: ChannelIdSchema, bareCommands: z.boolean() }).strict(),
    response: z.object({ saved: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  setCommandGrant: defineContract({
    method: 'PUT',
    path: '/api/commands/grants',
    params: EmptyParamsSchema,
    request: z
      .object({ channelId: ChannelIdSchema, identityId: PlatformIdentityIdSchema, enabled: z.boolean() })
      .strict(),
    response: z.object({ saved: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  queryLogs: defineContract({
    method: 'GET',
    path: '/api/logs',
    params: z.object({ query: z.string().max(32_768).optional() }).strict(),
    request: NoRequestBodySchema,
    response: hostLogPageSchema,
    error: HostApiErrorSchema,
  }),
  getLog: defineContract({
    method: 'GET',
    path: '/api/logs/:id',
    params: z.object({ id: z.string().min(1).max(256) }).strict(),
    request: NoRequestBodySchema,
    response: z.object({ entry: hostLogEntrySchema }).strict(),
    error: HostApiErrorSchema,
  }),
  logSources: defineContract({
    method: 'GET',
    path: '/api/logs/sources',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z.object({ sources: z.array(hostLogSourceSchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  logStatus: defineContract({
    method: 'GET',
    path: '/api/logs/status',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: hostLogStatusSchema,
    error: HostApiErrorSchema,
  }),
  logSettings: defineContract({
    method: 'GET',
    path: '/api/logs/settings',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: hostLogSettingsSchema,
    error: HostApiErrorSchema,
  }),
  updateLogSettings: defineContract({
    method: 'PUT',
    path: '/api/logs/settings',
    params: EmptyParamsSchema,
    request: hostLogSettingsSchema,
    response: hostLogSettingsSchema,
    error: HostApiErrorSchema,
  }),
  startLogDebug: defineContract({
    method: 'POST',
    path: '/api/logs/debug',
    params: EmptyParamsSchema,
    request: hostLogDebugRequestSchema,
    response: z.object({ lease: hostLogDebugLeaseSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  stopLogDebug: defineContract({
    method: 'DELETE',
    path: '/api/logs/debug/:id',
    params: z.object({ id: z.string().min(1).max(256) }).strict(),
    request: NoRequestBodySchema,
    response: z.object({ stopped: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  retryRuntimeCompatibility: defineContract({
    method: 'POST',
    path: '/api/runtime/compatibility/retry',
    params: EmptyParamsSchema,
    request: z
      .object({ objectKind: RuntimeCompatibilityDiagnosticSchema.shape.objectKind, objectId: z.string().min(1) })
      .strict(),
    response: z.object({ diagnostics: z.array(RuntimeCompatibilityDiagnosticSchema) }).strict(),
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  snapshot: defineContract({
    method: 'GET',
    path: '/api/snapshot',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: HostSnapshotSchema,
    error: HostApiErrorSchema,
  }),
  getAuthoringTask: defineContract({
    method: 'GET',
    path: '/api/authoring/tasks/:taskId',
    params: authoringTaskParam,
    request: NoRequestBodySchema,
    response: z
      .object({
        task: AuthoringTaskSummarySchema,
        attempts: z.array(AuthoringAttemptSummarySchema),
        /**
         * Test configuration of this task's dynamic runs: fields of the latest candidate the user can type, which
         * credentials are set, the user's values and the values the agent provided.
         */
        testConfig: z
          .object({
            fields: z.array(
              z.object({ key: z.string(), title: z.string(), kind: z.enum(['secret', 'string', 'number']) }).strict(),
            ),
            configured: z.array(z.string()),
            values: z.record(z.string(), z.union([z.string(), z.number()])),
            agentValues: z.record(z.string(), JsonValueSchema),
            /** Secret fields bound to a named credential, by the user or else by the agent. */
            boundCredentials: BoundCredentialsSchema.optional(),
          })
          .strict()
          .optional(),
        events: z.array(
          z
            .object({
              sequence: z.number().int().positive(),
              kind: z.string(),
              attemptId: AuthoringAttemptIdSchema.optional(),
              payload: JsonValueSchema,
              createdAt: z.number().int().nonnegative(),
            })
            .strict(),
        ),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  decideAuthoringAttempt: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/authoring/tasks/:taskId/attempts/:attemptId/decision',
    params: authoringAttemptParam,
    request: z
      .object({ expectedRevision: z.number().int().positive(), approved: z.boolean(), approveRiskStable: z.boolean() })
      .strict(),
    response: z
      .object({ accepted: z.boolean(), taskRevision: z.number().int().positive(), executionRequired: z.boolean() })
      .strict(),
    error: HostApiErrorSchema,
  }),
  restoreAuthoringAttempt: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/authoring/tasks/:taskId/attempts/:attemptId/restore',
    params: authoringAttemptParam,
    request: z.object({ expectedRevision: z.number().int().positive() }).strict(),
    response: AuthoringTaskSummarySchema,
    error: HostApiErrorSchema,
  }),
  stopAuthoringTask: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/authoring/tasks/:taskId/stop',
    params: authoringTaskParam,
    request: z.object({ expectedRevision: z.number().int().positive() }).strict(),
    response: AuthoringTaskSummarySchema,
    error: HostApiErrorSchema,
  }),
  setAuthoringTestConfig: defineContract({
    method: 'PUT',
    path: '/api/authoring/tasks/:taskId/test-secrets',
    params: authoringTaskParam,
    request: z
      .object({
        secrets: z.record(z.string(), z.string().max(8192)),
        /** Text and number values; an empty string goes back to the agent's value or the default. */
        values: z.record(z.string(), z.union([z.string().max(8192), z.number()])).optional(),
        /** Secret fields to bind to named credentials instead of a typed value; `null` leaves the field unset. */
        credentialBindings: CredentialBindingsRequestSchema.optional(),
      })
      .strict(),
    response: z
      .object({
        configured: z.array(z.string()),
        values: z.record(z.string(), z.union([z.string(), z.number()])),
        boundCredentials: BoundCredentialsSchema.optional(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  deleteAuthoringTask: defineContract({
    invalidatesSnapshot: true,
    method: 'DELETE',
    path: '/api/authoring/tasks/:taskId',
    params: authoringTaskParam,
    request: NoRequestBodySchema,
    response: z.object({ deleted: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  pauseScheduledTask: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/scheduled-tasks/:taskId/pause',
    params: scheduledTaskParam,
    request: NoRequestBodySchema,
    response: ScheduledTaskSchema,
    error: HostApiErrorSchema,
  }),
  resumeScheduledTask: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/scheduled-tasks/:taskId/resume',
    params: scheduledTaskParam,
    request: NoRequestBodySchema,
    response: ScheduledTaskSchema,
    error: HostApiErrorSchema,
  }),
  runScheduledTask: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/scheduled-tasks/:taskId/run',
    params: scheduledTaskParam,
    request: NoRequestBodySchema,
    /** `woke: false` when the owning extension's due-job handler let this run pass without waking the agent. */
    response: z.object({ task: ScheduledTaskSchema, woke: z.boolean() }).strict(),
    error: HostApiErrorSchema,
  }),
  deleteScheduledTask: defineContract({
    invalidatesSnapshot: true,
    method: 'DELETE',
    path: '/api/scheduled-tasks/:taskId',
    params: scheduledTaskParam,
    request: NoRequestBodySchema,
    response: z.object({ deleted: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  listClientNotifications: defineContract({
    method: 'GET',
    path: '/api/client-notifications',
    params: z
      .object({
        cursor: z.number().int().nonnegative().optional(),
        /** The run the client's cursor came from; empty on the first request. */
        boot: z.string().max(64).optional(),
        /** Seconds to wait when nothing is new yet. */
        wait: z.number().int().min(0).max(CLIENT_NOTIFICATION_MAX_WAIT_SECONDS).optional(),
        /** `1`: include each notification's settings event. */
        events: z.literal(1).optional(),
      })
      .strict(),
    request: NoRequestBodySchema,
    response: ClientNotificationFeedResponseSchema,
    error: HostApiErrorSchema,
  }),
  testWecomNotification: defineContract({
    method: 'POST',
    path: '/api/settings/notifications/test-wecom',
    params: EmptyParamsSchema,
    request: TestWecomNotificationRequestSchema,
    response: z.object({ sent: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  testNtfyNotification: defineContract({
    method: 'POST',
    path: '/api/settings/notifications/test-ntfy',
    params: EmptyParamsSchema,
    request: TestNtfyNotificationRequestSchema,
    response: z.object({ sent: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  /** The address people open this instance at from elsewhere; absent until someone sets it. */
  getAccessSettings: defineContract({
    method: 'GET',
    path: '/api/settings/access',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: AccessSettingsViewSchema,
    error: HostApiErrorSchema,
  }),
  updateAccessSettings: defineContract({
    method: 'PUT',
    path: '/api/settings/access',
    params: EmptyParamsSchema,
    request: z.object({ publicOrigin: z.string().trim().max(2048).nullable() }).strict(),
    response: AccessSettingsViewSchema,
    error: HostApiErrorSchema,
  }),
  getWebPushKey: defineContract({
    method: 'GET',
    path: '/api/push/key',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z.object({ publicKey: z.string().min(1) }).strict(),
    error: HostApiErrorSchema,
  }),
  /** `currentDeviceId` is the login device asking; the local console has none and cannot subscribe. */
  listPushSubscriptions: defineContract({
    method: 'GET',
    path: '/api/push/subscriptions',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z
      .object({
        subscriptions: z.array(PushSubscriptionViewSchema),
        currentDeviceId: ManagementDeviceIdSchema.optional(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  registerPushSubscription: defineContract({
    method: 'POST',
    path: '/api/push/subscriptions',
    params: EmptyParamsSchema,
    request: RegisterPushSubscriptionRequestSchema,
    response: PushSubscriptionViewSchema,
    error: HostApiErrorSchema,
  }),
  deletePushSubscription: defineContract({
    method: 'DELETE',
    path: '/api/push/subscriptions/:subscriptionId',
    params: z.object({ subscriptionId: z.string().regex(/^[a-f0-9]{32}$/u) }).strict(),
    request: NoRequestBodySchema,
    response: z.object({ deleted: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  testPushSubscription: defineContract({
    method: 'POST',
    path: '/api/push/subscriptions/:subscriptionId/test',
    params: z.object({ subscriptionId: z.string().regex(/^[a-f0-9]{32}$/u) }).strict(),
    request: NoRequestBodySchema,
    response: z.object({ sent: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  updateNotificationSettings: defineContract({
    invalidatesSnapshot: true,
    method: 'PUT',
    path: '/api/settings/notifications',
    params: EmptyParamsSchema,
    request: UpdateNotificationSettingsRequestSchema,
    response: NotificationSettingsViewSchema,
    error: HostApiErrorSchema,
  }),
  testBarkNotification: defineContract({
    method: 'POST',
    path: '/api/settings/notifications/test',
    params: EmptyParamsSchema,
    request: TestBarkNotificationRequestSchema,
    response: z.object({ sent: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  testSystemNotification: defineContract({
    method: 'POST',
    path: '/api/settings/notifications/test-system',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z.object({ published: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  listPlatformUsers: defineContract({
    method: 'GET',
    path: '/api/platform-users',
    params: z
      .object({
        query: z.string().trim().max(80).optional(),
        adapterKey: z.string().trim().min(1).max(120).optional(),
        connectionId: ConnectionIdSchema.optional(),
        cursor: PlatformIdentityIdSchema.optional(),
        limit: z.number().int().min(1).max(100).default(50),
      })
      .strict(),
    request: NoRequestBodySchema,
    response: PlatformUserListResponseSchema,
    error: HostApiErrorSchema,
  }),
  listConnectionEvents: defineContract({
    method: 'GET',
    path: '/api/connections/:connectionId/events',
    params: z
      .object({
        connectionId: ConnectionIdSchema,
        beforeReceivedAt: z.number().int().safe().nonnegative().optional(),
        beforeId: ConnectionEventIdSchema.optional(),
        limit: z.number().int().min(1).max(100).default(50),
      })
      .strict(),
    request: NoRequestBodySchema,
    response: z.object({ events: z.array(HostConnectionEventSchema), hasMore: z.boolean() }).strict(),
    error: HostApiErrorSchema,
  }),
  antigravityAccount: defineContract({
    method: 'POST',
    path: '/api/antigravity/account',
    params: EmptyParamsSchema,
    request: z.discriminatedUnion('action', [
      z.object({ action: z.literal('install') }).strict(),
      z.object({ action: z.literal('status'), refresh: z.boolean().optional() }).strict(),
      z.object({ action: z.literal('start') }).strict(),
      z
        .object({
          action: z.literal('finish'),
          id: z.uuid(),
          code: z
            .string()
            .trim()
            .min(1)
            .max(4096)
            .regex(/^[^\s\p{Cc}]+$/u),
        })
        .strict(),
      z.object({ action: z.literal('cancel'), id: z.uuid() }).strict(),
      z.object({ action: z.literal('logout'), account: NonEmptyStringSchema }).strict(),
      z.object({ action: z.literal('usage'), account: NonEmptyStringSchema }).strict(),
    ]),
    response: z.discriminatedUnion('state', [
      z
        .object({
          state: z.literal('not-installed'),
          version: NonEmptyStringSchema.optional(),
          bytes: z.number().int().positive().optional(),
          received: z.number().int().nonnegative(),
          installing: z.boolean(),
          failed: z.boolean(),
          detail: NonEmptyStringSchema.optional(),
        })
        .strict(),
      z.object({ state: z.literal('signed-out') }).strict(),
      z
        .object({
          state: z.literal('pending'),
          id: z.uuid(),
          url: z.url().startsWith('https://accounts.google.com/'),
          expiresAt: z.number().int(),
        })
        .strict(),
      z
        .object({
          state: z.literal('signed-in'),
          account: NonEmptyStringSchema,
          recheck: z.boolean().optional(),
          checkedAt: z.number().int().optional(),
          stale: z.boolean().optional(),
          quotas: z
            .array(
              z
                .object({ group: z.string(), name: z.string(), remaining: z.number().min(0).max(1), reset: z.string() })
                .strict(),
            )
            .optional(),
        })
        .strict(),
    ]),
    error: HostApiErrorSchema,
  }),
  antigravityOptions: defineContract({
    method: 'POST',
    path: '/api/antigravity/options',
    params: EmptyParamsSchema,
    request: z
      .object({ model: z.string().trim().min(1).max(200).optional(), refresh: z.boolean().optional() })
      .strict(),
    response: z
      .object({
        models: z.array(NonEmptyStringSchema),
        model: NonEmptyStringSchema,
        recheck: z.boolean().optional(),
        efforts: z.array(NonEmptyStringSchema),
        effort: z.string().optional(),
        image: z.boolean(),
        audio: z.boolean(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  createAgent: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/agents',
    params: EmptyParamsSchema,
    request: CreateAgentRequestSchema,
    response: z
      .object({ agentId: AgentIdSchema, channelId: ChannelIdSchema, connectionId: ConnectionIdSchema })
      .strict(),
    error: HostApiErrorSchema,
  }),
  reviseAgent: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/agents/:agentId/revision',
    params: agentParam,
    request: ReviseAgentRequestSchema,
    response: z.object({ currentRevisionId: AgentRevisionIdSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  updateAgentCapabilities: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/agents/:agentId/capabilities',
    params: agentParam,
    request: UpdateAgentCapabilitiesRequestSchema,
    response: z.object({ currentRevisionId: AgentRevisionIdSchema, capabilities: AgentCapabilitiesSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  deleteAgent: defineContract({
    invalidatesSnapshot: true,
    method: 'DELETE',
    path: '/api/agents/:agentId',
    params: agentParam,
    request: z
      .object({
        expectedCurrentRevisionId: AgentRevisionIdSchema,
        confirmationName: z.string().min(1).max(80),
        deleteAutoCreatedBuiltInChannels: z.boolean().default(true),
        /** Also remove `workspaces/<agentId>/` (files, development shell output, creation candidates). */
        deleteWorkspace: z.boolean().default(false),
      })
      .strict(),
    response: z
      .object({
        agentId: AgentIdSchema,
        deleted: z.literal(true),
        unboundChannelIds: z.array(ChannelIdSchema),
        deletedChannelIds: z.array(ChannelIdSchema),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  createInternalChannel: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/channels',
    params: EmptyParamsSchema,
    request: z.object({ displayName: z.string().trim().min(1).max(120) }).strict(),
    response: z.object({ channelId: ChannelIdSchema, connectionId: ConnectionIdSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  deleteChannel: defineContract({
    invalidatesSnapshot: true,
    method: 'DELETE',
    path: '/api/channels/:channelId',
    params: channelParam,
    request: z.object({ expectedBoundAgentId: AgentIdSchema.nullable() }).strict(),
    response: z.object({ channelId: ChannelIdSchema, deleted: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  createBinding: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/bindings',
    params: EmptyParamsSchema,
    request: z
      .object({
        agentId: AgentIdSchema,
        channelId: ChannelIdSchema,
        triggerPolicy: TriggerPolicySchema,
        processingFeedback: z.enum(['auto', 'off']).optional(),
        /** Messages from another local agent's account: `observe` keeps them as context unless they @ this agent. */
        localAgentMessages: z.enum(['observe', 'trigger']).optional(),
        activityTriggerOverrides: ActivityTriggerOverridesSchema.optional(),
        /** Omitted keeps the binding's current timing; `{}` resets every field to its default. */
        responseTiming: ResponseTimingSettingsSchema.optional(),
      })
      .strict(),
    response: z
      .object({
        channelId: ChannelIdSchema,
        agentId: AgentIdSchema,
        triggerPolicy: TriggerPolicySchema,
        paused: z.boolean().default(false),
        processingFeedback: z.enum(['auto', 'off']).default('auto'),
        localAgentMessages: z.enum(['observe', 'trigger']).optional(),
        activityTriggerOverrides: ActivityTriggerOverridesSchema.default({}),
        responseTiming: ResponseTimingSettingsSchema.optional(),
        boundAt: z.number().int().safe().nonnegative(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  clearBinding: defineContract({
    invalidatesSnapshot: true,
    method: 'DELETE',
    path: '/api/bindings/:channelId',
    params: channelParam,
    request: NoRequestBodySchema,
    response: z.object({ channelId: ChannelIdSchema, cleared: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  putWorkTreeOrder: defineContract({
    invalidatesSnapshot: true,
    method: 'PUT',
    path: '/api/work-tree-order',
    params: EmptyParamsSchema,
    request: WorkTreeOrderSchema,
    response: WorkTreeOrderSchema,
    error: HostApiErrorSchema,
  }),
  getChannelListView: defineContract({
    method: 'GET',
    path: '/api/channel-list-view',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: ChannelListViewSchema,
    error: HostApiErrorSchema,
  }),
  updateChannelListView: defineContract({
    invalidatesSnapshot: true,
    method: 'PUT',
    path: '/api/channel-list-view',
    params: EmptyParamsSchema,
    request: ChannelListViewSchema,
    response: ChannelListViewSchema,
    error: HostApiErrorSchema,
  }),
  listChannelMessages: defineContract({
    method: 'GET',
    path: '/api/channels/:channelId/messages',
    params: z
      .object({
        channelId: ChannelIdSchema,
        limit: z.number().int().min(1).max(100),
        beforeOccurredAt: z.number().int().safe().nonnegative().optional(),
        beforeSourceId: NonEmptyStringSchema.optional(),
      })
      .strict()
      .refine(
        (value) => (value.beforeOccurredAt === undefined) === (value.beforeSourceId === undefined),
        '频道历史游标必须完整提供。',
      ),
    request: NoRequestBodySchema,
    response: z
      .object({ messages: z.array(HostSnapshotMessageSchema), hasMore: z.boolean(), cursor: HostSyncCursorSchema })
      .strict(),
    error: HostApiErrorSchema,
  }),
  sendChannelMessage: defineContract({
    method: 'POST',
    path: '/api/channels/:channelId/messages',
    params: channelParam,
    request: SendChannelMessageRequestSchema,
    response: z
      .object({
        inserted: z.boolean(),
        channelEventId: ChannelEventIdSchema.optional(),
        outboundIntentId: OutboundIntentIdSchema.optional(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  uploadChannelAsset: defineContract({
    method: 'POST',
    path: '/api/channels/:channelId/assets',
    params: channelParam,
    request: BinaryUploadRequestSchema.extend({ audience: ConsoleAudienceSchema.optional() }),
    encodeRequest: (input) => ({
      body: input.bytes,
      headers: {
        'content-type': 'application/octet-stream',
        'x-file-name': encodeURIComponent(input.fileName ?? '附件'),
        ...(input.audience === undefined ? {} : { 'x-console-audience': input.audience }),
      },
    }),
    response: z
      .object({
        assetId: AssetIdSchema,
        mediaType: z.string().min(1),
        byteSize: z.number().int().nonnegative(),
        fileName: z.string().min(1).max(255),
        partType: z.enum(['image', 'file']),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  deleteChannelAsset: defineContract({
    method: 'DELETE',
    path: '/api/channels/:channelId/assets/:assetId',
    params: z.object({ channelId: ChannelIdSchema, assetId: AssetIdSchema }).strict(),
    request: NoRequestBodySchema,
    response: z.object({ assetId: AssetIdSchema, revoked: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  renameChannel: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/channels/:channelId/display-name',
    params: channelParam,
    /** Empty selects the known platform name for an external channel. */
    request: z.object({ displayName: z.string().trim().max(120) }).strict(),
    response: z.object({ channelId: ChannelIdSchema, displayName: z.string().trim().min(1).max(120) }).strict(),
    error: HostApiErrorSchema,
  }),
  skipHandoffSummary: defineContract({
    method: 'POST',
    path: '/api/channels/:channelId/skip-handoff',
    params: channelParam,
    request: z.object({ id: z.uuid() }).strict(),
    response: z.object({ skipped: z.boolean() }).strict(),
    error: HostApiErrorSchema,
  }),
  getChannelRuntime: defineContract({
    method: 'GET',
    path: '/api/channels/:channelId/runtime',
    params: channelParam,
    request: NoRequestBodySchema,
    response: ChannelRuntimeProjectionSchema.extend({ cursor: HostSyncCursorSchema }),
    error: HostApiErrorSchema,
  }),
  getChannelToolCall: defineContract({
    method: 'GET',
    path: '/api/channels/:channelId/runtime/tools/:callId',
    params: z.object({ channelId: ChannelIdSchema, callId: z.string().trim().min(1).max(200) }).strict(),
    request: NoRequestBodySchema,
    // The full arguments and result of one tool call in the live session; the runtime projection only carries previews.
    // `available: false` when the session has left memory: the step keeps its preview, which is not an error.
    response: z
      .object({
        callId: z.string(),
        available: z.boolean(),
        name: z.string().optional(),
        input: z.string().optional(),
        result: z.string().optional(),
        inputTruncated: z.boolean(),
        resultTruncated: z.boolean(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  getChannelRuntimeContext: defineContract({
    method: 'GET',
    path: '/api/channels/:channelId/runtime/context',
    params: channelParam,
    request: NoRequestBodySchema,
    // What the live session sends the model: route, rendered instructions and tool schemas. Read on demand; the runtime
    // projection pushed over SSE never carries it. `available: false` when no session of the channel is in memory.
    response: ChannelRuntimeContextSchema,
    error: HostApiErrorSchema,
  }),
  listSubConversations: defineContract({
    method: 'GET',
    path: '/api/sub-conversations/channels/:channelId',
    params: channelParam,
    request: NoRequestBodySchema,
    response: z.object({ items: z.array(SubConversationSchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  getSubConversationRuntime: defineContract({
    method: 'GET',
    path: '/api/sub-conversations/:conversationId/runtime',
    params: subConversationParam,
    request: NoRequestBodySchema,
    // Read from memory while it runs and from its stored log after it ended.
    response: z
      .object({
        conversation: SubConversationSchema,
        runtime: ChannelRuntimeProjectionSchema,
        antigravity: AntigravityChildActivitySchema.optional(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  closeSubConversation: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/sub-conversations/:conversationId/close',
    params: subConversationParam,
    request: z.object({}).strict(),
    response: SubConversationSchema,
    error: HostApiErrorSchema,
  }),
  deleteSubConversation: defineContract({
    invalidatesSnapshot: true,
    method: 'DELETE',
    path: '/api/sub-conversations/:conversationId',
    params: subConversationParam,
    request: NoRequestBodySchema,
    response: z.object({ deleted: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  getSubConversationSettings: defineContract({
    method: 'GET',
    path: '/api/settings/sub-conversations',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: SubConversationSettingsSchema,
    error: HostApiErrorSchema,
  }),
  updateSubConversationSettings: defineContract({
    method: 'PUT',
    path: '/api/settings/sub-conversations',
    params: EmptyParamsSchema,
    request: SubConversationSettingsSchema,
    response: SubConversationSettingsSchema,
    error: HostApiErrorSchema,
  }),
  getChannelRuntimeInput: defineContract({
    method: 'GET',
    path: '/api/channels/:channelId/runtime/inputs/:messageId',
    params: z.object({ channelId: ChannelIdSchema, messageId: z.string().trim().min(1).max(200) }).strict(),
    request: NoRequestBodySchema,
    // The full text of one input message as the model received it; the runtime projection only carries a preview.
    // `available: false` when the session has left memory.
    response: z
      .object({
        messageId: z.string(),
        available: z.boolean(),
        source: z.string().optional(),
        text: z.string().optional(),
        truncated: z.boolean(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  getChannelPrompt: defineContract({
    method: 'GET',
    path: '/api/channels/:channelId/prompt',
    params: channelParam,
    request: NoRequestBodySchema,
    response: ChannelPromptViewSchema,
    error: HostApiErrorSchema,
  }),
  updateChannelPrompt: defineContract({
    method: 'PUT',
    path: '/api/channels/:channelId/prompt',
    params: channelParam,
    request: z
      .object({
        kind: z.enum(['instructions', 'notes']),
        document: PromptDocumentV1Schema,
        /** Notes only; ignored for instructions. */
        locked: z.boolean(),
        /** The revision the edit started from; a newer stored revision rejects the save. */
        expectedRevision: z.number().int().nonnegative(),
      })
      .strict(),
    response: ChannelPromptViewSchema,
    error: HostApiErrorSchema,
  }),
  getProductUpdates: defineContract({
    method: 'GET',
    path: '/api/product/updates',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: ProductUpdateStatusSchema,
    error: HostApiErrorSchema,
  }),
  checkProductUpdates: defineContract({
    method: 'POST',
    path: '/api/product/updates/check',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: ProductUpdateStatusSchema,
    error: HostApiErrorSchema,
  }),
  updateProductUpdateSettings: defineContract({
    method: 'PUT',
    path: '/api/product/updates/settings',
    params: EmptyParamsSchema,
    request: z.object({ autoCheck: z.boolean() }).strict(),
    response: ProductUpdateStatusSchema,
    error: HostApiErrorSchema,
  }),
  getHostRestart: defineContract({
    method: 'GET',
    path: '/api/host/restart',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: HostRestartStatusSchema,
    error: HostApiErrorSchema,
  }),
  /** Stops the service the way a shutdown does and lets the desktop app or the container start it again. */
  restartHost: defineContract({
    method: 'POST',
    path: '/api/host/restart',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z.object({ estimatedSeconds: z.number().int().positive() }).strict(),
    error: HostApiErrorSchema,
  }),
  getMessagePacingSettings: defineContract({
    method: 'GET',
    path: '/api/settings/message-pacing',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: MessagePacingSettingsSchema,
    error: HostApiErrorSchema,
  }),
  updateMessagePacingSettings: defineContract({
    method: 'PUT',
    path: '/api/settings/message-pacing',
    params: EmptyParamsSchema,
    request: MessagePacingSettingsSchema,
    response: MessagePacingSettingsSchema,
    error: HostApiErrorSchema,
  }),
  getCompactionSettings: defineContract({
    method: 'GET',
    path: '/api/settings/compaction',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: CompactionSettingsSchema,
    error: HostApiErrorSchema,
  }),
  updateCompactionSettings: defineContract({
    invalidatesSnapshot: true,
    method: 'PUT',
    path: '/api/settings/compaction',
    params: EmptyParamsSchema,
    request: CompactionSettingsSchema,
    response: CompactionSettingsSchema,
    error: HostApiErrorSchema,
  }),
  getExtensionDownloadSettings: defineContract({
    method: 'GET',
    path: '/api/settings/extension-downloads',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: ExtensionDownloadSettingsSchema,
    error: HostApiErrorSchema,
  }),
  updateExtensionDownloadSettings: defineContract({
    method: 'PUT',
    path: '/api/settings/extension-downloads',
    params: EmptyParamsSchema,
    request: ExtensionDownloadSettingsSchema,
    response: ExtensionDownloadSettingsSchema,
    error: HostApiErrorSchema,
  }),
  getModelFallbackSettings: defineContract({
    method: 'GET',
    path: '/api/settings/model-fallback',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: ModelFallbackSettingsSchema,
    error: HostApiErrorSchema,
  }),
  updateModelFallbackSettings: defineContract({
    method: 'PUT',
    path: '/api/settings/model-fallback',
    params: EmptyParamsSchema,
    request: ModelFallbackSettingsSchema,
    response: ModelFallbackSettingsSchema,
    error: HostApiErrorSchema,
  }),
  getUpgradeBackupSettings: defineContract({
    method: 'GET',
    path: '/api/settings/upgrade-backup',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: UpgradeBackupSettingsSchema,
    error: HostApiErrorSchema,
  }),
  updateUpgradeBackupSettings: defineContract({
    method: 'PUT',
    path: '/api/settings/upgrade-backup',
    params: EmptyParamsSchema,
    request: z
      .object({ mode: UpgradeBackupModeSchema, directory: z.string().trim().min(1).max(1024).optional() })
      .strict(),
    response: UpgradeBackupSettingsSchema,
    error: HostApiErrorSchema,
  }),
  getRetrievalStatus: defineContract({
    method: 'GET',
    path: '/api/settings/retrieval',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: RetrievalStatusSchema,
    error: HostApiErrorSchema,
  }),
  updateRetrievalMode: defineContract({
    method: 'PUT',
    path: '/api/settings/retrieval',
    params: EmptyParamsSchema,
    request: z.object({ mode: RetrievalModeSchema }).strict(),
    response: RetrievalStatusSchema,
    error: HostApiErrorSchema,
  }),
  getSpeechSettings: defineContract({
    method: 'GET',
    path: '/api/settings/speech',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: SpeechSettingsSchema,
    error: HostApiErrorSchema,
  }),
  updateSpeechSettings: defineContract({
    method: 'PUT',
    path: '/api/settings/speech',
    params: EmptyParamsSchema,
    request: z.object({ cloud: SpeechCloudSettingsSchema.nullable() }).strict(),
    response: SpeechSettingsSchema,
    error: HostApiErrorSchema,
  }),
  listAddons: defineContract({
    method: 'GET',
    path: '/api/addons',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z.object({ addons: z.array(AddonStatusSchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  installAddonProvider: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/addons/:id/providers/:provider/install',
    params: z.object({ id: AddonIdSchema, provider: NonEmptyStringSchema }).strict(),
    request: NoRequestBodySchema,
    response: AddonStatusSchema,
    error: HostApiErrorSchema,
  }),
  removeAddonProvider: defineContract({
    invalidatesSnapshot: true,
    method: 'DELETE',
    path: '/api/addons/:id/providers/:provider',
    params: z.object({ id: AddonIdSchema, provider: NonEmptyStringSchema }).strict(),
    request: NoRequestBodySchema,
    response: AddonStatusSchema,
    error: HostApiErrorSchema,
  }),
  selectAddonProvider: defineContract({
    invalidatesSnapshot: true,
    method: 'PUT',
    path: '/api/addons/:id/selection',
    params: z.object({ id: AddonIdSchema }).strict(),
    request: z.object({ provider: NonEmptyStringSchema }).strict(),
    response: AddonStatusSchema,
    error: HostApiErrorSchema,
  }),
  getLinkedAccounts: defineContract({
    method: 'GET',
    path: '/api/settings/linked-accounts',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: LinkedAccountsViewSchema,
    error: HostApiErrorSchema,
  }),
  addLinkedAccount: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/settings/linked-accounts',
    params: EmptyParamsSchema,
    request: AddLinkedAccountRequestSchema,
    response: LinkedAccountsViewSchema,
    error: HostApiErrorSchema,
  }),
  replaceLinkedAccountToken: defineContract({
    invalidatesSnapshot: true,
    method: 'PUT',
    path: '/api/settings/linked-accounts/:accountId/token',
    params: linkedAccountParam,
    request: ReplaceLinkedAccountTokenRequestSchema,
    response: LinkedAccountsViewSchema,
    error: HostApiErrorSchema,
  }),
  removeLinkedAccount: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/settings/linked-accounts/:accountId/remove',
    params: linkedAccountParam,
    request: RemoveLinkedAccountRequestSchema,
    response: RemoveLinkedAccountResultSchema,
    error: HostApiErrorSchema,
  }),
  getLinkedAccountUses: defineContract({
    method: 'GET',
    path: '/api/settings/linked-accounts/:accountId/uses',
    params: linkedAccountParam,
    request: NoRequestBodySchema,
    response: LinkedAccountUsesViewSchema,
    error: HostApiErrorSchema,
  }),
  getCredentials: defineContract({
    method: 'GET',
    path: '/api/settings/credentials',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: CredentialsViewSchema,
    error: HostApiErrorSchema,
  }),
  createCredential: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/settings/credentials',
    params: EmptyParamsSchema,
    request: CreateCredentialRequestSchema,
    response: CredentialsViewSchema,
    error: HostApiErrorSchema,
  }),
  updateCredential: defineContract({
    invalidatesSnapshot: true,
    method: 'PATCH',
    path: '/api/settings/credentials/:credentialId',
    params: credentialParam,
    request: UpdateCredentialRequestSchema,
    response: CredentialsViewSchema,
    error: HostApiErrorSchema,
  }),
  replaceCredentialValue: defineContract({
    invalidatesSnapshot: true,
    method: 'PUT',
    path: '/api/settings/credentials/:credentialId/value',
    params: credentialParam,
    request: ReplaceCredentialValueRequestSchema,
    response: CredentialsViewSchema,
    error: HostApiErrorSchema,
  }),
  removeCredential: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/settings/credentials/:credentialId/remove',
    params: credentialParam,
    request: RemoveCredentialRequestSchema,
    response: RemoveCredentialResultSchema,
    error: HostApiErrorSchema,
  }),
  getCredentialUses: defineContract({
    method: 'GET',
    path: '/api/settings/credentials/:credentialId/uses',
    params: credentialParam,
    request: NoRequestBodySchema,
    response: CredentialUsesViewSchema,
    error: HostApiErrorSchema,
  }),
  dismissCredentialRequest: defineContract({
    method: 'DELETE',
    path: '/api/settings/credentials/requests/:requestId',
    params: z.object({ requestId: NonEmptyStringSchema.max(64) }).strict(),
    request: NoRequestBodySchema,
    response: CredentialsViewSchema,
    error: HostApiErrorSchema,
  }),
  setModelProviderAccess: defineContract({
    invalidatesSnapshot: true,
    method: 'PUT',
    path: '/api/settings/credentials/model-providers/:provider',
    params: z.object({ provider: NonEmptyStringSchema.max(128) }).strict(),
    request: SetModelProviderAccessRequestSchema,
    response: CredentialsViewSchema,
    error: HostApiErrorSchema,
  }),
  getChannelMemberNotes: defineContract({
    method: 'GET',
    path: '/api/channels/:channelId/member-notes',
    params: channelParam,
    request: NoRequestBodySchema,
    response: ChannelMemberNotesViewSchema,
    error: HostApiErrorSchema,
  }),
  updateChannelMemberNote: defineContract({
    method: 'PUT',
    path: '/api/channels/:channelId/member-notes/:memberId',
    params: z.object({ channelId: ChannelIdSchema, memberId: ChannelMemberIdSchema }).strict(),
    /** An empty text forgets the member. */
    request: z.object({ text: z.string().max(2000) }).strict(),
    response: ChannelMemberNotesViewSchema,
    error: HostApiErrorSchema,
  }),
  getChannelContextPolicy: defineContract({
    method: 'GET',
    path: '/api/channels/:channelId/context-policy',
    params: channelParam,
    request: NoRequestBodySchema,
    response: ChannelContextPolicyViewSchema,
    error: HostApiErrorSchema,
  }),
  updateChannelContextPolicy: defineContract({
    method: 'PUT',
    path: '/api/channels/:channelId/context-policy',
    params: channelParam,
    /** `null` returns the channel to the defaults. */
    request: z.object({ policy: ChannelContextPolicySchema.nullable() }).strict(),
    response: ChannelContextPolicyViewSchema,
    error: HostApiErrorSchema,
  }),
  retryChannelSession: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/channels/:channelId/session-retry',
    params: channelParam,
    request: z.object({ expectedAgentId: AgentIdSchema, failedAt: z.number().int().nonnegative() }).strict(),
    response: z.object({ ok: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  resetChannelContext: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/channels/:channelId/context-reset',
    params: channelParam,
    request: z
      .object({
        mode: z.enum(['clear', 'compact']),
        expectedEpisodeId: EpisodeIdSchema,
      })
      .strict(),
    response: z
      .object({
        mode: z.enum(['clear', 'compact']),
        closedEpisodeId: EpisodeIdSchema,
        nextEpisodeId: EpisodeIdSchema.optional(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  previewChannelHistoryPurge: defineContract({
    method: 'GET',
    path: '/api/channels/:channelId/history-purge',
    params: channelParam,
    request: NoRequestBodySchema,
    response: z
      .object({
        messages: z.number().int().nonnegative(),
        conversations: z.number().int().nonnegative(),
        /** Attachments that appear in the channel; ones still used elsewhere are kept. */
        attachments: z.number().int().nonnegative(),
        /** Why the history cannot be cleared right now. */
        blockedReason: z.string().min(1).optional(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  /** 「彻底清除」: deletes the channel's messages, conversations and unused attachments; keeps the channel and binding. */
  purgeChannelHistory: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/channels/:channelId/history-purge',
    params: channelParam,
    request: z.object({ expectedBoundAgentId: AgentIdSchema.nullable() }).strict(),
    response: z
      .object({
        messages: z.number().int().nonnegative(),
        conversations: z.number().int().nonnegative(),
        attachments: z.number().int().nonnegative(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  createConnection: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/connections',
    params: EmptyParamsSchema,
    request: z
      .object({
        adapterKey: NonEmptyStringSchema,
        alias: ConnectionAliasInputSchema.optional(),
        configuration: z.record(z.string(), JsonValueSchema).default({}),
        credentials: z.record(z.string(), z.string().max(16 * 1024)).default({}),
      })
      .strict(),
    response: z.object({ connectionId: ConnectionIdSchema, adapterKey: NonEmptyStringSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  startConnectionLogin: defineContract({
    method: 'POST',
    path: '/api/connection-logins',
    params: EmptyParamsSchema,
    request: z
      .object({
        adapterKey: NonEmptyStringSchema,
        alias: ConnectionAliasInputSchema.optional(),
        connectionId: ConnectionIdSchema.optional(),
      })
      .strict(),
    response: z
      .object({
        loginId: NonEmptyStringSchema,
        adapterKey: NonEmptyStringSchema,
        status: z.enum(['pending', 'scanned', 'confirmed', 'expired', 'failed', 'cancelled']),
        qrCodeUrl: NonEmptyStringSchema,
        message: z.string().optional(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  getConnectionLogin: defineContract({
    method: 'GET',
    path: '/api/connection-logins/:loginId',
    params: z.object({ loginId: NonEmptyStringSchema }).strict(),
    request: NoRequestBodySchema,
    response: z
      .object({
        loginId: NonEmptyStringSchema,
        status: z.enum(['pending', 'scanned', 'confirmed', 'expired', 'failed', 'cancelled']),
        qrCodeUrl: NonEmptyStringSchema.optional(),
        connectionId: ConnectionIdSchema.optional(),
        adapterKey: NonEmptyStringSchema,
        message: z.string().optional(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  cancelConnectionLogin: defineContract({
    method: 'DELETE',
    path: '/api/connection-logins/:loginId',
    params: z.object({ loginId: NonEmptyStringSchema }).strict(),
    request: NoRequestBodySchema,
    response: z
      .object({
        loginId: NonEmptyStringSchema,
        status: z.literal('cancelled'),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  updateConnectionAlias: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/connections/:connectionId/alias',
    params: connectionParam,
    request: z.object({ alias: z.string().trim().max(80) }).strict(),
    response: z
      .object({
        connectionId: ConnectionIdSchema,
        alias: ConnectionAliasOutputSchema.optional(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  updateConnectionActivityTriggerDefaults: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/connections/:connectionId/activity-trigger-defaults',
    params: connectionParam,
    request: z.object({ activityKeys: z.array(AdapterActivityKeySchema) }).strict(),
    response: z.object({ connectionId: ConnectionIdSchema, activityKeys: z.array(AdapterActivityKeySchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  updateConnectionConfiguration: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/connections/:connectionId/configuration',
    params: connectionParam,
    request: z
      .object({
        configuration: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
        /** Omitted keys keep their value; null explicitly clears an optional credential. */
        credentials: z.record(z.string().min(1), z.string().min(1).max(16_384).nullable()).optional(),
      })
      .strict(),
    response: z
      .object({
        connectionId: ConnectionIdSchema,
        configuration: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  deleteConnection: defineContract({
    invalidatesSnapshot: true,
    method: 'DELETE',
    path: '/api/connections/:connectionId',
    params: connectionParam,
    request: z.object({ deleteChannelData: z.boolean() }).strict(),
    response: z.object({ connectionId: ConnectionIdSchema, archived: z.boolean() }).strict(),
    error: HostApiErrorSchema,
  }),
  restoreConnection: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/connections/:connectionId/restore',
    params: connectionParam,
    request: NoRequestBodySchema,
    response: z.object({ connectionId: ConnectionIdSchema, restored: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  dshPlugins: defineContract({
    method: 'GET',
    path: '/api/dsh/plugins',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z.object({ plugins: z.array(DshPluginCatalogEntrySchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  inspectDshPluginTarball: defineContract({
    method: 'POST',
    timeoutMs: 300_000,
    path: '/api/dsh/plugin-installs/inspect-tarball',
    params: EmptyParamsSchema,
    request: BinaryUploadRequestSchema,
    encodeRequest: encodeBinaryUpload,
    response: DshPluginInstallInspectionSchema,
    error: HostApiErrorSchema,
  }),
  exportExtensionRevision: defineContract({
    method: 'GET',
    timeoutMs: 300_000,
    path: '/api/extensions/:extensionId/revisions/:revisionId/export',
    params: extensionRevisionParam,
    request: NoRequestBodySchema,
    responseFormat: 'bytes',
    response: z.instanceof(Uint8Array),
    error: HostApiErrorSchema,
  }),
  inspectDshPluginInstall: defineContract({
    timeoutMs: 300_000,
    method: 'POST',
    path: '/api/dsh/plugin-installs/inspect',
    params: EmptyParamsSchema,
    request: z.object({ spec: NonEmptyStringSchema.max(500), operationId: z.string().uuid().optional() }).strict(),
    response: DshPluginInstallInspectionSchema,
    error: HostApiErrorSchema,
  }),
  commitDshPluginInstall: defineContract({
    invalidatesSnapshot: true,
    timeoutMs: 300_000,
    method: 'POST',
    path: '/api/dsh/plugin-installs',
    params: EmptyParamsSchema,
    request: z
      .object({
        token: NonEmptyStringSchema,
        approvedBuilds: z.array(NonEmptyStringSchema).default([]),
        operationId: z.string().uuid().optional(),
      })
      .strict(),
    response: z.object({ packageId: DshPluginPackageIdSchema, operationId: z.string().uuid().optional() }).strict(),
    error: HostApiErrorSchema,
  }),
  inspectDshPluginEntryConfig: defineContract({
    method: 'POST',
    path: '/api/dsh/plugin-entries/:entryId/config/inspect',
    params: dshPluginEntryParam,
    request: NoRequestBodySchema,
    response: z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('schema'), schema: JsonValueSchema }).strict(),
      z.object({ mode: z.literal('json') }).strict(),
      z.object({ mode: z.literal('incompatible'), reason: NonEmptyStringSchema }).strict(),
    ]),
    error: HostApiErrorSchema,
  }),
  activateDshPluginEntry: defineContract({
    method: 'PUT',
    path: '/api/dsh/plugin-entries/:entryId/activation',
    params: dshPluginEntryParam,
    request: z
      .object({
        target: z.enum(['host', 'agent']),
        agentId: AgentIdSchema.optional(),
        config: JsonValueSchema,
        permissionApproval: z
          .object({ permissionDigest: z.string().regex(/^[a-f0-9]{64}$/u) })
          .strict()
          .optional(),
      })
      .strict(),
    response: z.object({ targetKey: NonEmptyStringSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  deactivateDshPluginEntry: defineContract({
    method: 'DELETE',
    path: '/api/dsh/plugin-entries/:entryId/activation',
    params: dshPluginEntryParam,
    request: z.object({ targetKey: NonEmptyStringSchema }).strict(),
    response: z.object({ disabled: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  setDshPluginImageSubmission: defineContract({
    method: 'PUT',
    path: '/api/dsh/plugin-installs/:packageId/image-submission',
    params: dshPluginPackageParam,
    request: z.object({ allowed: z.boolean() }).strict(),
    response: z.object({ allowed: z.boolean() }).strict(),
    error: HostApiErrorSchema,
  }),
  removeDshPluginPackage: defineContract({
    invalidatesSnapshot: true,
    method: 'DELETE',
    path: '/api/dsh/plugin-installs/:packageId',
    params: dshPluginPackageParam,
    request: NoRequestBodySchema,
    response: z.object({ removed: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  inspectExtensionImport: defineContract({
    timeoutMs: 300_000,
    method: 'POST',
    path: '/api/extensions/imports/inspect',
    params: EmptyParamsSchema,
    request: BinaryUploadRequestSchema,
    encodeRequest: encodeBinaryUpload,
    response: ExtensionImportInspectionSchema,
    error: HostApiErrorSchema,
  }),
  /**
   * Management-edge endpoints: they exist only when the Server is reached through its management edge (a management
   * key is set); clients tell that from the edge's CSRF cookie.
   */
  listManagementDevices: defineContract({
    method: 'GET',
    path: '/api/management/devices',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z.object({ devices: z.array(ManagementDeviceViewSchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  revokeManagementDevice: defineContract({
    method: 'DELETE',
    path: '/api/management/devices/:deviceId',
    params: z.object({ deviceId: ManagementDeviceIdSchema }).strict(),
    request: NoRequestBodySchema,
    response: z.object({ revoked: z.boolean() }).strict(),
    error: HostApiErrorSchema,
  }),
  getManagementSignIn: defineContract({
    method: 'GET',
    path: '/api/management/sign-in',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: ManagementSignInViewSchema,
    error: HostApiErrorSchema,
  }),
  /** Turning key sign-in off keeps the management key for recovery. */
  updateManagementSignIn: defineContract({
    method: 'PUT',
    path: '/api/management/sign-in',
    params: EmptyParamsSchema,
    request: z.object({ keySignIn: z.boolean() }).strict(),
    response: ManagementSignInViewSchema,
    error: HostApiErrorSchema,
  }),
  /** WebAuthn creation options (JSON form) for a new passkey at the current host name. */
  startPasskeyRegistration: defineContract({
    method: 'POST',
    path: '/api/management/passkeys/options',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z.looseObject({
      challenge: z.string(),
      rp: z.looseObject({ name: z.string(), id: z.string().optional() }),
      user: z.looseObject({ id: z.string(), name: z.string(), displayName: z.string() }),
      pubKeyCredParams: z.array(z.looseObject({ alg: z.number(), type: z.literal('public-key') })),
    }),
    error: HostApiErrorSchema,
  }),
  finishPasskeyRegistration: defineContract({
    method: 'POST',
    path: '/api/management/passkeys',
    params: EmptyParamsSchema,
    request: z
      .object({ response: z.record(z.string(), z.unknown()), label: z.string().trim().min(1).max(80) })
      .strict(),
    response: ManagementPasskeyViewSchema,
    error: HostApiErrorSchema,
  }),
  deletePasskey: defineContract({
    method: 'DELETE',
    path: '/api/management/passkeys/:passkeyId',
    params: z.object({ passkeyId: z.string().min(1).max(512) }).strict(),
    request: NoRequestBodySchema,
    response: z.object({ deleted: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  /** A code a new device scans to ask for sign-in; this device confirms afterwards. */
  createLoginInvite: defineContract({
    method: 'POST',
    path: '/api/management/login-invites',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: ManagementLoginCodeSchema,
    error: HostApiErrorSchema,
  }),
  /** A code the Android app scans to pair; used once, within five minutes, without a further confirmation. */
  createPairingCode: defineContract({
    method: 'POST',
    path: '/api/management/pairing-codes',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: ManagementPairingCodeSchema,
    error: HostApiErrorSchema,
  }),
  getLoginRequest: defineContract({
    method: 'GET',
    path: '/api/management/login-requests/:code',
    params: z.object({ code: z.string().min(1).max(16) }).strict(),
    request: NoRequestBodySchema,
    response: ManagementLoginRequestViewSchema,
    error: HostApiErrorSchema,
  }),
  decideLoginRequest: defineContract({
    method: 'POST',
    path: '/api/management/login-requests/:code/decision',
    params: z.object({ code: z.string().min(1).max(16) }).strict(),
    request: z.object({ approve: z.boolean() }).strict(),
    response: ManagementLoginRequestViewSchema,
    error: HostApiErrorSchema,
  }),
  managementLogout: defineContract({
    method: 'DELETE',
    path: '/api/management/session',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z.object({ authenticated: z.literal(false) }).strict(),
    error: HostApiErrorSchema,
  }),
  getCommunityStatus: defineContract({
    method: 'GET',
    path: '/api/community/status',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: CommunityStatusSchema,
    error: HostApiErrorSchema,
  }),
  getCommunityFeedbackSettings: defineContract({
    method: 'GET',
    path: '/api/community/feedback/settings',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: CommunityFeedbackSettingsSchema,
    error: HostApiErrorSchema,
  }),
  updateCommunityFeedbackSettings: defineContract({
    method: 'PUT',
    path: '/api/community/feedback/settings',
    params: EmptyParamsSchema,
    request: CommunityFeedbackSettingsUpdateSchema,
    response: CommunityFeedbackSettingsSchema,
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  listCommunityFeedback: defineContract({
    timeoutMs: 60_000,
    method: 'GET',
    path: '/api/community/feedback',
    params: z.object({ refresh: z.literal('1').optional() }).strict(),
    request: NoRequestBodySchema,
    response: CommunityFeedbackLocalListSchema,
    error: HostApiErrorSchema,
  }),
  getCommunityFeedback: defineContract({
    timeoutMs: 60_000,
    method: 'GET',
    path: '/api/community/feedback/items/:ref',
    params: z.object({ ref: CommunityFeedbackRefSchema }).strict(),
    request: NoRequestBodySchema,
    response: CommunityFeedbackSchema,
    error: HostApiErrorSchema,
  }),
  createCommunityFeedbackDraft: defineContract({
    method: 'POST',
    path: '/api/community/feedback/drafts',
    params: EmptyParamsSchema,
    request: CommunityFeedbackDraftInputSchema,
    response: CommunityFeedbackDraftSchema,
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  updateCommunityFeedbackDraft: defineContract({
    method: 'PUT',
    path: '/api/community/feedback/drafts/:draftId',
    params: z.object({ draftId: CommunityFeedbackDraftIdSchema }).strict(),
    request: CommunityFeedbackDraftUpdateSchema,
    response: CommunityFeedbackDraftSchema,
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  sendCommunityFeedbackDraft: defineContract({
    timeoutMs: 60_000,
    method: 'POST',
    path: '/api/community/feedback/drafts/:draftId/send',
    params: z.object({ draftId: CommunityFeedbackDraftIdSchema }).strict(),
    request: z.object({ consent: z.boolean().default(false) }).strict(),
    response: CommunityFeedbackDraftSchema,
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  discardCommunityFeedbackDraft: defineContract({
    method: 'DELETE',
    path: '/api/community/feedback/drafts/:draftId',
    params: z.object({ draftId: CommunityFeedbackDraftIdSchema }).strict(),
    request: NoRequestBodySchema,
    response: CommunityFeedbackDraftSchema,
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  previewCommunityFeedbackPayload: defineContract({
    method: 'GET',
    path: '/api/community/feedback/drafts/:draftId/preview',
    params: z.object({ draftId: CommunityFeedbackDraftIdSchema }).strict(),
    request: NoRequestBodySchema,
    response: CommunityFeedbackPayloadSchema,
    error: HostApiErrorSchema,
  }),
  getLastSentCommunityFeedbackPayload: defineContract({
    method: 'GET',
    path: '/api/community/feedback/last-sent',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: CommunityFeedbackLastPayloadSchema,
    error: HostApiErrorSchema,
  }),
  replyCommunityFeedback: defineContract({
    method: 'POST',
    path: '/api/community/feedback/items/:ref/messages',
    params: z.object({ ref: CommunityFeedbackRefSchema }).strict(),
    request: z.object({ body: z.string().trim().min(1).max(4000) }).strict(),
    response: CommunityFeedbackSchema,
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  withdrawCommunityFeedback: defineContract({
    method: 'POST',
    path: '/api/community/feedback/items/:ref/withdraw',
    params: z.object({ ref: CommunityFeedbackRefSchema }).strict(),
    request: CommunityFeedbackWithdrawSchema,
    response: CommunityFeedbackSchema,
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  reopenCommunityFeedback: defineContract({
    method: 'POST',
    path: '/api/community/feedback/items/:ref/reopen',
    params: z.object({ ref: CommunityFeedbackRefSchema }).strict(),
    request: CommunityFeedbackReopenSchema,
    response: CommunityFeedbackSchema,
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  markCommunityFeedbackAffected: defineContract({
    method: 'POST',
    path: '/api/community/feedback/items/:ref/affected',
    params: z.object({ ref: CommunityFeedbackRefSchema }).strict(),
    request: z.object({ affected: z.boolean().default(true), consent: z.boolean().default(false) }).strict(),
    response: CommunityFeedbackSchema,
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  confirmCommunityFeedbackFixed: defineContract({
    method: 'POST',
    path: '/api/community/feedback/items/:ref/confirm-fixed',
    params: z.object({ ref: CommunityFeedbackRefSchema }).strict(),
    request: z.object({}).strict(),
    response: CommunityFeedbackSchema,
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  startCommunityLogin: defineContract({
    method: 'POST',
    path: '/api/community/login',
    params: EmptyParamsSchema,
    /** 浏览器当前访问本实例使用的来源；社区授权完成后回到 `<returnOrigin>/community/callback`。 */
    request: z.object({ returnOrigin: z.string().url().max(300) }).strict(),
    response: z.object({ authorizeUrl: z.string().url() }).strict(),
    error: HostApiErrorSchema,
  }),
  communityLogout: defineContract({
    method: 'DELETE',
    path: '/api/community/login',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: CommunityStatusSchema,
    error: HostApiErrorSchema,
  }),
  listCommunityExtensions: defineContract({
    timeoutMs: 30_000,
    method: 'GET',
    path: '/api/community/extensions',
    params: z
      .object({
        query: z.string().trim().max(80).optional(),
        provides: ExtensionProvideSchema.optional(),
        /** 只列社区后台认定的官方扩展。 */
        official: z.enum(['1']).optional(),
        /** 排序方式，默认最近更新；游标只在同一种排序下有效。 */
        sort: CommunityExtensionSortSchema.optional(),
        cursor: z.string().max(200).optional(),
        /** 跳过本机缓存，重新向社区读取。 */
        refresh: z.enum(['1']).optional(),
      })
      .strict(),
    request: NoRequestBodySchema,
    response: z
      .object({ items: z.array(CommunityExtensionSummarySchema), nextCursor: z.string().nullable() })
      .extend(CommunityFreshnessSchema.shape)
      .strict(),
    error: HostApiErrorSchema,
  }),
  getCommunityExtension: defineContract({
    timeoutMs: 30_000,
    method: 'GET',
    path: '/api/community/extensions/:extensionId',
    params: z.object({ extensionId: ExtensionIdSchema, refresh: z.enum(['1']).optional() }).strict(),
    request: NoRequestBodySchema,
    response: CommunityExtensionDetailSchema.extend(CommunityFreshnessSchema.shape),
    error: HostApiErrorSchema,
  }),
  /** 下载社区发布并按包摘要校验，结果与本地文件导入的检查相同，再经 `commitExtensionImport` 确认。 */
  getCommunityEndpoint: defineContract({
    method: 'GET',
    path: '/api/community/endpoint',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: CommunityEndpointSchema,
    error: HostApiErrorSchema,
  }),
  /** 修改社区地址；`url: null` 恢复为环境变量或默认地址。非加密的局域网地址需要确认风险。 */
  updateCommunityEndpoint: defineContract({
    method: 'PUT',
    path: '/api/community/endpoint',
    params: EmptyParamsSchema,
    request: z.object({ url: z.string().max(300).nullable(), acknowledgeInsecure: z.boolean() }).strict(),
    response: CommunityEndpointSchema,
    error: HostApiErrorSchema,
  }),
  testCommunityEndpoint: defineContract({
    timeoutMs: 30_000,
    method: 'POST',
    path: '/api/community/endpoint/test',
    params: EmptyParamsSchema,
    request: z.object({ url: z.string().max(300), acknowledgeInsecure: z.boolean() }).strict(),
    response: z
      .object({
        ok: z.boolean(),
        message: z.string(),
        name: z.string().optional(),
        environment: z.enum(['production', 'staging', 'development']).optional(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  listCommunitySync: defineContract({
    timeoutMs: 60_000,
    method: 'GET',
    path: '/api/community/sync',
    /**
     * `refresh=1` always asks the community; `maxAge` (seconds) reuses the last check while it is younger than that.
     * With neither, the last check is reused whatever its age, and the community is asked only when there is none.
     */
    params: z
      .object({ refresh: z.enum(['1']).optional(), maxAge: z.coerce.number().int().nonnegative().optional() })
      .strict(),
    request: NoRequestBodySchema,
    response: CommunitySyncSchema,
    error: HostApiErrorSchema,
  }),
  listCommunityMine: defineContract({
    timeoutMs: 30_000,
    method: 'GET',
    path: '/api/community/mine',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z.object({ items: z.array(CommunityMyExtensionSchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  getCommunityReleaseReview: defineContract({
    timeoutMs: 30_000,
    method: 'GET',
    path: '/api/community/releases/:releaseId/review',
    params: z.object({ releaseId: CommunityReleaseIdSchema }).strict(),
    request: NoRequestBodySchema,
    response: CommunityReviewReportSchema,
    error: HostApiErrorSchema,
  }),
  requestCommunityReview: defineContract({
    timeoutMs: 30_000,
    method: 'POST',
    path: '/api/community/releases/:releaseId/review',
    params: z.object({ releaseId: CommunityReleaseIdSchema }).strict(),
    request: NoRequestBodySchema,
    response: z.object({ ok: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  withdrawCommunityRelease: defineContract({
    timeoutMs: 30_000,
    method: 'POST',
    path: '/api/community/releases/:releaseId/withdraw',
    params: z.object({ releaseId: CommunityReleaseIdSchema }).strict(),
    request: NoRequestBodySchema,
    response: z.object({ ok: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  importCommunityRelease: defineContract({
    timeoutMs: 120_000,
    method: 'POST',
    path: '/api/community/releases/:releaseId/import',
    params: z.object({ releaseId: CommunityReleaseIdSchema }).strict(),
    request: NoRequestBodySchema,
    response: ExtensionImportInspectionSchema,
    error: HostApiErrorSchema,
  }),
  publishToCommunity: defineContract({
    timeoutMs: 120_000,
    method: 'POST',
    path: '/api/community/publish',
    params: EmptyParamsSchema,
    request: z
      .object({
        extensionId: ExtensionIdSchema,
        revisionId: ExtensionRevisionIdSchema,
        notes: z.string().max(2000),
        /** 作者填写的条目信息；省略的字段不改动社区上已有的内容。 */
        listing: CommunityListingInputSchema.optional(),
      })
      .strict(),
    response: z
      .object({
        releaseId: CommunityReleaseIdSchema,
        releaseNumber: z.number().int().positive(),
        reviewStatus: CommunityReviewStatusSchema,
        pageUrl: z.string().url(),
        reportUrl: z.string().url(),
        findings: z.array(z.object({ severity: z.string(), title: z.string() }).strict()),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  listCommunityPersonas: defineContract({
    timeoutMs: 30_000,
    method: 'GET',
    path: '/api/community/personas',
    params: z
      .object({
        query: z.string().trim().min(1).max(200).optional(),
        tag: z.string().trim().min(1).max(40).optional(),
        official: z.literal('1').optional(),
        cursor: z.string().min(1).max(500).optional(),
        /** 跳过本机缓存，重新向社区读取。 */
        refresh: z.enum(['1']).optional(),
      })
      .strict(),
    request: NoRequestBodySchema,
    response: z
      .object({ items: z.array(CommunityPersonaSummarySchema), nextCursor: z.string().nullable() })
      .extend(CommunityFreshnessSchema.shape)
      .strict(),
    error: HostApiErrorSchema,
  }),
  getCommunityPersona: defineContract({
    timeoutMs: 30_000,
    method: 'GET',
    path: '/api/community/personas/:personaId',
    params: z.object({ personaId: CommunityPersonaIdSchema, refresh: z.enum(['1']).optional() }).strict(),
    request: NoRequestBodySchema,
    response: CommunityPersonaDetailSchema.extend(CommunityFreshnessSchema.shape),
    error: HostApiErrorSchema,
  }),
  /**
   * 把社区人设装进本机：新建一个智能体，或为现有智能体保存一次只换设定（及可选名称）的新配置。头像下载后作为
   * 智能体头像；下载失败不影响安装。`expectedRevisionId` 是用户看过的修订，社区已更新时拒绝，避免装入未看过的内容。
   */
  installCommunityPersona: defineContract({
    invalidatesSnapshot: true,
    timeoutMs: 60_000,
    method: 'POST',
    path: '/api/community/personas/:personaId/install',
    params: z.object({ personaId: CommunityPersonaIdSchema }).strict(),
    request: z.discriminatedUnion('target', [
      z
        .object({
          target: z.literal('new'),
          expectedRevisionId: CommunityPersonaRevisionIdSchema,
          displayName: z.string().trim().min(1).max(80),
          model: AgentModelSchema,
          useAvatar: z.boolean(),
        })
        .strict(),
      z
        .object({
          target: z.literal('replace'),
          expectedRevisionId: CommunityPersonaRevisionIdSchema,
          agentId: AgentIdSchema,
          expectedCurrentRevisionId: AgentRevisionIdSchema,
          /** 同时改名；省略时保留原名称。 */
          displayName: z.string().trim().min(1).max(80).optional(),
          useAvatar: z.boolean(),
        })
        .strict(),
    ]),
    response: z
      .object({
        agentId: AgentIdSchema,
        channelId: ChannelIdSchema.nullable(),
        currentRevisionId: AgentRevisionIdSchema,
        avatar: z.enum(['applied', 'none', 'failed']),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  listCommunityMyPersonas: defineContract({
    timeoutMs: 30_000,
    method: 'GET',
    path: '/api/community/mine/personas',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: CommunityMyPersonasSchema,
    error: HostApiErrorSchema,
  }),
  /** 把智能体的设定分享到社区；带 `personaId` 时更新自己已发布的人设（生成新修订并重新审查）。 */
  publishCommunityPersona: defineContract({
    timeoutMs: 60_000,
    method: 'POST',
    path: '/api/community/personas/publish',
    params: EmptyParamsSchema,
    request: z
      .object({
        agentId: AgentIdSchema,
        personaId: CommunityPersonaIdSchema.optional(),
        name: z.string().trim().min(1).max(80),
        summary: z.string().trim().min(1).max(200),
        description: z.string().max(20_000),
        tags: z.array(z.string().trim().min(1).max(40)).max(16),
        persona: z.string().trim().min(1).max(COMMUNITY_PERSONA_MAX_LENGTH),
        notes: z.string().max(2000).optional(),
        /** 页面缩放后的头像（Base64）；省略时不上传头像，更新时保留社区上的原头像。 */
        avatar: z
          .object({
            mediaType: z.enum(COMMUNITY_PERSONA_AVATAR_TYPES),
            base64: z
              .string()
              .min(1)
              .max(Math.ceil((512 * 1024 * 4) / 3) + 4),
          })
          .strict()
          .optional(),
      })
      .strict(),
    response: CommunityMyPersonaSchema,
    error: HostApiErrorSchema,
  }),
  testMcpServer: defineContract({
    timeoutMs: 30_000,
    method: 'POST',
    path: '/api/mcp-servers/test',
    params: EmptyParamsSchema,
    request: z.object({ server: McpServerFormSchema }).strict(),
    response: z
      .object({
        ok: z.boolean(),
        message: z.string(),
        serverName: z.string().optional(),
        tools: z.array(z.object({ name: z.string(), description: z.string().optional() }).strict()),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  createMcpExtension: defineContract({
    invalidatesSnapshot: true,
    timeoutMs: 120_000,
    method: 'POST',
    path: '/api/mcp-servers',
    params: EmptyParamsSchema,
    request: z
      .object({
        displayName: z.string().trim().min(1).max(80),
        description: z.string().trim().max(500).default(''),
        server: McpServerFormSchema,
      })
      .strict(),
    response: z
      .object({
        extensionId: ExtensionIdSchema,
        revisionId: ExtensionRevisionIdSchema,
        /** Credential config fields created for the form's secret rows, by row name. */
        secretFields: z.array(z.object({ key: z.string(), name: z.string() }).strict()),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  commitExtensionImport: defineContract({
    invalidatesSnapshot: true,
    timeoutMs: 300_000,
    method: 'POST',
    path: '/api/extensions/imports/:token/commit',
    params: z.object({ token: NonEmptyStringSchema }).strict(),
    request: z.object({ localSlug: z.string().trim().min(3).max(64).optional() }).strict(),
    response: z
      .object({ extensionId: ExtensionIdSchema, revisionId: ExtensionRevisionIdSchema, idempotent: z.boolean() })
      .strict(),
    error: HostApiErrorSchema,
  }),
  dshSettings: defineContract({
    method: 'GET',
    path: '/api/dsh/settings',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z.object({ namespaces: z.array(DshSettingsNamespaceSchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  dshSettingsMutate: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/dsh/settings/:namespace/mutate',
    params: dshSettingsParam,
    request: DshSettingsMutationRequestSchema,
    response: DshSettingsNamespaceSchema,
    error: HostApiErrorSchema,
  }),
  dshCredentialsDescribe: defineContract({
    method: 'POST',
    path: '/api/dsh/credentials/describe',
    params: EmptyParamsSchema,
    request: z.object({ refs: z.array(DshCredentialRefSchema).max(64) }).strict(),
    response: z.object({ credentials: z.record(z.string(), DshCredentialViewSchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  dshCredentialSet: defineContract({
    invalidatesSnapshot: true,
    method: 'PUT',
    path: '/api/dsh/credentials/:ref',
    params: dshCredentialParam,
    request: z
      .object({
        value: z
          .string()
          .min(1)
          .max(64 * 1024),
      })
      .strict(),
    response: DshCredentialViewSchema,
    error: HostApiErrorSchema,
  }),
  dshCredentialUnset: defineContract({
    invalidatesSnapshot: true,
    method: 'DELETE',
    path: '/api/dsh/credentials/:ref',
    params: dshCredentialParam,
    request: NoRequestBodySchema,
    response: DshCredentialViewSchema,
    error: HostApiErrorSchema,
  }),
  llmProviders: defineContract({
    method: 'GET',
    path: '/api/llm/providers',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: LlmProviderSettingsSchema,
    error: HostApiErrorSchema,
  }),
  llmSubscriptionStatus: defineContract({
    method: 'GET',
    path: '/api/llm/subscriptions/:provider',
    params: llmProviderParam,
    request: NoRequestBodySchema,
    response: SubscriptionStatusSchema,
    error: HostApiErrorSchema,
  }),
  llmSubscriptionAction: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/llm/subscriptions/:provider',
    params: llmProviderParam,
    request: z.discriminatedUnion('action', [
      z.object({ action: z.literal('use-subscription'), expectedRevision: z.number().int().nonnegative() }).strict(),
      z.object({ action: z.enum(['login', 'cancel']) }).strict(),
      z.object({ action: z.literal('answer'), promptId: NonEmptyStringSchema, value: z.string().max(4096) }).strict(),
      z.object({ action: z.enum(['activate', 'remove']), accountId: NonEmptyStringSchema }).strict(),
      z
        .object({ action: z.literal('rename'), accountId: NonEmptyStringSchema, label: z.string().min(1).max(80) })
        .strict(),
    ]),
    response: z.object({ status: SubscriptionStatusSchema, revocationConfirmed: z.boolean().optional() }).strict(),
    error: HostApiErrorSchema,
  }),
  llmDiscoverModels: defineContract({
    method: 'POST',
    path: '/api/llm/discover-models',
    params: EmptyParamsSchema,
    request: z
      .object({
        provider: NonEmptyStringSchema.optional(),
        settingsNs: NonEmptyStringSchema.optional(),
        baseURL: z.url().optional(),
        api: NonEmptyStringSchema.optional(),
        apiKey: z
          .string()
          .min(1)
          .max(64 * 1024)
          .optional(),
      })
      .strict(),
    response: z.object({ models: z.array(LlmDiscoveredModelSchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  llmTestProvider: defineContract({
    method: 'POST',
    path: '/api/llm/test-provider',
    params: EmptyParamsSchema,
    request: z
      .object({
        provider: NonEmptyStringSchema,
        model: NonEmptyStringSchema,
        settingsNs: NonEmptyStringSchema.optional(),
        apiKey: z
          .string()
          .min(1)
          .max(64 * 1024)
          .optional(),
        baseURL: z.url().optional(),
        api: NonEmptyStringSchema.optional(),
        models: z.array(LlmDiscoveredModelSchema).optional(),
      })
      .strict(),
    response: z.object({ provider: NonEmptyStringSchema, model: NonEmptyStringSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  llmProviderRemovalImpact: defineContract({
    method: 'GET',
    path: '/api/llm/providers/:provider/removal-impact',
    params: llmProviderParam,
    request: NoRequestBodySchema,
    response: z
      .object({
        provider: NonEmptyStringSchema,
        displayName: NonEmptyStringSchema,
        declared: z.boolean(),
        expectedRevision: z.number().int().nonnegative(),
        models: z.array(NonEmptyStringSchema),
        blockedReason: z.string(),
        references: z.array(
          z
            .object({
              agentId: AgentIdSchema,
              displayName: NonEmptyStringSchema,
              model: NonEmptyStringSchema,
              role: z.enum(['primary', 'vision']),
              scope: z.enum(['configuration', 'context']),
              channelId: ChannelIdSchema.optional(),
              channelName: z.string().optional(),
              episodeStatus: z.enum(['opening', 'active']).optional(),
            })
            .strict(),
        ),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  llmRemoveProvider: defineContract({
    invalidatesSnapshot: true,
    method: 'DELETE',
    path: '/api/llm/providers/:provider',
    params: llmProviderParam,
    request: z.object({ expectedRevision: z.number().int().nonnegative() }).strict(),
    response: LlmProviderSettingsSchema,
    error: HostApiErrorSchema,
  }),
  llmRestoreProviderModels: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/llm/providers/:provider/restore-models',
    params: llmProviderParam,
    request: z.object({ expectedRevision: z.number().int().nonnegative() }).strict(),
    response: LlmProviderSettingsSchema,
    error: HostApiErrorSchema,
  }),
  llmSaveProvider: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/llm/providers/:provider',
    params: llmProviderParam,
    request: z
      .object({
        expectedRevision: z.number().int().nonnegative(),
        apiKey: z
          .string()
          .min(1)
          .max(64 * 1024)
          .optional(),
        displayName: z.string().trim().min(1).max(120).optional(),
        baseURL: z.url().optional(),
        api: NonEmptyStringSchema.optional(),
        models: z.array(LlmDiscoveredModelSchema).optional(),
      })
      .strict(),
    response: LlmProviderSettingsSchema,
    error: HostApiErrorSchema,
  }),
  testConnection: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/connections/:connectionId/test',
    params: connectionParam,
    request: z.object({ direction: z.enum(['send', 'receive']), channelId: ChannelIdSchema.optional() }).strict(),
    response: ConnectionTestResultSchema,
    error: HostApiErrorSchema,
  }),
  dynamicInventory: defineContract({
    method: 'POST',
    path: '/api/dynamic/:agentId/inventory',
    params: agentParam,
    request: z.object({ episodeId: EpisodeIdSchema }).strict(),
    response: z.object({ rows: z.array(DynamicInventoryRowSchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  dynamicApprove: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/dynamic/:agentId/approve',
    params: agentParam,
    request: z
      .object({ episodeId: EpisodeIdSchema, requestId: DynamicIdSchema, pluginRunId: DynamicIdSchema.optional() })
      .strict(),
    response: z.object({ accepted: z.boolean() }).strict(),
    error: HostApiErrorSchema,
  }),
  dynamicDecline: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/dynamic/:agentId/decline',
    params: agentParam,
    request: z
      .object({
        episodeId: EpisodeIdSchema,
        requestId: DynamicIdSchema,
        pluginRunId: DynamicIdSchema.optional(),
        /**
         * Why the run did not go ahead: the user declined it, or the page could not start one of its halves. A failed
         * half is settled as a failed attempt (its Host is retracted and the agent hears about it), not as a decline.
         */
        reason: z.enum(['rejected', 'host-half-failed', 'client-half-failed']).optional(),
        startedHere: z.boolean().optional(),
        message: z.string().max(4000).optional(),
        stack: z.string().max(16000).optional(),
      })
      .strict(),
    response: z.object({ accepted: z.boolean() }).strict(),
    error: HostApiErrorSchema,
  }),
  dynamicInvoke: defineContract({
    method: 'POST',
    path: '/api/dynamic/:agentId/invoke',
    params: agentParam,
    request: z
      .object({
        episodeId: EpisodeIdSchema,
        pluginId: DynamicIdSchema,
        pluginRunId: DynamicIdSchema,
        method: NonEmptyStringSchema,
        args: JsonValueSchema.optional(),
      })
      .strict(),
    response: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), value: JsonValueSchema }).strict(),
      z.object({ ok: z.literal(false), message: z.string() }).strict(),
    ]),
    error: HostApiErrorSchema,
  }),
  dynamicRunHostHalf: defineContract({
    method: 'POST',
    path: '/api/dynamic/:agentId/run-host-half',
    params: agentParam,
    request: z
      .object({
        episodeId: EpisodeIdSchema,
        pluginId: DynamicIdSchema,
        packageId: DynamicIdSchema,
        mode: z.enum(['run', 'update']),
        requestId: DynamicIdSchema.nullable().optional(),
        approveFutureVersions: z.boolean().default(false),
      })
      .strict(),
    response: z.discriminatedUnion('ok', [
      z
        .object({
          ok: z.literal(true),
          pluginId: DynamicIdSchema,
          packageId: DynamicIdSchema,
          pluginRunId: DynamicIdSchema,
          waitingFor: z.array(z.string()),
          startedHere: z.boolean(),
        })
        .strict(),
      DynamicErrorDetailsSchema.extend({ ok: z.literal(false) }),
    ]),
    error: HostApiErrorSchema,
  }),
  dynamicSettleUserRun: defineContract({
    method: 'POST',
    path: '/api/dynamic/:agentId/settle-user-run',
    params: agentParam,
    request: z
      .object({ episodeId: EpisodeIdSchema, pluginId: DynamicIdSchema, resolution: DynamicRunResolutionSchema })
      .strict(),
    response: DynamicRunResponseSchema,
    error: HostApiErrorSchema,
  }),
  dynamicGetClientCode: defineContract({
    method: 'POST',
    path: '/api/dynamic/:agentId/get-client-code',
    params: agentParam,
    request: z.object({ episodeId: EpisodeIdSchema, pluginId: DynamicIdSchema, pluginRunId: DynamicIdSchema }).strict(),
    response: z
      .object({
        code: z.string(),
        name: z.string(),
        pluginId: DynamicIdSchema,
        packageId: DynamicIdSchema,
        pluginRunId: DynamicIdSchema,
        /** What the candidate declared; preview data hooks enforce exactly what the saved Revision will. */
        permissions: HostUiPermissionDeclarationSchema.default({ permissions: [], networkOrigins: [] }),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  dynamicReportRenderFailure: defineContract({
    method: 'POST',
    path: '/api/dynamic/:agentId/report-render-failure',
    params: agentParam,
    request: z
      .object({
        episodeId: EpisodeIdSchema,
        pluginId: DynamicIdSchema,
        pluginRunId: DynamicIdSchema,
        failure: DynamicRenderFailureSchema,
      })
      .strict(),
    response: z.object({ ok: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  dynamicReportGuardFailure: defineContract({
    method: 'POST',
    path: '/api/dynamic/:agentId/report-guard-failure',
    params: agentParam,
    request: z
      .object({
        episodeId: EpisodeIdSchema,
        pluginId: DynamicIdSchema,
        pluginRunId: DynamicIdSchema,
        message: z.string().min(1).max(4096),
        stack: z
          .string()
          .max(16 * 1024)
          .optional(),
        /** `client-slot`: the Client registered nothing NekroNXT can show, and the page already took it down. */
        phase: z.enum(['client-slot']).optional(),
      })
      .strict(),
    response: z.object({ ok: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  dynamicReportClientVerification: defineContract({
    method: 'POST',
    path: '/api/dynamic/:agentId/report-client-verification',
    params: agentParam,
    request: z
      .object({
        episodeId: EpisodeIdSchema,
        pluginId: DynamicIdSchema,
        packageId: DynamicIdSchema,
        pluginRunId: DynamicIdSchema,
        renderedPanels: z.array(PanelContributionSchema).max(16).default([]),
        renderedToolViews: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
        renderedMessageRenderers: z.array(RichKindSchema).max(32).default([]),
        renderedPages: z.array(HostPageContributionSchema).max(8).default([]),
        usedUiComponents: z
          .array(HostUiKitComponentNameSchema)
          .max(HostUiKitComponentNameSchema.options.length)
          .default([]),
        pageGeometry: z.array(HostUiPageGeometryEvidenceSchema).max(8).default([]),
        navigationEntries: z.array(z.string().trim().min(1).max(64)).max(8).default([]),
      })
      .strict()
      .refine(
        (value) =>
          value.renderedPanels.length > 0 ||
          value.renderedToolViews.length > 0 ||
          value.renderedMessageRenderers.length > 0 ||
          value.renderedPages.length > 0,
        {
          message: '动态 Client 必须真实渲染至少一个面板、工具视图、富消息渲染器或页面。',
        },
      ),
    response: z.object({ ok: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  saveExtensionFromDynamic: defineContract({
    invalidatesSnapshot: true,
    timeoutMs: 300_000,
    method: 'POST',
    path: '/api/extensions/save-from-dynamic',
    params: EmptyParamsSchema,
    request: z
      .object({
        taskId: AuthoringTaskIdSchema,
        /** The candidate the user saw; saving refuses when a newer one appeared since. */
        attemptId: AuthoringAttemptIdSchema,
        displayName: z.string().trim().min(1).max(80),
        slug: z
          .string()
          .trim()
          .regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/u),
        description: z.string().max(500).default(''),
        targetExtensionId: ExtensionIdSchema.optional(),
      })
      .strict(),
    response: z
      .object({
        extensionId: ExtensionIdSchema,
        revisionId: ExtensionRevisionIdSchema,
        activation: z.literal('inactive'),
        installation: z.literal('uninstalled').optional(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  extensionClientCall: defineContract({
    method: 'POST',
    path: '/api/extensions/:extensionId/revisions/:revisionId/call',
    params: extensionRevisionParam,
    /**
     * A panel's call to its extension's host instance. The Host checks the anchor (the agent has the extension
     * enabled; the channel or connection exists) and hands the extension the resolved caller.
     */
    request: z
      .object({
        /** Absent: the call comes from the extension itself, like a page call. */
        anchor: z.object({ kind: ExtensionPanelAnchorSchema, id: NonEmptyStringSchema }).strict().optional(),
        /** The agent the panel is shown for; must be the responding agent of an anchored channel. */
        agentId: AgentIdSchema.optional(),
        method: NonEmptyStringSchema,
        input: JsonValueSchema.optional(),
      })
      .strict(),
    response: z.object({ value: JsonValueSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  extensionClientDiagnostic: defineContract({
    method: 'POST',
    path: '/api/extensions/:extensionId/revisions/:revisionId/client-diagnostic',
    params: extensionRevisionParam,
    request: z
      .object({
        agentId: AgentIdSchema,
        status: z.enum(['loaded', 'failed']),
        message: z.string().max(4096).optional(),
      })
      .strict(),
    response: z.object({ accepted: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  hostExtensionClientDiagnostic: defineContract({
    method: 'POST',
    path: '/api/extensions/:extensionId/revisions/:revisionId/host-client-diagnostic',
    params: extensionRevisionParam,
    request: z.object({ status: z.enum(['loaded', 'failed']), message: z.string().max(4096).optional() }).strict(),
    response: z.object({ accepted: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  activateExtension: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/agents/:agentId/extensions/:extensionId/activation',
    params: agentExtensionParam,
    request: z
      .object({
        revisionId: ExtensionRevisionIdSchema,
        /** Approval of the agent-layer capabilities. */
        permissionApproval: PermissionApprovalSchema.optional(),
        /** Approval of the host layer when enabling also installs or switches the extension on this machine. */
        hostPermissionApproval: PermissionApprovalSchema.optional(),
      })
      .strict(),
    /**
     * The committed Activation, or — while the agent is still replying — `pending` with the accepted request; it then
     * takes effect at the agent's next safe gap and its progress appears in the snapshot's `activationTransitions`.
     */
    response: z
      .object({
        activation: z
          .object({
            agentId: AgentIdSchema,
            extensionId: ExtensionIdSchema,
            extensionRevisionId: ExtensionRevisionIdSchema,
            config: JsonValueSchema,
            configuredSecrets: z.array(z.string()).optional(),
            boundCredentials: BoundCredentialsSchema.optional(),
            activatedAt: z.number().int().safe().nonnegative(),
          })
          .strict()
          .optional(),
        pending: ExtensionActivationTransitionSchema.optional(),
      })
      .strict()
      .refine((value) => (value.activation === undefined) !== (value.pending === undefined), '启用结果必须二选一。'),
    error: HostApiErrorSchema,
  }),
  deactivateExtension: defineContract({
    invalidatesSnapshot: true,
    method: 'DELETE',
    path: '/api/agents/:agentId/extensions/:extensionId/activation',
    params: agentExtensionParam,
    request: NoRequestBodySchema,
    /** `pending` is present when the agent is still replying; the Activation is removed at its next safe gap. */
    response: z.object({ disabled: z.literal(true), pending: ExtensionActivationTransitionSchema.optional() }).strict(),
    error: HostApiErrorSchema,
  }),
  putAgentOutboundOrder: defineContract({
    invalidatesSnapshot: true,
    method: 'PUT',
    path: '/api/agents/:agentId/outbound-order',
    params: agentParam,
    /** Every enabled extension that processes the agent's messages before sending, in the new order. */
    request: z.object({ extensionIds: z.array(ExtensionIdSchema).max(64) }).strict(),
    response: z.object({ extensionIds: z.array(ExtensionIdSchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  updateExtensionActivationConfig: defineContract({
    invalidatesSnapshot: true,
    method: 'PUT',
    path: '/api/agents/:agentId/extensions/:extensionId/activation/config',
    params: agentExtensionParam,
    request: z
      .object({
        config: JsonValueSchema,
        /** Write-only credential drafts keyed by secret field; an absent or empty draft keeps the stored one. */
        secrets: z.record(z.string(), z.string().max(8192)).optional(),
        /** Secret fields to bind to named credentials instead of a typed value; a field takes one or the other. */
        credentialBindings: CredentialBindingsRequestSchema.optional(),
      })
      .strict(),
    response: z
      .object({
        config: JsonValueSchema,
        configuredSecrets: z.array(z.string()).optional(),
        boundCredentials: BoundCredentialsSchema.optional(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  updateHostExtensionConfig: defineContract({
    invalidatesSnapshot: true,
    timeoutMs: 300_000,
    method: 'PUT',
    path: '/api/extensions/:extensionId/installation/config',
    params: extensionParam,
    request: z
      .object({
        config: JsonValueSchema,
        /** Write-only credential drafts keyed by secret field; an absent or empty draft keeps the stored one. */
        secrets: z.record(z.string(), z.string().max(8192)).optional(),
        /** Secret fields to bind to named credentials instead of a typed value; a field takes one or the other. */
        credentialBindings: CredentialBindingsRequestSchema.optional(),
      })
      .strict(),
    response: z
      .object({
        config: JsonValueSchema,
        configuredSecrets: z.array(z.string()).optional(),
        boundCredentials: BoundCredentialsSchema.optional(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  /** Configuration history of one extension, newest first: the host layer and every agent's configuration. */
  getExtensionConfigVersions: defineContract({
    method: 'GET',
    path: '/api/extensions/:extensionId/config-versions',
    params: extensionParam,
    request: NoRequestBodySchema,
    response: z.object({ versions: z.array(ExtensionConfigVersionSchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  /** Writes an earlier configuration again as a new version of the same layer (and agent). */
  revertExtensionConfig: defineContract({
    invalidatesSnapshot: true,
    timeoutMs: 300_000,
    method: 'POST',
    path: '/api/extensions/:extensionId/config-versions/:versionId/revert',
    params: extensionConfigVersionParam,
    request: z.object({ reason: z.string().trim().max(500).optional() }).strict(),
    response: z.object({ version: ExtensionConfigVersionSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  installHostExtension: defineContract({
    invalidatesSnapshot: true,
    timeoutMs: 300_000,
    method: 'PUT',
    path: '/api/extensions/:extensionId/installation',
    params: extensionParam,
    request: z
      .object({
        revisionId: ExtensionRevisionIdSchema,
        /** Approval of the host layer (browser permissions and `permissions.host`). */
        permissionApproval: PermissionApprovalSchema.optional(),
        /** Approval of expanded agent-layer capabilities for the agents that move to this Revision. */
        agentPermissionApproval: PermissionApprovalSchema.optional(),
        /** Data copy to put back first, when the target Revision only reads an older data version. */
        restoreDataSnapshotId: z.string().min(1).max(80).optional(),
      })
      .strict(),
    /**
     * The committed installation, or — while an agent using the extension is still replying — `pending`; the switch
     * then happens at their next safe gap (waiting at most ten minutes) and its progress appears in the snapshot's
     * `installTransition`.
     */
    response: z
      .object({
        installation: z
          .object({
            extensionId: ExtensionIdSchema,
            extensionRevisionId: ExtensionRevisionIdSchema,
            installedAt: z.number().int().safe().nonnegative(),
            config: JsonValueSchema,
          })
          .strict()
          .optional(),
        pending: ExtensionInstallTransitionSchema.optional(),
      })
      .strict()
      .refine((value) => (value.installation === undefined) !== (value.pending === undefined), '安装结果必须二选一。'),
    error: HostApiErrorSchema,
  }),
  uninstallHostExtension: defineContract({
    invalidatesSnapshot: true,
    timeoutMs: 300_000,
    method: 'DELETE',
    path: '/api/extensions/:extensionId/installation',
    params: extensionParam,
    request: NoRequestBodySchema,
    response: z.object({ uninstalled: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  updateHostUiPagePreferences: defineContract({
    invalidatesSnapshot: true,
    method: 'PUT',
    path: '/api/host-ui/page-preferences',
    params: EmptyParamsSchema,
    request: z
      .object({
        expectedRevision: z.number().int().nonnegative(),
        entries: z.array(z.object({ pageInstanceId: HostUiPageInstanceIdSchema, visible: z.boolean() }).strict()),
      })
      .strict(),
    response: z.object({ revision: z.number().int().positive() }).strict(),
    error: HostApiErrorSchema,
  }),
  callHostUiPage: defineContract({
    method: 'POST',
    path: '/api/host-ui/pages/:pageInstanceId/call',
    params: z.object({ pageInstanceId: HostUiPageInstanceIdSchema }).strict(),
    request: z.object({ method: NonEmptyStringSchema, input: JsonValueSchema.default({}) }).strict(),
    response: z.object({ value: JsonValueSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  reportHostUiPageDiagnostic: defineContract({
    method: 'POST',
    path: '/api/host-ui/pages/:pageInstanceId/diagnostic',
    params: z.object({ pageInstanceId: HostUiPageInstanceIdSchema }).strict(),
    request: z
      .object({
        status: z.enum(['ready', 'load-failed', 'navigation-failed', 'rpc-failed']),
        message: z.string().max(2000).optional(),
      })
      .strict(),
    response: z.object({ recorded: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  markChannelRead: defineContract({
    method: 'POST',
    path: '/api/channels/:channelId/read',
    params: channelParam,
    request: z
      .object({
        /** Defaults to the newest inbound fact visible now. */
        upTo: z
          .object({ occurredAt: z.number().int().safe().nonnegative(), sourceId: ChannelEventIdSchema })
          .strict()
          .optional(),
      })
      .strict(),
    response: z.object({ channelId: ChannelIdSchema, activity: ChannelActivitySummarySchema }).strict(),
    error: HostApiErrorSchema,
  }),
  listAttention: defineContract({
    method: 'GET',
    path: '/api/attention',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: AttentionListSchema,
    error: HostApiErrorSchema,
  }),
  dismissAttention: defineContract({
    method: 'POST',
    path: '/api/attention/:attentionId/dismiss',
    params: z.object({ attentionId: z.string().min(1).max(200) }).strict(),
    request: NoRequestBodySchema,
    response: z.object({ dismissed: z.literal(true), revision: z.string().min(1) }).strict(),
    error: HostApiErrorSchema,
  }),
  dismissAttentionBatch: defineContract({
    method: 'POST',
    path: '/api/attention/dismiss',
    params: EmptyParamsSchema,
    request: z
      .object({
        ids: z.array(z.string().min(1).max(200)).max(200),
        /** Causes to keep quiet until they recover; new items of these causes are not shown meanwhile. */
        causes: z.array(z.string().min(1).max(200)).max(200),
      })
      .strict(),
    response: z.object({ dismissed: z.literal(true), revision: z.string().min(1) }).strict(),
    error: HostApiErrorSchema,
  }),
  getChannelPending: defineContract({
    method: 'GET',
    path: '/api/channels/:channelId/pending',
    params: channelParam,
    request: NoRequestBodySchema,
    response: ChannelPendingContextSchema,
    error: HostApiErrorSchema,
  }),
  stopChannelTask: defineContract({
    method: 'POST',
    path: '/api/channels/:channelId/stop',
    params: channelParam,
    request: z.object({ expectedEpisodeId: EpisodeIdSchema.optional() }).strict(),
    response: z
      .object({
        result: z.enum(['stopped', 'idle']),
        episodeId: EpisodeIdSchema.optional(),
        /** Admitted messages that were not yet consumed and remain queued for the next turn. */
        retainedPending: z.number().int().nonnegative(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  setChannelPaused: defineContract({
    method: 'POST',
    path: '/api/channels/:channelId/pause',
    params: channelParam,
    request: z.object({ paused: z.boolean() }).strict(),
    response: z.object({ paused: z.boolean(), changed: z.boolean(), stopped: z.boolean() }).strict(),
    error: HostApiErrorSchema,
    invalidatesSnapshot: true,
  }),
  resolveOutbound: defineContract({
    method: 'POST',
    path: '/api/outbound/:outboundId/resolve',
    params: z.object({ outboundId: OutboundIntentIdSchema }).strict(),
    request: z.object({ action: z.enum(['retry', 'confirm-delivered']) }).strict(),
    response: z
      .object({
        outboundId: OutboundIntentIdSchema,
        action: z.enum(['retry', 'confirm-delivered']),
        deliveryState: z.enum(['planned', 'sending', 'sent', 'partially-sent', 'failed', 'unknown']),
        resolvedAt: z.number().int().safe().nonnegative(),
      })
      .strict(),
    error: HostApiErrorSchema,
  }),
  getChannelActivity: defineContract({
    method: 'GET',
    path: '/api/activity',
    params: ActivityQuerySchema,
    request: NoRequestBodySchema,
    response: ChannelActivitySeriesSchema,
    error: HostApiErrorSchema,
  }),
  listAgentRevisions: defineContract({
    method: 'GET',
    path: '/api/agents/:agentId/revisions',
    params: agentParam,
    request: NoRequestBodySchema,
    response: AgentRevisionHistorySchema,
    error: HostApiErrorSchema,
  }),
  restoreAgentRevision: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/agents/:agentId/revisions/:revisionId/restore',
    params: agentRevisionParam,
    request: z.object({ expectedCurrentRevisionId: AgentRevisionIdSchema }).strict(),
    response: z.object({ currentRevisionId: AgentRevisionIdSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  updateAgentAppearance: defineContract({
    invalidatesSnapshot: true,
    method: 'PATCH',
    path: '/api/agents/:agentId/appearance',
    params: agentParam,
    request: z
      .object({
        hue: z.number().int().min(0).max(359).nullable().optional(),
        /** `null` removes the avatar; uploading uses `uploadAgentAvatar`. */
        avatarAssetId: z.null().optional(),
      })
      .strict(),
    response: z.object({ agentId: AgentIdSchema, appearance: AgentAppearanceSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  uploadAgentAvatar: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/agents/:agentId/avatar',
    params: agentParam,
    request: BinaryUploadRequestSchema,
    encodeRequest: encodeBinaryUpload,
    response: z.object({ agentId: AgentIdSchema, appearance: AgentAppearanceSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  deleteLocalExtension: defineContract({
    invalidatesSnapshot: true,
    method: 'DELETE',
    path: '/api/extensions/:extensionId',
    params: extensionParam,
    request: NoRequestBodySchema,
    response: z.object({ deleted: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  getExtensionLineage: defineContract({
    method: 'GET',
    path: '/api/extensions/:extensionId/lineage',
    params: extensionParam,
    request: NoRequestBodySchema,
    response: ExtensionLineageSchema,
    error: HostApiErrorSchema,
  }),
  setExtensionRevisionKept: defineContract({
    method: 'POST',
    path: '/api/extensions/:extensionId/revisions/:revisionId/keep',
    params: z.object({ extensionId: ExtensionIdSchema, revisionId: ExtensionRevisionIdSchema }).strict(),
    request: z.object({ kept: z.boolean() }).strict(),
    response: z.object({ kept: z.boolean() }).strict(),
    error: HostApiErrorSchema,
  }),
  deleteExtensionRevisions: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/extensions/:extensionId/revisions/delete',
    params: extensionParam,
    request: z.object({ revisionIds: z.array(ExtensionRevisionIdSchema).min(1).max(200) }).strict(),
    response: z.object({ deleted: z.number().int().nonnegative() }).strict(),
    error: HostApiErrorSchema,
  }),
  branchExtension: defineContract({
    invalidatesSnapshot: true,
    timeoutMs: 300_000,
    method: 'POST',
    path: '/api/extensions/:extensionId/branch',
    params: extensionParam,
    request: z
      .object({
        revisionId: ExtensionRevisionIdSchema,
        name: z.string().trim().min(1).max(80),
        slug: z
          .string()
          .trim()
          .regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/u)
          .optional(),
        copyData: z.boolean(),
      })
      .strict(),
    response: z.object({ extensionId: ExtensionIdSchema, revisionId: ExtensionRevisionIdSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  updateExtensionInfo: defineContract({
    invalidatesSnapshot: true,
    method: 'PUT',
    path: '/api/extensions/:extensionId/info',
    params: extensionParam,
    request: z
      .object({
        name: z.string().trim().min(1).max(80),
        description: z.string().trim().max(500),
      })
      .strict(),
    response: z.object({ message: z.string() }).strict(),
    error: HostApiErrorSchema,
  }),
  rollbackExtension: defineContract({
    invalidatesSnapshot: true,
    timeoutMs: 300_000,
    method: 'POST',
    path: '/api/extensions/:extensionId/revert',
    params: extensionParam,
    request: NoRequestBodySchema,
    response: z.object({ message: z.string() }).strict(),
    error: HostApiErrorSchema,
  }),
  getExtensionData: defineContract({
    method: 'GET',
    path: '/api/extensions/:extensionId/data',
    params: extensionParam,
    request: NoRequestBodySchema,
    response: ExtensionDataStateSchema,
    error: HostApiErrorSchema,
  }),
  previewExtensionDataMigration: defineContract({
    timeoutMs: 60_000,
    method: 'POST',
    path: '/api/extensions/:extensionId/data/preview',
    params: extensionParam,
    request: ExtensionDataMigrationInputSchema,
    response: ExtensionDataPreviewSchema,
    error: HostApiErrorSchema,
  }),
  migrateExtensionData: defineContract({
    invalidatesSnapshot: true,
    timeoutMs: 300_000,
    method: 'POST',
    path: '/api/extensions/:extensionId/data/migrate',
    params: extensionParam,
    request: ExtensionDataMigrationInputSchema,
    response: z.object({ snapshotId: z.string(), preview: ExtensionDataPreviewSchema }).strict(),
    error: HostApiErrorSchema,
  }),
  exportExtensionData: defineContract({
    method: 'GET',
    timeoutMs: 300_000,
    path: '/api/extensions/:extensionId/data/export',
    params: extensionParam,
    request: NoRequestBodySchema,
    responseFormat: 'bytes',
    response: z.instanceof(Uint8Array),
    error: HostApiErrorSchema,
  }),
  /** The same package with the host and agent configuration; secrets are left out. */
  exportExtensionDataWithConfig: defineContract({
    method: 'GET',
    timeoutMs: 300_000,
    path: '/api/extensions/:extensionId/data/export-config',
    params: extensionParam,
    request: NoRequestBodySchema,
    responseFormat: 'bytes',
    response: z.instanceof(Uint8Array),
    error: HostApiErrorSchema,
  }),
  createExtensionDataSnapshot: defineContract({
    method: 'POST',
    path: '/api/extensions/:extensionId/data/snapshots',
    params: extensionParam,
    request: z.object({ label: z.string().trim().min(1).max(80) }).strict(),
    response: z.object({ snapshotId: z.string() }).strict(),
    error: HostApiErrorSchema,
  }),
  inspectExtensionDataPackage: defineContract({
    timeoutMs: 300_000,
    method: 'POST',
    path: '/api/extensions/data/inspect',
    params: EmptyParamsSchema,
    request: BinaryUploadRequestSchema,
    encodeRequest: encodeBinaryUpload,
    response: ExtensionDataPackageInspectionSchema,
    error: HostApiErrorSchema,
  }),
  listExtensionRequests: defineContract({
    method: 'GET',
    path: '/api/extension-requests',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z.object({ requests: z.array(ExtensionRequestSchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  approveExtensionRequest: defineContract({
    invalidatesSnapshot: true,
    timeoutMs: 300_000,
    method: 'POST',
    path: '/api/extension-requests/:number/approve',
    params: z.object({ number: z.coerce.number().int().positive() }).strict(),
    request: NoRequestBodySchema,
    response: z.object({ message: z.string() }).strict(),
    error: HostApiErrorSchema,
  }),
  rejectExtensionRequest: defineContract({
    method: 'POST',
    path: '/api/extension-requests/:number/reject',
    params: z.object({ number: z.coerce.number().int().positive() }).strict(),
    request: z.object({ reason: z.string().trim().max(500).optional() }).strict(),
    response: z.object({ ok: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  listAdministrators: defineContract({
    method: 'GET',
    path: '/api/administrators',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z.object({ administrators: z.array(AdministratorSchema) }).strict(),
    error: HostApiErrorSchema,
  }),
  addAdministrator: defineContract({
    method: 'POST',
    path: '/api/administrators',
    params: EmptyParamsSchema,
    request: z.object({ identityId: PlatformIdentityIdSchema }).strict(),
    response: AdministratorSchema,
    error: HostApiErrorSchema,
  }),
  removeAdministrator: defineContract({
    method: 'POST',
    path: '/api/administrators/remove',
    params: EmptyParamsSchema,
    request: z.object({ connectionId: ConnectionIdSchema, platformUserId: z.string().min(1) }).strict(),
    response: z.object({ ok: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  createAdministratorClaimCode: defineContract({
    method: 'POST',
    path: '/api/administrators/claim-code',
    params: EmptyParamsSchema,
    request: NoRequestBodySchema,
    response: z.object({ code: z.string(), expiresAt: z.number().int().nonnegative() }).strict(),
    error: HostApiErrorSchema,
  }),
  dismissCommunityRelease: defineContract({
    method: 'POST',
    path: '/api/community/sync/:extensionId/dismiss',
    params: extensionParam,
    request: z.object({ releaseId: CommunityReleaseIdSchema.nullable() }).strict(),
    response: z.object({ ok: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
  updateFromCommunity: defineContract({
    invalidatesSnapshot: true,
    timeoutMs: 300_000,
    method: 'POST',
    path: '/api/community/sync/:extensionId/update',
    params: extensionParam,
    request: NoRequestBodySchema,
    response: z.object({ message: z.string() }).strict(),
    error: HostApiErrorSchema,
  }),
  archiveAuthoringTask: defineContract({
    invalidatesSnapshot: true,
    method: 'POST',
    path: '/api/authoring/tasks/:taskId/archive',
    params: z.object({ taskId: AuthoringTaskIdSchema }).strict(),
    request: NoRequestBodySchema,
    response: z.object({ ok: z.literal(true) }).strict(),
    error: HostApiErrorSchema,
  }),
} as const

export type HostApiContractName = keyof typeof HostApiContracts
export type HostApiParams<Name extends HostApiContractName> = z.input<(typeof HostApiContracts)[Name]['params']>
export type HostApiRequest<Name extends HostApiContractName> = z.input<(typeof HostApiContracts)[Name]['request']>
export type HostApiResponse<Name extends HostApiContractName> = z.output<(typeof HostApiContracts)[Name]['response']>
export type HostApiContractParams<Contract> = Contract extends {
  readonly params: z.ZodType<unknown, infer Input>
}
  ? Input
  : never
export type HostApiContractRequest<Contract> = Contract extends {
  readonly request: z.ZodType<unknown, infer Input>
}
  ? Input
  : never
export type HostApiContractResponse<Contract> = Contract extends {
  readonly response: z.ZodType<infer Output, unknown>
}
  ? Output
  : never

const pathParameterPattern = /:([A-Za-z][A-Za-z0-9]*)/gu

/** Build the transport URL only after all path/query parameters pass the shared schema. */
const buildValidatedHostApiPath = (
  contract: { readonly path: string; readonly params: AnySchema },
  input: unknown,
): string => {
  const params = z.record(z.string(), z.unknown()).parse(contract.params.parse(input))
  const consumed = new Set<string>()
  const pathname = contract.path.replace(pathParameterPattern, (_placeholder, key: string) => {
    const value = params[key]
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw new TypeError(`Host API path parameter ${key} must be a string or number.`)
    }
    consumed.add(key)
    return encodeURIComponent(String(value))
  })
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (consumed.has(key) || value === undefined) continue
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new TypeError(`Host API query parameter ${key} must be a string, number, or boolean.`)
    }
    query.set(key, String(value))
  }
  const suffix = query.toString()
  return suffix ? `${pathname}?${suffix}` : pathname
}

export function buildHostApiContractPath<Params extends AnySchema>(
  contract: { readonly path: string; readonly params: Params },
  input: unknown,
): string {
  return buildValidatedHostApiPath(contract, input)
}

export function buildHostApiPath<Name extends HostApiContractName>(name: Name, input: HostApiParams<Name>): string {
  return buildValidatedHostApiPath(HostApiContracts[name], input)
}
import {
  CommunityFeedbackDraftIdSchema,
  CommunityFeedbackDraftInputSchema,
  CommunityFeedbackDraftSchema,
  CommunityFeedbackDraftUpdateSchema,
  CommunityFeedbackLastPayloadSchema,
  CommunityFeedbackLocalListSchema,
  CommunityFeedbackPayloadSchema,
  CommunityFeedbackSettingsSchema,
  CommunityFeedbackSettingsUpdateSchema,
  CommunityFeedbackSnapshotSchema,
} from './community-feedback-host.js'
import {
  CommunityFeedbackRefSchema,
  CommunityFeedbackSchema,
  CommunityFeedbackWithdrawSchema,
  CommunityFeedbackReopenSchema,
} from './community-feedback.js'

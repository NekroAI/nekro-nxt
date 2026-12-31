import type {
  AdapterCapabilityState,
  AdapterChannelInboundEvent,
  AdapterConnectionRuntime,
  AdapterDeliveryReceipt,
  AdapterRuntimeStateStore,
  InboundCommitResult,
} from '@nekro-nxt/adapter-sdk'
import type {
  AdmissionId,
  AgentId,
  AgentRevisionId,
  ChannelEventId,
  ChannelId,
  ChannelMemberId,
  ConnectionId,
  EpisodeHandoffId,
  EpisodeId,
  JsonValue,
  LogicalMessageId,
  MessagePart,
  OutboundIntentId,
  PhysicalDeliveryId,
} from '@nekro-nxt/contracts'
import {
  AdmissionIdSchema,
  ChannelMemberIdSchema,
  EpisodeHandoffIdSchema,
  EpisodeIdSchema,
  messagePartAssetIds,
  RESPONSE_WAIT_MIN_QUIET_SECONDS,
  resolveResponseTiming,
  type ResolvedResponseTiming,
} from '@nekro-nxt/contracts'
import type {
  AgentRevisionRecord,
  AppendChannelEventCommit,
  BindingRecord,
  ChannelEventRecord,
  CoreRepository,
  CoreService,
} from '@nekro-nxt/core'
import { canonicalJson } from '@nekro-nxt/core'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { monotonicFactory } from 'ulid'
import { ChannelDelivery } from './channel-delivery.js'
export { supportsPart as adapterSupportsPart, UNSUPPORTED_PART } from './channel-delivery.js'
import { ChannelInteractions } from './channel-interactions.js'
import { ProcessingFeedback } from './processing-feedback.js'
import { ResponseTiming, systemTimers, type ResponseTimerPort, type WaitEndCause } from './response-timing.js'

export type EpisodeStatus = 'opening' | 'active' | 'closed' | 'failed'

export interface EpisodeRecord {
  readonly id: EpisodeId
  readonly channelId: ChannelId
  readonly agentId: AgentId
  readonly agentRevisionId: AgentRevisionId
  readonly dshSessionId?: string
  readonly status: EpisodeStatus
  readonly openedAtEventId: ChannelEventId
  readonly lastAdmittedEventId?: ChannelEventId
  readonly closedAtEventId?: ChannelEventId
  readonly closedAt?: number
  readonly closeReason?: EpisodeCloseReason
  readonly createdAt: number
}

export type EpisodeCloseReason =
  | 'manual'
  | 'context-cleared'
  | 'context-compacted'
  | 'idle-timeout'
  | 'incompatible-revision'
  | 'incompatible-activation'
  | 'incompatible-session-storage'
  | 'unrecoverable-session'
  | 'permission-revoked'
  | 'binding-replaced'
  | 'channel-deleted'
  | 'stopped'

export interface EpisodeHandoffRecord {
  readonly id: EpisodeHandoffId
  readonly fromEpisodeId: EpisodeId
  readonly toEpisodeId: EpisodeId
  readonly sourceEventIds: readonly ChannelEventId[]
  /** A deterministic verbatim tail carried across Episode boundaries. */
  readonly recentEventIds: readonly ChannelEventId[]
  readonly summary: string
  readonly provider: string
  readonly model: string
  readonly createdAt: number
}

export type AdmissionState = 'pending' | 'claimed' | 'logged-to-session' | 'cancelled'

export interface AdmissionRecord {
  readonly id: AdmissionId
  readonly episodeId: EpisodeId
  readonly eventIds: readonly ChannelEventId[]
  readonly mode: 'followup' | 'inject'
  /** The exact event that caused this Admission; absent in older records. */
  readonly triggerEventId?: ChannelEventId
  readonly state: AdmissionState
  readonly dshMessageId?: string
  readonly createdAt: number
}

export type OutboundState = 'planned' | 'sending' | 'sent' | 'partially-sent' | 'failed' | 'unknown'

export const ADMIN_CONSOLE_SOURCE_TURN = 'admin-console'
export const ISOLATED_CONSOLE_SOURCE_TURN = 'admin-console-isolated'

export const isAdminConsoleOutbound = (sourceTurnId: string | undefined): boolean =>
  sourceTurnId === ADMIN_CONSOLE_SOURCE_TURN || sourceTurnId === ISOLATED_CONSOLE_SOURCE_TURN

/** A host-authored input that never went to the external platform. */
export const isConsoleInput = (event: { readonly facts?: ChannelEventRecord['facts'] }): boolean =>
  event.facts?.['consoleInput'] === true

export interface ChannelFact {
  readonly channelId: ChannelId
  readonly kind: 'inbound' | 'outbound'
  readonly sourceId: ChannelEventId | OutboundIntentId
}

export interface OutboundIntentRecord {
  readonly id: OutboundIntentId
  readonly logicalMessageId: LogicalMessageId
  readonly agentRevisionId?: AgentRevisionId
  readonly episodeId?: EpisodeId
  /** Commands have their own durable source and never require an Episode. */
  readonly channelId?: ChannelId
  readonly commandExecutionId?: string
  readonly commandOrdinal?: number
  /** Durable id for a host delivery without a session, including isolated console sends. */
  readonly noticeKey?: string
  readonly sourceTurnId?: string
  readonly parts: readonly MessagePart[]
  readonly replyTo?: string
  readonly clientRequestId?: string
  readonly state: OutboundState
  readonly createdAt: number
}

export interface PhysicalDeliveryRecord {
  readonly id: PhysicalDeliveryId
  readonly intentId: OutboundIntentId
  readonly sequence: number
  readonly parts: readonly MessagePart[]
  readonly adapterContext?: JsonValue
  readonly processingFeedbackLeaseId?: string
  readonly state: 'planned' | 'sending' | 'sent' | 'failed' | 'unknown'
  readonly receipt?: AdapterDeliveryReceipt
  readonly completedAt?: number
}

export interface DeliveryReceiptRecord {
  readonly physicalDeliveryId: PhysicalDeliveryId
  readonly receipt: AdapterDeliveryReceipt
  readonly completedAt: number
}

export interface OutboundSnapshot {
  readonly intent: OutboundIntentRecord
  readonly deliveries: readonly PhysicalDeliveryRecord[]
  readonly receipts: readonly DeliveryReceiptRecord[]
}

export interface ChannelHistoryCursor {
  readonly occurredAt: number
  readonly sourceId: string
}

export type ChannelHistoryEntry =
  | {
      readonly source: 'channel-event'
      readonly sourceId: ChannelEventId
      readonly logicalMessageId: LogicalMessageId
      readonly channelId: ChannelId
      readonly occurredAt: number
      readonly senderMemberId?: ChannelEventRecord['senderMemberId']
      readonly activityKey?: ChannelEventRecord['activityKey']
      readonly targetLogicalMessageId?: ChannelEventRecord['targetLogicalMessageId']
      readonly parts: readonly MessagePart[]
      readonly facts?: ChannelEventRecord['facts']
    }
  | {
      readonly source: 'outbound-intent'
      readonly sourceId: OutboundIntentId
      readonly logicalMessageId: LogicalMessageId
      readonly channelId: ChannelId
      readonly occurredAt: number
      readonly parts: readonly MessagePart[]
      readonly state: OutboundState
      readonly sourceTurnId?: string
      readonly commandExecutionId?: string
      readonly noticeKey?: string
    }

export const isConsoleAnchorHistory = (entry: ChannelHistoryEntry): boolean =>
  entry.source === 'channel-event' && entry.facts?.['consoleAnchor'] === true

/** Narrows a history read or search; every bound is optional and they combine with AND. */
export interface ChannelHistoryFilter {
  /** Agent reads are the default. The management timeline sees both modes, extensions see neither. */
  readonly viewer?: 'console' | 'extension'
  /** Inclusive lower bound on `occurredAt`. */
  readonly since?: number
  /** Exclusive upper bound on `occurredAt`. */
  readonly until?: number
  /** Inbound messages from members whose id equals this or whose display name contains it; outbound ones are left out. */
  readonly sender?: string
  /** Only what the channel's own account sent. */
  readonly ownOnly?: boolean
}

export interface ChannelHistorySearchHit {
  readonly entry: ChannelHistoryEntry
  readonly rank: number
}

/** Read-only, Channel-scoped history seam; callers never receive database handles or cross-channel rows. */
export interface ChannelHistoryRepository {
  /** Resolve one logical message only inside the supplied Channel. */
  getChannelHistoryEntryByLogicalMessageId(
    channelId: ChannelId,
    logicalMessageId: LogicalMessageId,
  ): ChannelHistoryEntry | undefined
  listChannelHistory(
    channelId: ChannelId,
    options?: { readonly before?: ChannelHistoryCursor; readonly limit?: number } & ChannelHistoryFilter,
  ): readonly ChannelHistoryEntry[]
  /** Project only facts that were admitted or sent by one Episode; results are newest-first. */
  listEpisodeHistory(
    episodeId: EpisodeId,
    options?: { readonly before?: ChannelHistoryCursor; readonly limit?: number },
  ): readonly ChannelHistoryEntry[]
  /** Whitespace-separated terms must all appear; results are newest-first. */
  searchChannelHistory(
    channelId: ChannelId,
    query: string,
    options?: { readonly before?: ChannelHistoryCursor; readonly limit?: number } & ChannelHistoryFilter,
  ): readonly ChannelHistorySearchHit[]
}

export interface RuntimeRepository {
  getEpisode(id: EpisodeId): EpisodeRecord | undefined
  getActiveEpisode(channelId: ChannelId, agentId: AgentId): EpisodeRecord | undefined
  listRecoverableEpisodes(): readonly EpisodeRecord[]
  listActiveEpisodesForAgent(agentId: AgentId): readonly EpisodeRecord[]
  getEpisodeHandoffTo(episodeId: EpisodeId): EpisodeHandoffRecord | undefined
  createEpisode(record: EpisodeRecord): void
  activateEpisode(id: EpisodeId, dshSessionId: string): EpisodeRecord
  updateEpisodeRevision(
    id: EpisodeId,
    expectedRevisionId: AgentRevisionId,
    targetRevisionId: AgentRevisionId,
  ): EpisodeRecord
  closeEpisode(
    id: EpisodeId,
    reason: EpisodeCloseReason,
    closedAtEventId: ChannelEventId,
    closedAt: number,
  ): EpisodeRecord
  commitEpisodeRollover(input: {
    readonly fromEpisodeId: EpisodeId
    readonly reason: EpisodeCloseReason
    readonly closedAtEventId: ChannelEventId
    readonly closedAt: number
    readonly nextEpisode: EpisodeRecord
    readonly handoff: EpisodeHandoffRecord
  }): void
  failEpisode(id: EpisodeId, reason?: 'unrecoverable-session'): void
  createAdmission(record: AdmissionRecord): void
  listRecoverableAdmissions(episodeId: EpisodeId): readonly AdmissionRecord[]
  /** Admitted inbound facts for one Episode, oldest-first within the recent limit. */
  listAdmittedEvents(episodeId: EpisodeId, limit: number): readonly ChannelEventRecord[]
  /** Messages and controls since binding not yet handed to this agent; command messages never count as pending. */
  listUnadmittedEvents(channelId: ChannelId, agentId: AgentId, boundAt: number): readonly ChannelEventRecord[]
  /** Whether the event was already handed to this agent in some Admission of the channel, in any state. */
  isEventAdmitted(channelId: ChannelId, agentId: AgentId, eventId: ChannelEventId): boolean
  claimAdmission(id: AdmissionId): void
  completeAdmission(id: AdmissionId, dshMessageId: string, eventId: ChannelEventId): void
  findOutboundByClientRequest(
    agentId: AgentId,
    channelId: ChannelId,
    clientRequestId: string,
  ): OutboundSnapshot | undefined
  findOutboundByLogicalMessageId(channelId: ChannelId, logicalMessageId: LogicalMessageId): OutboundSnapshot | undefined
  /** The notice already planned under this key, if any. */
  findOutboundByNoticeKey?(noticeKey: string): OutboundSnapshot | undefined
  createOutboundPlan(intent: OutboundIntentRecord, deliveries: readonly PhysicalDeliveryRecord[]): void
  markIntentSending(id: OutboundIntentId): void
  markDeliverySending(id: PhysicalDeliveryId): void
  recordDeliveryReceipt(id: PhysicalDeliveryId, receipt: AdapterDeliveryReceipt, completedAt: number): void
  completeOutboundIntent(id: OutboundIntentId, state: OutboundState): void
  getOutbound(id: OutboundIntentId): OutboundSnapshot
  listUnsettledOutboundIds(): readonly OutboundIntentId[]
}

export interface AgentSessionDriver {
  createSession(
    input: {
      readonly episodeId: EpisodeId
      readonly channelId: ChannelId
      readonly agentId: AgentId
      readonly agentRevisionId: AgentRevisionId
      readonly handoff?: {
        readonly id: EpisodeHandoffId
        readonly fromEpisodeId: EpisodeId
        readonly sourceEventIds: readonly ChannelEventId[]
        readonly createdAt: number
        readonly provider: string
        readonly model: string
        readonly summary: string
        readonly recentEvents: readonly ChannelEventRecord[]
      }
    },
    signal?: AbortSignal,
  ): Promise<string>
  /** Report only committed channel recovery failures; the host owns the status projection. */
  recoveryIssue?(channelId: ChannelId, agentId: AgentId, detail?: string): void
  applyCompatibleRevision(input: {
    readonly dshSessionId: string
    readonly episodeId: EpisodeId
    readonly previousRevision: AgentRevisionRecord
    readonly targetRevision: AgentRevisionRecord
  }): Promise<void>
  sessionStatus(dshSessionId: string): 'idle' | 'running'
  /** Leave ordinary traffic in channel history if it cannot join the live turn. */
  canInjectContext?(dshSessionId: string): boolean
  /** Keep a new channel request out of a host-owned continuation turn. */
  admissionMode?(dshSessionId: string): AdmissionRecord['mode']
  /** Whether context occupancy warrants idle rollover. Without a measurement, keep the current session. */
  shouldCompactIdleSession?(dshSessionId: string): boolean
  /** Resolves after the current DSH turn and all injected work become idle. */
  whenIdle?(dshSessionId: string): Promise<void>
  findAdmissionMessage(dshSessionId: string, admissionId: AdmissionId): string | undefined
  createHandoffSummary(input: {
    readonly dshSessionId: string
    readonly episode: EpisodeRecord
    readonly sourceClosed?: boolean
    readonly targetRevision?: AgentRevisionRecord
    readonly revision: AgentRevisionRecord
    readonly sourceEvents: readonly ChannelEventRecord[]
    readonly previousHandoff?: EpisodeHandoffRecord
    readonly generatedAt: number
  }): Promise<{
    readonly summary: string
    readonly provider: string
    readonly model: string
    readonly omitRecentEvents?: boolean
  }>
  cancelSession(dshSessionId: string, reason: EpisodeCloseReason): Promise<void>
  /** Aborts the live turn but keeps the Session and its admitted-but-unconsumed input. */
  interruptTurn(
    dshSessionId: string,
    reason: string,
  ): Promise<{ readonly interrupted: boolean; readonly retainedPending: number }>
  /** Channel admissions accepted by the Session inbox that the model has not consumed yet. */
  listPendingAdmissions(dshSessionId: string): readonly {
    readonly admissionId: AdmissionId
    readonly target: 'next-step' | 'next-turn'
    readonly channelEventIds: readonly ChannelEventId[]
  }[]
  admit(input: {
    readonly dshSessionId: string
    readonly admissionId: AdmissionId
    readonly events: readonly ChannelEventRecord[]
    readonly mode: 'followup' | 'inject'
    readonly triggerEventId?: ChannelEventId
    readonly replyRequired: boolean
    /** Labelled notes keyed by Channel Event, rendered next to that event: NekroNXT's own first, then extensions'. */
    readonly annotations?: ReadonlyMap<ChannelEventId, readonly InboundAnnotation[]>
    /** Why a smart-mode wake happened when it does not oblige a reply; rendered after the events. */
    readonly wakeNote?: string
  }): Promise<{ readonly dshMessageId: string }>
  notifyConsoleOutbound(input: {
    readonly dshSessionId: string
    readonly channelId: ChannelId
    readonly logicalMessageId: LogicalMessageId
    readonly parts: readonly MessagePart[]
  }): Promise<void>
}

/** A note shown to the agent next to a message, under its own label such as `语音转写`. */
export interface InboundAnnotation {
  readonly label: string
  readonly text: string
}

/** Label of the annotations extensions add. */
export const EXTENSION_ANNOTATION_LABEL = '扩展标注'

/**
 * What inbound hooks decided for one Channel Event and one agent; persisted once and never rewritten. `annotation` is
 * what extensions added; `hostAnnotations` are NekroNXT's own notes, such as a voice message transcript.
 */
export interface InboundHookDecision {
  readonly trigger: 'default' | 'suppress' | 'force'
  readonly hidden: boolean
  readonly annotation?: string
  readonly hostAnnotations?: readonly InboundAnnotation[]
}

/**
 * Extension inbound hooks of the Host. Facts are committed before any hook runs; a decision only changes whether the
 * agent is woken, whether it sees the message and what annotation travels with it.
 */
export interface InboundHookGate {
  /** Whether any enabled extension of this agent observes inbound messages. */
  covers(agentId: AgentId): boolean
  /** Runs the hooks with their own timeout, persists the merged decision and returns it; repeat calls return it. */
  decide(input: {
    readonly binding: BindingRecord
    readonly event: ChannelEventRecord
    readonly defaultTriggered: boolean
  }): Promise<InboundHookDecision>
  stored(eventId: ChannelEventId, agentId: AgentId): InboundHookDecision | undefined
}

/** A scheduled job of an extension or a chat-created task that has come due in one bound channel. */
export interface ExtensionJobFiring {
  readonly channelId: ChannelId
  readonly agentId: AgentId
  readonly jobId: string
  readonly label: string
  /** Extension display name, or absent for a chat-created task. */
  readonly extensionName?: string
  readonly payload: JsonValue
  /** From the extension's due-job handler: what it found, shown to the agent. */
  readonly note?: string
  readonly scheduledAt: number
  readonly firedAt: number
}

/** A chat-created task keeps its note as `{ note }`; extension payloads stay JSON for the agent to read. */
const chatNote = (job: ExtensionJobFiring): string | undefined =>
  job.extensionName === undefined &&
  job.payload !== null &&
  typeof job.payload === 'object' &&
  !Array.isArray(job.payload) &&
  typeof job.payload['note'] === 'string'
    ? job.payload['note']
    : undefined

const jobDetail = (job: ExtensionJobFiring): string => {
  const chat = chatNote(job)
  if (chat !== undefined) return `\n补充：${chat}`
  const handlerNote = job.note === undefined ? '' : `\n${job.note}`
  const empty =
    job.payload === null ||
    (typeof job.payload === 'object' && !Array.isArray(job.payload) && Object.keys(job.payload).length === 0)
  return `${handlerNote}${empty ? '' : `\n${JSON.stringify(job.payload)}`}`
}

export const isExtensionJobEvent = (event: Pick<ChannelEventRecord, 'facts'>): boolean =>
  event.facts?.['extensionJob'] !== undefined

/** Command gate commits facts and execution records together, before hooks or model admission. */
export interface CommandGate {
  commitInbound(event: AdapterChannelInboundEvent): AppendChannelEventCommit
  /** Synchronous classification also excludes not-yet-processed commands from backlog/recovery. */
  excludes(event: ChannelEventRecord): boolean
  project(event: ChannelEventRecord): ChannelEventRecord
}

export interface ChannelRuntimeOptions {
  /** Persist inbound facts while Host restores required services and optional extensions. */
  readonly deferAdmission?: boolean
  /** A compatibility quarantine must not create a failed Episode or processing feedback. */
  readonly canAdmitAgent?: (agentId: AgentId) => boolean
  readonly now?: () => number
  readonly nextUlid?: () => string
  readonly resolveAdapter: (connectionId: ConnectionId) => AdapterConnectionRuntime | undefined
  readonly isActivityTriggerAllowed?: (channelId: ChannelId, activityKey: string) => boolean
  readonly isActivityTriggerEnabledByDefault?: (channelId: ChannelId, activityKey: string) => boolean
  /** Activities that act on someone trigger only when that someone is the channel's own account. */
  readonly activityDirectedAt?: (channelId: ChannelId, activityKey: string) => 'member' | 'message' | undefined
  readonly validateActivityTriggerOverrides?: (
    channelId: ChannelId,
    overrides: Readonly<Record<string, boolean>>,
  ) => void
  readonly idleRolloverMs?: number | false
  /**
   * Episodes the Host wants handed off on their next message, such as every live one after the data directory moved.
   * `settle` runs once the handoff is committed.
   */
  readonly pendingRollover?: {
    readonly reasonFor: (episode: EpisodeRecord) => EpisodeCloseReason | undefined
    readonly settle: (episodeId: EpisodeId) => void
  }
  /** Pause before a message that follows another one in the same channel, counted from when the earlier one was sent. */
  readonly messageGapMs?: (channelId: ChannelId, parts: readonly MessagePart[]) => number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  /** Timers for waits and debounce; tests pass a manual clock. */
  readonly timers?: ResponseTimerPort
  readonly adapterState?: AdapterRuntimeStateStore
  readonly commands?: CommandGate
  readonly inboundHooks?: InboundHookGate
  /** Rewrites an inbound event before it is stored, such as hiding known secrets the sender pasted. */
  readonly sanitizeInbound?: (event: AdapterChannelInboundEvent) => AdapterChannelInboundEvent
  /**
   * Called each time an outbound message's delivery settles, including messages recovered after a restart and
   * redispatched ones; the callee keeps its own once-only marker. Must not throw or block.
   */
  readonly onOutboundSettled?: (snapshot: OutboundSnapshot) => void
}

export type ContextResetMode = 'clear' | 'compact'

export interface ContextResetResult {
  readonly mode: ContextResetMode
  readonly closedEpisode: EpisodeRecord
  readonly nextEpisode?: EpisodeRecord
}

const HANDOFF_RECENT_EVENT_LIMIT = 12

type ChannelInteractionStatus = 'succeeded' | 'partially-succeeded' | 'failed' | 'unknown'

export interface ChannelInteractionResult {
  readonly intentId: string
  readonly status: ChannelInteractionStatus
  readonly message: string
  readonly outcomes?: readonly {
    readonly platformMessageId: string
    readonly status: string
    readonly message?: string
  }[]
  readonly value?: JsonValue
}

const deterministicHandoffFallback = (
  episode: EpisodeRecord,
  revision: AgentRevisionRecord,
  sourceEvents: readonly ChannelEventRecord[],
): Awaited<ReturnType<AgentSessionDriver['createHandoffSummary']>> => ({
  summary: [
    '模型压缩摘要不可用；不要假设旧上下文已经完整恢复。',
    `旧 Episode：${episode.id}`,
    `边界锚点：${sourceEvents.map(({ id }) => id).join(' → ') || '无'}`,
    '需要具体细节时，请使用 conversation_history_search 或 conversation_history_read 回查当前频道原文。',
  ].join('\n'),
  provider: revision.model.provider,
  model: revision.model.model,
})

export interface SendMessageInput {
  readonly episodeId: EpisodeId
  readonly parts: readonly MessagePart[]
  readonly replyTo?: string
  readonly sourceTurnId?: string
  readonly clientRequestId?: string
  readonly signal?: AbortSignal
  /** Called synchronously once the message is planned, before delivery starts; not called for a repeated request. */
  readonly onIntentPlanned?: (intent: {
    readonly id: OutboundIntentId
    readonly logicalMessageId: LogicalMessageId
  }) => void
}

export interface SendMessageResult {
  readonly logicalMessageId: LogicalMessageId
  readonly status: 'sent' | 'partially-sent' | 'failed' | 'unknown'
  readonly receipts: readonly DeliveryReceiptRecord[]
}

export interface RuntimeRecoveryReport {
  readonly resumedEpisodes: number
  readonly recoveredAdmissions: number
  readonly recoveredOutbounds: number
  readonly unknownDeliveries: number
}

/** At most this many activities wake the agent in one channel within the window, whatever they are. */
const ACTIVITY_WAKE_LIMIT = 3
const ACTIVITY_WAKE_WINDOW_MS = 60_000

const isTriggered = (
  binding: BindingRecord,
  event: ChannelEventRecord,
  isActivityTriggerAllowed: (channelId: ChannelId, activityKey: string) => boolean = () => true,
  isActivityTriggerEnabledByDefault: (channelId: ChannelId, activityKey: string) => boolean = () => false,
): boolean => {
  if (event.facts?.['consoleAnchor'] === true || event.facts?.['selfInteraction'] === true) return false
  if (event.activityKey !== undefined) {
    return (
      binding.triggerPolicy !== 'observe-only' &&
      isActivityTriggerAllowed(event.channelId, event.activityKey) &&
      (binding.activityTriggerOverrides[event.activityKey] ??
        isActivityTriggerEnabledByDefault(event.channelId, event.activityKey))
    )
  }
  switch (binding.triggerPolicy) {
    case 'always':
      return true
    case 'observe-only':
      return false
    case 'mentioned-or-replied':
    case 'smart':
      return event.facts?.['mentionedBot'] === true || event.facts?.['replyToBot'] === true
    case 'command':
      return typeof event.facts?.['command'] === 'string' && event.facts['command'].length > 0
  }
}

/** Only display-name changes are model/runtime neutral in M1; every other change requires M2 rollover. */
export const isSessionCompatibleRevision = (previous: AgentRevisionRecord, target: AgentRevisionRecord): boolean =>
  previous.agentId === target.agentId &&
  previous.persona === target.persona &&
  previous.model.provider === target.model.provider &&
  previous.model.model === target.model.model &&
  previous.model.reasoningEffort === target.model.reasoningEffort &&
  canonicalJson({ ...previous.capabilities, acpHostTools: previous.capabilities.acpHostTools ?? false }) ===
    canonicalJson({ ...target.capabilities, acpHostTools: target.capabilities.acpHostTools ?? false })

const laneKey = (channelId: ChannelId, agentId: AgentId): string => `${channelId}\u0000${agentId}`

/** A backlog sweep lets timers and platform I/O run after this many messages, so a long backlog cannot stall them. */
const BACKLOG_YIELD_EVERY = 500

/**
 * What one opening of admission already learned about a lane's backlog: the messages a sweep found settled (decided
 * and not triggering) under that binding and hook coverage. A later sweep in the same opening only looks at the rest.
 */
type BacklogSweeps = Map<
  string,
  { readonly binding: string; readonly covered: boolean; readonly settled: ReadonlySet<ChannelEventId> }
>

/** Channels that only answer commands or only observe never wake the agent on their own, so it cannot wait there. */
const waitSupported = (binding: BindingRecord): boolean =>
  binding.triggerPolicy !== 'command' && binding.triggerPolicy !== 'observe-only'

type MidSignal = { readonly kind: 'attention' } | { readonly kind: 'name'; readonly name: string }

const midWakeNote = (signal: MidSignal): string =>
  signal.kind === 'name'
    ? `有人提到了「${signal.name}」，所以叫醒了你。这不一定是在跟你说话；不想接话就用 finish_channel_turn 结束，不回也可以。`
    : '刚才跟你聊天的人接着说了话，所以叫醒了你。这不一定是对你说的；不想接话就用 finish_channel_turn 结束，不回也可以。'

interface AdmissionWake {
  /** A finished wait obliges a reply even though its fact is no trigger. */
  readonly replyRequired?: boolean
  readonly fromWait?: boolean
  readonly note?: string
  /** The message that carries the processing reaction when the waking event is not one, such as a finished wait. */
  readonly feedbackEvent?: ChannelEventRecord
}

export type WaitForMoreResult =
  | {
      readonly accepted: true
      readonly memberId: ChannelMemberId
      readonly displayName?: string
      readonly seconds: number
    }
  | { readonly accepted: false; readonly reason: string }

/** A finished wait (Decision 2026-10-31 R2): a Host fact that opens the turn in which the agent must answer. */
export const isResponseWaitEvent = (event: Pick<ChannelEventRecord, 'facts'>): boolean => {
  const wait = event.facts?.['responseWait']
  return wait !== null && typeof wait === 'object' && !Array.isArray(wait)
}

export class ChannelStopConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ChannelStopConflictError'
  }
}

/**
 * The Session Driver throws this when a stored conversation can no longer be read. Recovery then closes only that
 * Episode; the channel starts a fresh one on its next message instead of the whole service staying down.
 */
export class UnrecoverableSessionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'UnrecoverableSessionError'
  }
}

/**
 * The driver cannot open this session with the pinned configuration. The committed inbound
 * stays in the channel until the session can be restored or handed off to a newer revision.
 */
export class SessionModelUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SessionModelUnavailableError'
  }
}

class SessionOpenTimeout extends Error {
  constructor() {
    super('会话启动超时。消息已保留，下次收到请求时会重试。')
  }
}

const SESSION_OPEN_TIMEOUT_MS = 90_000

/** Single-lane M1 Runtime. M2 extends the same persisted states with injection and recovery. */
export class ChannelRuntime {
  #admissionState: 'closed' | 'opening' | 'open' | 'disposed'
  readonly #canAdmitAgent: (agentId: AgentId) => boolean
  readonly #deferredRecoveryEpisodes = new Set<EpisodeId>()
  #openingAdmission: Promise<void> | undefined
  #disposing: Promise<void> | undefined
  readonly #feedback: ProcessingFeedback
  readonly #interactions: ChannelInteractions
  readonly #delivery: ChannelDelivery
  readonly #core: CoreService
  readonly #coreRepository: CoreRepository
  readonly #runtimeRepository: RuntimeRepository
  readonly #sessionDriver: AgentSessionDriver
  readonly #resolveAdapter: ChannelRuntimeOptions['resolveAdapter']
  readonly #isActivityTriggerAllowed: NonNullable<ChannelRuntimeOptions['isActivityTriggerAllowed']>
  readonly #isActivityTriggerEnabledByDefault: NonNullable<ChannelRuntimeOptions['isActivityTriggerEnabledByDefault']>
  readonly #activityDirectedAt: NonNullable<ChannelRuntimeOptions['activityDirectedAt']>
  /** Recent activity events that woke an agent, per channel, for the repeat guard. */
  readonly #activityWakes = new Map<ChannelId, { readonly eventId: string; readonly at: number }[]>()
  readonly #commands: CommandGate | undefined
  readonly #inboundHooks: InboundHookGate | undefined
  readonly #sanitizeInbound: (event: AdapterChannelInboundEvent) => AdapterChannelInboundEvent
  readonly #validateActivityTriggerOverrides: NonNullable<ChannelRuntimeOptions['validateActivityTriggerOverrides']>
  readonly #now: () => number
  readonly #nextUlid: () => string
  readonly #idleRolloverMs: number | false
  readonly #pendingRollover: ChannelRuntimeOptions['pendingRollover']
  readonly #lanes = new Map<string, Promise<void>>()
  readonly #bindingTransitions = new Map<ChannelId, Promise<void>>()
  readonly #factListeners = new Set<(fact: ChannelFact) => void>()
  readonly #timing: ResponseTiming
  readonly #timers: ResponseTimerPort
  readonly #expiring = new Set<EpisodeId>()

  constructor(
    core: CoreService,
    coreRepository: CoreRepository,
    runtimeRepository: RuntimeRepository,
    sessionDriver: AgentSessionDriver,
    options: ChannelRuntimeOptions,
  ) {
    this.#admissionState = options.deferAdmission === true ? 'closed' : 'open'
    this.#canAdmitAgent = options.canAdmitAgent ?? (() => true)
    this.#core = core
    this.#coreRepository = coreRepository
    this.#runtimeRepository = runtimeRepository
    this.#sessionDriver = sessionDriver
    this.#resolveAdapter = options.resolveAdapter
    this.#isActivityTriggerAllowed = options.isActivityTriggerAllowed ?? (() => true)
    this.#isActivityTriggerEnabledByDefault = options.isActivityTriggerEnabledByDefault ?? (() => false)
    this.#activityDirectedAt = options.activityDirectedAt ?? (() => undefined)
    this.#commands = options.commands
    this.#inboundHooks = options.inboundHooks
    this.#sanitizeInbound = options.sanitizeInbound ?? ((event) => event)
    this.#validateActivityTriggerOverrides = options.validateActivityTriggerOverrides ?? (() => undefined)
    this.#now = options.now ?? Date.now
    this.#nextUlid = options.nextUlid ?? monotonicFactory()
    this.#idleRolloverMs = options.idleRolloverMs ?? 6 * 60 * 60 * 1000
    this.#pendingRollover = options.pendingRollover
    this.#timers = options.timers ?? systemTimers
    this.#timing = new ResponseTiming(() => this.#timestamp(), this.#timers)
    this.#interactions = new ChannelInteractions(
      core,
      coreRepository,
      runtimeRepository,
      options.resolveAdapter,
      options.adapterState,
      () => this.#timestamp(),
      this.#nextUlid,
    )
    this.#feedback = new ProcessingFeedback(coreRepository, options.resolveAdapter, options.adapterState, () =>
      this.#timestamp(),
    )
    this.#delivery = new ChannelDelivery(
      coreRepository,
      runtimeRepository,
      options.resolveAdapter,
      this.#feedback,
      () => this.#timestamp(),
      this.#nextUlid,
      (fact) => this.#publishFact(fact),
      { gapMs: options.messageGapMs ?? (() => 0), ...(options.sleep === undefined ? {} : { sleep: options.sleep }) },
      options.onOutboundSettled,
    )
    if (this.#idleRolloverMs !== false && (!Number.isSafeInteger(this.#idleRolloverMs) || this.#idleRolloverMs <= 0)) {
      throw new TypeError('idleRolloverMs must be a positive integer or false.')
    }
  }

  async acceptChannelInbound(input: AdapterChannelInboundEvent): Promise<InboundCommitResult> {
    if (isConsoleInput(input)) throw new Error('平台消息不能标记为管理员内部消息。')
    const event = this.#sanitizeInbound(input)
    const commit = this.#commands?.commitInbound(event) ?? this.#core.appendInbound(event)
    if (this.#commands?.excludes(commit.event)) {
      this.#publishFact({ channelId: event.channelId, kind: 'inbound', sourceId: commit.event.id })
      return { channelEventId: commit.event.id, inserted: commit.inserted }
    }
    if (commit.inserted) {
      this.#publishFact({ channelId: event.channelId, kind: 'inbound', sourceId: commit.event.id })
      const bindings = this.#coreRepository
        .listBindings(event.channelId)
        .filter((binding) => this.#admissionState === 'open' && this.#canAdmitAgent(binding.agentId))
      // Hooks see the committed fact; their decision is stored before any Admission can reference the event.
      await Promise.all(bindings.map((binding) => this.#decideInboundHooks(binding, commit.event)))
      await Promise.all(bindings.map((binding) => this.#route(binding, commit.event)))
    }
    return {
      channelEventId: commit.event.id,
      inserted: commit.inserted,
    }
  }

  /**
   * Commits a due scheduled job as a control fact in its channel and wakes the bound agent like any trigger. The
   * dedupe key is the job and its scheduled time, so a restart that fires the same occurrence again is a no-op.
   */
  async fireExtensionJob(job: ExtensionJobFiring): Promise<InboundCommitResult | undefined> {
    const channel = this.#coreRepository.getChannel(job.channelId)
    const binding = this.#coreRepository.getBinding(job.channelId)
    if (!channel || !binding || binding.agentId !== job.agentId) return undefined
    const connection = this.#coreRepository.getConnection(channel.connectionId)
    if (!connection) return undefined
    const delayMinutes = Math.max(0, Math.round((job.firedAt - job.scheduledAt) / 60_000))
    const note = job.note ?? chatNote(job)
    return this.acceptChannelInbound({
      connectionId: channel.connectionId,
      channelId: channel.id,
      adapterKey: connection.adapterKey,
      kind: 'control',
      parts: [{ type: 'text', text: `${job.label}${jobDetail(job)}` }],
      platformTimestamp: job.firedAt,
      receivedAt: job.firedAt,
      dedupeKey: `extension-job:${job.jobId}:${job.scheduledAt}`,
      facts: {
        extensionJob: {
          jobId: job.jobId,
          label: job.label,
          ...(job.extensionName === undefined ? {} : { extensionName: job.extensionName }),
          ...(note === undefined ? {} : { note }),
          scheduledAt: job.scheduledAt,
          delayMinutes,
        },
      },
    })
  }

  /**
   * Decides what one committed message does for one binding (Decision 2026-10-31 响应时机与智能响应): it extends a
   * wait for its sender, wakes the agent (at once or after the sender's burst), joins a running turn, or stays context.
   */
  async #route(binding: BindingRecord, event: ChannelEventRecord): Promise<void> {
    if (this.#hookDecision(binding, event)?.hidden === true) return
    const lane = laneKey(binding.channelId, binding.agentId)
    const timing = resolveResponseTiming(binding.responseTiming)
    const sender = event.senderMemberId
    const running = this.#sessionRunning(binding)
    if (
      sender !== undefined &&
      event.kind === 'message-created' &&
      !isExtensionJobEvent(event) &&
      this.#timing.waitingFor(lane) === sender
    ) {
      this.#timing.extendWait(lane)
      return
    }
    const burst = sender === undefined ? undefined : `${lane}\u0000${sender}`
    const strong = this.#triggered(binding, event)
    const mid = strong ? undefined : this.#midSignal(binding, event, lane, timing)
    if (
      !strong &&
      mid === undefined &&
      burst !== undefined &&
      event.kind === 'message-created' &&
      this.#timing.debouncing(burst)
    ) {
      // A plain follow-up from someone whose burst is collecting joins it and restarts the quiet period.
      this.#timing.debounce(
        burst,
        timing.debounceSeconds * 1000,
        timing.debounceMaxSeconds * 1000,
        timing.debounceMaxMessages,
      )
      return
    }
    if (!strong && mid === undefined) {
      if (running)
        await this.#withLane(binding.channelId, binding.agentId, async () => {
          // Recheck inside the lane: the tool or turn may have finished while this message waited.
          if (this.#sessionDriver.canInjectContext) {
            const sessionId = this.#runtimeRepository.getActiveEpisode(binding.channelId, binding.agentId)?.dshSessionId
            if (!sessionId || !this.#sessionDriver.canInjectContext(sessionId)) return
          }
          await this.#admit(binding, event)
        })
      return
    }
    this.#timing.cancelWait(lane)
    const wake = (): Promise<void> =>
      this.#withLane(binding.channelId, binding.agentId, () => this.#wake(binding, event, mid, timing))
    if (
      binding.triggerPolicy === 'smart' &&
      timing.debounceSeconds > 0 &&
      sender !== undefined &&
      event.kind === 'message-created' &&
      !isExtensionJobEvent(event) &&
      !running
    ) {
      // Collected messages stay unadmitted and join the turn the newest one opens.
      this.#timing.debounce(
        burst!,
        timing.debounceSeconds * 1000,
        timing.debounceMaxSeconds * 1000,
        timing.debounceMaxMessages,
        () => {
          void wake().catch((error: unknown) => {
            console.warn(`[nekro-nxt] 频道 ${binding.channelId} 的合并消息没能交给智能体：${String(error)}`)
          })
        },
      )
      return
    }
    await wake()
  }

  async #wake(
    binding: BindingRecord,
    event: ChannelEventRecord,
    mid: MidSignal | undefined,
    timing: ResolvedResponseTiming,
  ): Promise<void> {
    const current = this.#coreRepository.getBinding(binding.channelId)
    if (!current || current.agentId !== binding.agentId || current.paused) return
    if (this.#coreRepository.getChannelEvent(event.id) === undefined) return
    const lane = laneKey(binding.channelId, binding.agentId)
    if (mid !== undefined) this.#timing.recordMidWake(lane)
    if (
      current.triggerPolicy === 'smart' &&
      timing.attentionWake &&
      event.senderMemberId !== undefined &&
      this.#core.describeChannelMember(event.channelId, event.senderMemberId)?.kind === 'member'
    ) {
      this.#timing.noteAttention(lane, event.senderMemberId)
    }
    await this.#admit(current, event, undefined, mid === undefined ? {} : { note: midWakeNote(mid) })
  }

  /** Smart mode's optional wakes: the agent's name or an alias, or someone who was just talking with it. */
  #midSignal(
    binding: BindingRecord,
    event: ChannelEventRecord,
    lane: string,
    timing: ResolvedResponseTiming,
  ): MidSignal | undefined {
    if (binding.triggerPolicy !== 'smart' || binding.paused) return undefined
    if (event.kind !== 'message-created' || event.activityKey !== undefined || event.senderMemberId === undefined)
      return undefined
    if (this.#commands?.excludes(event) || this.#hookDecision(binding, event)?.trigger === 'suppress') return undefined
    if (this.#core.describeChannelMember(event.channelId, event.senderMemberId)?.kind !== 'member') return undefined
    if (!this.#timing.midWakeAvailable(lane, timing.midWakesPerMinute)) return undefined
    if (timing.attentionWake && this.#timing.inAttention(lane, event.senderMemberId, timing.attentionSeconds * 1000)) {
      return { kind: 'attention' }
    }
    if (timing.nameWake) {
      const agent = this.#coreRepository.getAgent(binding.agentId)
      const names = agent === undefined ? [] : [agent.revision.displayName, ...agent.revision.aliases]
      const text = event.parts
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n')
        .toLocaleLowerCase()
      const name = names.find((candidate) => candidate !== '' && text.includes(candidate.toLocaleLowerCase()))
      if (name !== undefined) return { kind: 'name', name }
    }
    return undefined
  }

  #sessionRunning(binding: BindingRecord): boolean {
    const episode = this.#runtimeRepository.getActiveEpisode(binding.channelId, binding.agentId)
    if (episode && this.#deferredRecoveryEpisodes.has(episode.id)) return false
    return episode?.dshSessionId !== undefined && this.#sessionDriver.sessionStatus(episode.dshSessionId) === 'running'
  }

  /**
   * Whether a session opened now should offer `waiting-for-more` at all. Pausing is left out on purpose: it is
   * temporary, and `requestWaitForMore` still refuses while it lasts.
   */
  waitForMoreAvailable(channelId: ChannelId): boolean {
    const binding = this.#coreRepository.getBinding(channelId)
    return binding !== undefined && waitSupported(binding) && resolveResponseTiming(binding.responseTiming).waitEnabled
  }

  /**
   * The agent ended its turn with `waiting-for-more`: wake it once the latest speaker has been quiet for `seconds`,
   * within the channel's limits. Refused when the channel turned waiting off or the turn itself came from a wait.
   */
  requestWaitForMore(input: { readonly episodeId: EpisodeId; readonly seconds: number }): WaitForMoreResult {
    const episode = this.#runtimeRepository.getEpisode(input.episodeId)
    const binding = episode === undefined ? undefined : this.#coreRepository.getBinding(episode.channelId)
    if (episode === undefined || binding === undefined || binding.agentId !== episode.agentId) {
      return { accepted: false, reason: '这个频道已经不由你负责了，直接结束这一轮。' }
    }
    if (binding.paused || !waitSupported(binding)) {
      return { accepted: false, reason: '这个频道现在不会自动叫你，用不了等待，直接回复或者结束这一轮。' }
    }
    const timing = resolveResponseTiming(binding.responseTiming)
    if (!timing.waitEnabled) return { accepted: false, reason: '这个频道关闭了等待，直接回复或者结束这一轮。' }
    const lane = laneKey(binding.channelId, binding.agentId)
    if (this.#timing.blocked(lane)) {
      return { accepted: false, reason: '这一轮是等待结束后开始的，不能再等，现在就回复。' }
    }
    const memberId = this.#timing.lastSpeaker(lane)
    if (memberId === undefined) return { accepted: false, reason: '找不到要等的人，直接回复或者结束这一轮。' }
    const seconds = Math.min(
      timing.waitMaxQuietSeconds,
      Math.max(RESPONSE_WAIT_MIN_QUIET_SECONDS, Math.round(Number.isFinite(input.seconds) ? input.seconds : 0)),
    )
    const displayName = this.#coreRepository.getChannelMember(memberId)?.displayName
    this.#timing.startWait(lane, memberId, seconds * 1000, timing.waitMaxTotalSeconds * 1000, (cause, waitedMs) => {
      void this.#withLane(binding.channelId, binding.agentId, () =>
        this.#endWait(binding.channelId, binding.agentId, memberId, cause, waitedMs, seconds),
      ).catch((error: unknown) => {
        console.warn(`[nekro-nxt] 频道 ${binding.channelId} 的等待结束后没能叫醒智能体：${String(error)}`)
      })
    })
    return { accepted: true, memberId, ...(displayName === undefined ? {} : { displayName }), seconds }
  }

  /** The member the agent is waiting for in a channel, if any. */
  responseWait(channelId: ChannelId): { readonly memberId: ChannelMemberId; readonly until: number } | undefined {
    const binding = this.#coreRepository.getBinding(channelId)
    return binding === undefined ? undefined : this.#timing.waitState(laneKey(channelId, binding.agentId))
  }

  async #endWait(
    channelId: ChannelId,
    agentId: AgentId,
    memberId: ChannelMemberId,
    cause: WaitEndCause,
    waitedMs: number,
    quietSeconds: number,
  ): Promise<void> {
    const binding = this.#coreRepository.getBinding(channelId)
    const channel = this.#coreRepository.getChannel(channelId)
    if (!binding || binding.agentId !== agentId || binding.paused || !channel) return
    const connection = this.#coreRepository.getConnection(channel.connectionId)
    if (!connection) return
    const displayName = this.#coreRepository.getChannelMember(memberId)?.displayName ?? '对方'
    const waitedSeconds = Math.round(waitedMs / 1000)
    const at = this.#timestamp()
    const commit = this.#core.appendInbound({
      connectionId: channel.connectionId,
      channelId,
      adapterKey: connection.adapterKey,
      kind: 'control',
      parts: [
        {
          type: 'text',
          text:
            cause === 'quiet'
              ? `${displayName} 已经 ${quietSeconds} 秒没再说话`
              : `已经等了 ${displayName} ${waitedSeconds} 秒`,
        },
      ],
      platformTimestamp: at,
      receivedAt: at,
      dedupeKey: `response-wait:${agentId}:${memberId}:${at}`,
      facts: { responseWait: { memberId, cause, waitedSeconds, quietSeconds } },
    })
    if (!commit.inserted) return
    this.#publishFact({ channelId, kind: 'inbound', sourceId: commit.event.id })
    // The wait's own fact is no platform message, so the reaction goes on what the member said last.
    const feedbackEvent = this.#coreRepository
      .listChannelEvents(channelId, { limit: 50 })
      .findLast(
        (candidate) =>
          candidate.kind === 'message-created' &&
          candidate.senderMemberId === memberId &&
          candidate.platformMessageId !== undefined,
      )
    await this.#admit(binding, commit.event, undefined, {
      replyRequired: true,
      fromWait: true,
      ...(feedbackEvent === undefined ? {} : { feedbackEvent }),
    })
  }

  /**
   * Runs the agent's inbound hooks once for a committed message. `covered` is the caller's `covers` answer for a whole
   * sweep. Resolves false only when the hooks ran and kept no decision, so the message is still undecided.
   */
  async #decideInboundHooks(binding: BindingRecord, event: ChannelEventRecord, covered?: boolean): Promise<boolean> {
    const hooks = this.#inboundHooks
    // Cheapest checks first: most backlog is plain chat of agents without hooks.
    if (hooks === undefined || event.kind !== 'message-created' || isExtensionJobEvent(event)) return true
    if (!(covered ?? hooks.covers(binding.agentId))) return true
    if (hooks.stored(event.id, binding.agentId) !== undefined || this.#commands?.excludes(event)) return true
    event = this.#commands?.project(event) ?? event
    await hooks.decide({
      binding,
      event,
      defaultTriggered: isTriggered(
        binding,
        event,
        this.#isActivityTriggerAllowed,
        this.#isActivityTriggerEnabledByDefault,
      ),
    })
    // The message was published on commit, before the decision; publish it again so clients show the outcome.
    this.#publishFact({ channelId: event.channelId, kind: 'inbound', sourceId: event.id })
    return hooks.stored(event.id, binding.agentId) !== undefined
  }

  #hookDecision(binding: BindingRecord, event: ChannelEventRecord): InboundHookDecision | undefined {
    return this.#inboundHooks?.stored(event.id, binding.agentId)
  }

  /** Product trigger rule: binding policy, then a stored hook decision, then scheduled jobs that always wake. */
  #triggered(binding: BindingRecord, event: ChannelEventRecord): boolean {
    if (this.#commands?.excludes(event)) return false
    // Pause outranks every automatic path, including jobs and forced hook decisions.
    if (binding.paused) return false
    if (isExtensionJobEvent(event) || isConsoleInput(event)) return binding.triggerPolicy !== 'observe-only'
    const decision = this.#hookDecision(binding, event)
    if (decision?.hidden === true || decision?.trigger === 'suppress') return false
    if (decision?.trigger === 'force') return binding.triggerPolicy !== 'observe-only'
    // The policy rule is pure; the member lookup behind the local-agent check only runs for a would-be trigger.
    if (!isTriggered(binding, event, this.#isActivityTriggerAllowed, this.#isActivityTriggerEnabledByDefault)) {
      return false
    }
    if (this.#isObservedLocalAgentMessage(binding, event)) return false
    return event.activityKey === undefined || this.#activityWakesAgent(event)
  }

  /**
   * An activity wakes the agent only when someone else did it to the agent's own account. What the account does
   * itself (a reaction, a poke, a recall) comes back from the platform as an activity too; letting it trigger would
   * loop. A burst of activities is capped so a missed case still cannot loop.
   */
  #activityWakesAgent(event: ChannelEventRecord): boolean {
    const isSelf = (memberId: unknown): boolean => {
      const parsed = ChannelMemberIdSchema.safeParse(memberId)
      return parsed.success && this.#core.describeChannelMember(event.channelId, parsed.data)?.kind === 'self'
    }
    if (event.senderMemberId !== undefined && isSelf(event.senderMemberId)) return false
    const directedAt = this.#activityDirectedAt(event.channelId, event.activityKey!)
    if (directedAt === 'member' && !isSelf(event.facts?.['targetMemberId'])) return false
    if (directedAt === 'message') {
      const channel = this.#coreRepository.getChannel(event.channelId)
      const target =
        channel === undefined || event.targetLogicalMessageId === undefined
          ? undefined
          : this.#coreRepository.resolveLogicalMessage(
              channel.connectionId,
              event.channelId,
              event.targetLogicalMessageId,
            )
      if (target?.authoredByAgent !== true) return false
    }
    const recent = (this.#activityWakes.get(event.channelId) ?? []).filter(
      (wake) => wake.at > event.receivedAt - ACTIVITY_WAKE_WINDOW_MS,
    )
    if (recent.some((wake) => wake.eventId === event.id)) return true
    if (recent.length >= ACTIVITY_WAKE_LIMIT) return false
    recent.push({ eventId: event.id, at: event.receivedAt })
    this.#activityWakes.set(event.channelId, recent)
    return true
  }

  /**
   * Another agent on this host speaking in the same group stays context unless it addresses this agent, so two agents
   * that both answer every message do not answer each other forever.
   */
  #isObservedLocalAgentMessage(binding: BindingRecord, event: ChannelEventRecord): boolean {
    if (binding.localAgentMessages === 'trigger' || event.senderMemberId === undefined) return false
    if (event.facts?.['mentionedBot'] === true || event.facts?.['replyToBot'] === true) return false
    return this.#core.describeChannelMember(event.channelId, event.senderMemberId)?.kind === 'local-account'
  }

  /** A scheduled job or an internal console input may wake the agent without obliging it to speak. */
  #replyRequired(binding: BindingRecord, events: readonly ChannelEventRecord[]): boolean {
    return events.some(
      (event) => !isExtensionJobEvent(event) && !isConsoleInput(event) && this.#triggered(binding, event),
    )
  }

  #visibleEvents(binding: BindingRecord, events: readonly ChannelEventRecord[]): readonly ChannelEventRecord[] {
    return events
      .filter((event) => !this.#commands?.excludes(event) && this.#hookDecision(binding, event)?.hidden !== true)
      .map((event) => this.#commands?.project(event) ?? event)
  }

  #annotations(
    binding: BindingRecord,
    events: readonly ChannelEventRecord[],
  ): ReadonlyMap<ChannelEventId, readonly InboundAnnotation[]> {
    const annotations = new Map<ChannelEventId, readonly InboundAnnotation[]>()
    for (const event of events) {
      const decision = this.#hookDecision(binding, event)
      const notes = [
        ...(decision?.hostAnnotations ?? []),
        ...(decision?.annotation === undefined || decision.annotation === ''
          ? []
          : [{ label: EXTENSION_ANNOTATION_LABEL, text: decision.annotation }]),
      ]
      if (notes.length > 0) annotations.set(event.id, notes)
    }
    return annotations
  }

  /** Reopens admission and sweeps durable backlog; repeat after repairing an Agent quarantine. */
  openAdmission(): Promise<void> {
    if (this.#admissionState === 'disposed') return Promise.reject(new Error('Channel Runtime is disposed.'))
    if (this.#openingAdmission !== undefined) return this.#openingAdmission
    const wasClosed = this.#admissionState === 'closed'
    this.#admissionState = 'opening'
    const opening = (async () => {
      try {
        // Persisted Admissions must be reconciled before new inbound can enter their lane.
        const sweeps: BacklogSweeps = new Map()
        const failedLanes = new Set<string>()
        await this.#recover(!wasClosed, sweeps, failedLanes)
        if (this.#admissionState === 'disposed') return
        this.#admissionState = 'open'
        const lanes = this.#coreRepository.listConnectionIdsByAdapter().flatMap((connectionId) =>
          this.#coreRepository.listChannelIdsByConnection(connectionId).flatMap((channelId) => {
            const binding = this.#coreRepository.getBinding(channelId)
            if (
              !binding ||
              !this.#canAdmitAgent(binding.agentId) ||
              failedLanes.has(laneKey(channelId, binding.agentId))
            )
              return []
            return [
              this.#recoverLane(channelId, binding.agentId, failedLanes, () =>
                this.#recoverTriggeredBacklog(channelId, binding.agentId, sweeps),
              ),
            ]
          }),
        )
        const outcomes = await Promise.allSettled(lanes)
        const failures = outcomes
          .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
          .map((result): unknown => result.reason)
        if (failures.length) throw new AggregateError(failures, 'Unable to open Channel admission.')
      } catch (error) {
        if (this.#admissionState !== 'disposed') this.#admissionState = 'closed'
        throw error
      }
    })()
    this.#openingAdmission = opening
    void opening
      .finally(() => {
        if (this.#openingAdmission === opening) this.#openingAdmission = undefined
      })
      .catch(() => undefined)
    return opening
  }

  /** Close the gate synchronously, then wait for admitted work and feedback cleanup to settle. */
  dispose(): Promise<void> {
    if (this.#disposing !== undefined) return this.#disposing
    this.#admissionState = 'disposed'
    this.#timing.dispose()
    this.#disposing = (async () => {
      await Promise.allSettled([
        ...(this.#openingAdmission === undefined ? [] : [this.#openingAdmission]),
        ...this.#bindingTransitions.values(),
        ...this.#lanes.values(),
      ])
      await this.#feedback.stopProcessingFeedback()
      this.#factListeners.clear()
    })()
    return this.#disposing
  }

  #runtimeAdmissionOpen(): boolean {
    return this.#admissionState !== 'closed' && this.#admissionState !== 'disposed'
  }

  #admissionAllowed(agentId: AgentId): boolean {
    return this.#runtimeAdmissionOpen() && this.#canAdmitAgent(agentId)
  }

  async recoverProcessingFeedback(): Promise<void> {
    for (const connectionId of this.#coreRepository.listConnectionIdsByAdapter())
      await this.#interactions.ensureInteractionsLoaded(connectionId)
    await this.#feedback.recoverProcessingFeedback()
  }

  async stopProcessingFeedback(): Promise<void> {
    await this.#feedback.stopProcessingFeedback()
  }

  /** The host's own view of processing feedback on a Connection: undefined while nothing has gone wrong. */
  processingFeedbackStatus(connectionId: ConnectionId): AdapterCapabilityState | undefined {
    return this.#feedback.status(connectionId)
  }

  subscribeProcessingFeedbackStatus(listener: (connectionId: ConnectionId) => void): () => void {
    return this.#feedback.subscribeStatus(listener)
  }

  /** Waits for all current Session work on the supplied Connections to reach an idle checkpoint. */
  async waitUntilConnectionsSafe(connectionIds: readonly ConnectionId[]): Promise<void> {
    const seen = new Set<string>()
    const waits = connectionIds.flatMap((connectionId) =>
      this.#coreRepository.listChannelIdsByConnection(connectionId).flatMap((channelId) => {
        const binding = this.#coreRepository.getBinding(channelId)
        if (!binding) return []
        const key = `${channelId}\u0000${binding.agentId}`
        if (seen.has(key)) return []
        seen.add(key)
        return [
          this.#withLane(channelId, binding.agentId, async () => {
            const episode = this.#runtimeRepository.getActiveEpisode(channelId, binding.agentId)
            if (episode?.dshSessionId !== undefined) {
              await (this.#sessionDriver.whenIdle?.(episode.dshSessionId) ?? Promise.resolve())
            }
          }),
        ]
      }),
    )
    const outcomes = await Promise.allSettled(waits)
    const failures = outcomes
      .filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
      .map((outcome): unknown => outcome.reason)
    if (failures.length) throw new AggregateError(failures, 'Adapter connections could not quiesce.')
  }
  retractChannelMessage(input: {
    readonly episodeId: EpisodeId
    readonly logicalMessageId: LogicalMessageId
    readonly clientRequestId: string
  }): Promise<ChannelInteractionResult> {
    return this.#interactions.retractChannelMessage(input)
  }

  nudgeChannelMember(input: {
    readonly episodeId: EpisodeId
    readonly memberId: ChannelMemberId
    readonly clientRequestId: string
  }): Promise<ChannelInteractionResult> {
    return this.#interactions.nudgeChannelMember(input)
  }

  invokeChannelPlatformAction(input: {
    readonly episodeId: EpisodeId
    readonly action: string
    readonly args: Readonly<Record<string, JsonValue>>
    readonly clientRequestId: string
  }): Promise<ChannelInteractionResult> {
    return this.#interactions.invokeChannelPlatformAction(input)
  }

  invokeChannelRawApi(input: {
    readonly episodeId: EpisodeId
    readonly api: string
    readonly params: Readonly<Record<string, JsonValue>>
    readonly clientRequestId: string
  }): Promise<ChannelInteractionResult> {
    return this.#interactions.invokeChannelRawApi(input)
  }

  subscribeFacts(listener: (fact: ChannelFact) => void): () => void {
    this.#factListeners.add(listener)
    return () => this.#factListeners.delete(listener)
  }

  publishInboundFact(event: ChannelEventRecord): void {
    this.#publishFact({ channelId: event.channelId, kind: 'inbound', sourceId: event.id })
  }

  sendHostNotice(input: Parameters<ChannelDelivery['sendHostNotice']>[0]): Promise<SendMessageResult> {
    return this.#delivery.sendHostNotice(input)
  }

  sendCommandReply(input: Parameters<ChannelDelivery['sendCommandReply']>[0]): Promise<SendMessageResult> {
    return this.#delivery.sendCommandReply(input)
  }

  /**
   * Pauses or resumes every automatic response in the Channel without touching the response rule. Pausing also
   * stops the current turn so it takes effect at once; resuming never replays stopped work. Runs in the same lane as
   * rebinding and admissions and retains the binding generation when the caller passes it.
   */
  async setPaused(
    channelId: ChannelId,
    paused: boolean,
    options: { readonly boundAt?: number; readonly guard?: () => void } = {},
  ): Promise<{ readonly paused: boolean; readonly changed: boolean; readonly stopped: boolean }> {
    const binding = this.#coreRepository.getBinding(channelId)
    if (!binding) {
      options.guard?.()
      throw new Error('频道还没有绑定智能体。')
    }
    return this.#withLane(channelId, binding.agentId, async () => {
      options.guard?.()
      const current = this.#coreRepository.getBinding(channelId)
      if (
        !current ||
        current.agentId !== binding.agentId ||
        (options.boundAt !== undefined && current.boundAt !== options.boundAt)
      )
        throw new Error('频道绑定已变化，请重新操作。')
      const changed = current.paused !== paused
      if (changed) this.#coreRepository.replaceBinding({ ...current, paused })
      if (paused) this.#timing.clearLane(laneKey(channelId, current.agentId))
      const stopped = paused
        ? (await this.#interruptActiveTurn(channelId, current.agentId)).result === 'stopped'
        : false
      return { paused, changed, stopped }
    })
  }

  async replaceBinding(input: {
    readonly channelId: ChannelId
    readonly agentId: AgentId
    readonly triggerPolicy: BindingRecord['triggerPolicy']
    readonly processingFeedback?: BindingRecord['processingFeedback']
    readonly localAgentMessages?: BindingRecord['localAgentMessages']
    readonly activityTriggerOverrides?: BindingRecord['activityTriggerOverrides']
    readonly responseTiming?: BindingRecord['responseTiming']
  }): Promise<BindingRecord> {
    if (input.activityTriggerOverrides !== undefined)
      this.#validateActivityTriggerOverrides(input.channelId, input.activityTriggerOverrides)
    return this.#withBindingTransition(input.channelId, async () => {
      const current = this.#coreRepository.getBinding(input.channelId)
      const laneAgentId = current?.agentId ?? input.agentId
      return this.#withLane(input.channelId, laneAgentId, async () => {
        if (current !== undefined && current.agentId !== input.agentId) {
          const episode = this.#runtimeRepository.getActiveEpisode(input.channelId, current.agentId)
          if (episode?.dshSessionId !== undefined) {
            this.#feedback.markEndReason(episode.id, 'cancelled')
            await this.#sessionDriver.cancelSession(episode.dshSessionId, 'binding-replaced')
            await this.#feedback.cleanupEpisodeFeedback(episode.id)
            this.#runtimeRepository.closeEpisode(
              episode.id,
              'binding-replaced',
              episode.lastAdmittedEventId ?? episode.openedAtEventId,
              this.#timestamp(),
            )
          }
        }
        const next = this.#core.replaceBinding({
          ...input,
          processingFeedback: input.processingFeedback ?? current?.processingFeedback ?? 'auto',
          localAgentMessages: input.localAgentMessages ?? current?.localAgentMessages ?? 'observe',
          activityTriggerOverrides: input.activityTriggerOverrides ?? current?.activityTriggerOverrides ?? {},
          responseTiming: input.responseTiming ?? current?.responseTiming ?? {},
        })
        this.#timing.clearLane(laneKey(input.channelId, laneAgentId))
        return next
      })
    })
  }

  async clearBinding(channelId: ChannelId): Promise<void> {
    await this.#withBindingTransition(channelId, async () => {
      const current = this.#coreRepository.getBinding(channelId)
      if (!current) return
      await this.#withLane(channelId, current.agentId, async () => {
        this.#timing.clearLane(laneKey(channelId, current.agentId))
        const episode = this.#runtimeRepository.getActiveEpisode(channelId, current.agentId)
        if (episode?.status === 'active' && episode.dshSessionId !== undefined) {
          this.#feedback.markEndReason(episode.id, 'cancelled')
          await this.#sessionDriver.cancelSession(episode.dshSessionId, 'stopped')
          await this.#feedback.cleanupEpisodeFeedback(episode.id)
          this.#runtimeRepository.closeEpisode(
            episode.id,
            'stopped',
            episode.lastAdmittedEventId ?? episode.openedAtEventId,
            this.#timestamp(),
          )
        }
        this.#core.clearBinding(channelId)
      })
    })
  }

  /** Stops the live lane while preserving the Channel and its Binding for a later Connection restore. */
  async suspendChannel(channelId: ChannelId): Promise<void> {
    await this.#withBindingTransition(channelId, async () => {
      const current = this.#coreRepository.getBinding(channelId)
      if (!current) return
      await this.#withLane(channelId, current.agentId, async () => {
        const episode = this.#runtimeRepository.getActiveEpisode(channelId, current.agentId)
        if (episode?.dshSessionId !== undefined) {
          this.#feedback.markEndReason(episode.id, 'cancelled')
          await this.#sessionDriver.cancelSession(episode.dshSessionId, 'stopped')
          await this.#feedback.cleanupEpisodeFeedback(episode.id)
        }
        if (episode !== undefined) {
          this.#runtimeRepository.closeEpisode(
            episode.id,
            'stopped',
            episode.lastAdmittedEventId ?? episode.openedAtEventId,
            this.#timestamp(),
          )
        }
      })
    })
  }

  /** Stops the live lane before removing a Channel from active product state. */
  async deleteChannel(channelId: ChannelId): Promise<void> {
    await this.#withBindingTransition(channelId, async () => {
      if (!this.#coreRepository.getChannel(channelId)) throw new Error(`Unknown channel: ${channelId}`)
      const current = this.#coreRepository.getBinding(channelId)
      if (!current) {
        this.#core.deleteChannel(channelId)
        return
      }
      await this.#withLane(channelId, current.agentId, async () => {
        const episode = this.#runtimeRepository.getActiveEpisode(channelId, current.agentId)
        if (episode?.dshSessionId !== undefined) {
          this.#feedback.markEndReason(episode.id, 'cancelled')
          await this.#sessionDriver.cancelSession(episode.dshSessionId, 'channel-deleted')
          await this.#feedback.cleanupEpisodeFeedback(episode.id)
        }
        if (episode !== undefined) {
          this.#runtimeRepository.closeEpisode(
            episode.id,
            'channel-deleted',
            episode.lastAdmittedEventId ?? episode.openedAtEventId,
            this.#timestamp(),
          )
        }
        this.#core.deleteChannel(channelId)
      })
    })
  }
  /**
   * Stops the channel's live conversation, then runs `purge` while no message can be admitted, so 「彻底清除」 never
   * races a turn that is still writing to the conversation it removes. The Binding stays; the next message opens a
   * fresh Episode. `guard` runs inside the lane before anything is stopped and may refuse by throwing.
   */
  async purgeChannelHistory<T>(channelId: ChannelId, purge: () => Promise<T>, guard?: () => void): Promise<T> {
    return this.#withBindingTransition(channelId, async () => {
      if (!this.#coreRepository.getChannel(channelId)) throw new Error(`Unknown channel: ${channelId}`)
      const current = this.#coreRepository.getBinding(channelId)
      const run = async (): Promise<T> => {
        guard?.()
        this.#activityWakes.delete(channelId)
        if (current !== undefined) {
          this.#timing.clearLane(laneKey(channelId, current.agentId))
          const episode = this.#runtimeRepository.getActiveEpisode(channelId, current.agentId)
          if (episode?.dshSessionId !== undefined) {
            this.#feedback.markEndReason(episode.id, 'cancelled')
            await this.#sessionDriver.cancelSession(episode.dshSessionId, 'context-cleared')
            await this.#feedback.cleanupEpisodeFeedback(episode.id)
          }
          if (episode !== undefined) {
            this.#runtimeRepository.closeEpisode(
              episode.id,
              'context-cleared',
              episode.lastAdmittedEventId ?? episode.openedAtEventId,
              this.#timestamp(),
            )
            this.#deferredRecoveryEpisodes.delete(episode.id)
          }
        }
        return purge()
      }
      return current === undefined ? run() : this.#withLane(channelId, current.agentId, run)
    })
  }

  async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
    const result = await this.#delivery.sendMessage(input)
    if (result.status === 'sent' || result.status === 'partially-sent') {
      const episode = this.#runtimeRepository.getEpisode(input.episodeId)
      const binding = episode === undefined ? undefined : this.#coreRepository.getBinding(episode.channelId)
      if (episode !== undefined && binding?.agentId === episode.agentId) {
        this.#timing.agentSpoke(
          laneKey(episode.channelId, episode.agentId),
          resolveResponseTiming(binding.responseTiming).attentionSeconds * 1000,
        )
      }
    }
    return result
  }

  /** Admit the administrator's input as a durable control event, without a platform sender or delivery. */
  async postConsoleInput(input: {
    readonly channelId: ChannelId
    readonly parts: readonly MessagePart[]
    readonly clientRequestId?: string
  }): Promise<InboundCommitResult> {
    const channel = this.#coreRepository.getChannel(input.channelId)
    if (!channel || channel.kind === 'internal') throw new Error('内部消息只用于外部频道。')
    const binding = this.#coreRepository.getBinding(channel.id)
    if (!binding) throw new Error('这个频道尚未绑定智能体。')
    if (binding.paused || binding.triggerPolicy === 'observe-only' || !this.#admissionAllowed(binding.agentId))
      throw new Error('当前智能体无法处理内部消息。')
    const connection = this.#coreRepository.getConnection(channel.connectionId)
    if (!connection) throw new Error('频道连接不存在。')
    const now = this.#timestamp()
    const commit = this.#core.appendInbound(
      this.#sanitizeInbound({
        connectionId: channel.connectionId,
        channelId: channel.id,
        adapterKey: connection.adapterKey,
        kind: 'control',
        parts: [...input.parts],
        assetOccurrences: input.parts.flatMap((part, partIndex) =>
          messagePartAssetIds(part).map((assetId) => ({ partIndex, assetId })),
        ),
        platformTimestamp: now,
        receivedAt: now,
        dedupeKey: `console-input:${channel.id}:${input.clientRequestId ?? this.#nextUlid()}`,
        facts: { consoleInput: true },
      }),
    )
    if (commit.inserted) {
      this.#publishFact({ channelId: channel.id, kind: 'inbound', sourceId: commit.event.id })
      await this.#route(binding, commit.event)
    }
    return { channelEventId: commit.event.id, inserted: commit.inserted }
  }

  async sendAdminConsoleMessage(input: {
    readonly channelId: ChannelId
    readonly parts: readonly MessagePart[]
    readonly channelOnly?: boolean
    readonly clientRequestId?: string
    readonly signal?: AbortSignal
  }): Promise<SendMessageResult> {
    const channel = this.#coreRepository.getChannel(input.channelId)
    if (!channel) throw new Error(`Unknown channel: ${input.channelId}`)
    if (channel.kind === 'internal') {
      throw new Error('Web channels accept inbound conversation, not robot-account delivery.')
    }
    const binding = this.#coreRepository.getBinding(channel.id)
    if (!binding) throw new Error('Channel has no Binding.')
    const adapter = this.#resolveAdapter(channel.connectionId)
    if (!adapter) throw new Error(`Connection adapter is not running: ${channel.connectionId}`)
    if (!adapter.capabilities.outbound.proactiveSend) {
      throw new Error('Adapter does not allow proactive send.')
    }
    return this.#withLane(channel.id, binding.agentId, async () => {
      // The Outbox keeps the delivery and its receipt. No session, attention window or model input is created.
      if (input.channelOnly) {
        return this.#delivery.sendHostNotice({
          channelId: channel.id,
          noticeKey: `console-isolated:${channel.id}:${input.clientRequestId ?? this.#nextUlid()}`,
          sourceTurnId: ISOLATED_CONSOLE_SOURCE_TURN,
          parts: input.parts,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      }
      const openedAt = this.#consoleOpenedAtEvent(channel)
      const episode = await this.#ensureActiveEpisode(binding, openedAt)
      const result = await this.sendMessage({
        episodeId: episode.id,
        parts: input.parts,
        sourceTurnId: ADMIN_CONSOLE_SOURCE_TURN,
        ...(input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      if (
        episode.dshSessionId &&
        (result.status === 'sent' || result.status === 'partially-sent' || result.status === 'unknown')
      ) {
        await this.#sessionDriver.notifyConsoleOutbound({
          dshSessionId: episode.dshSessionId,
          channelId: channel.id,
          logicalMessageId: result.logicalMessageId,
          parts: input.parts,
        })
      }
      return result
    })
  }

  /** Retry only the selected binding. Recheck the failure after queued work, never replay a settled request. */
  async retrySession(channelId: ChannelId, agentId: AgentId, stillFailed: () => boolean): Promise<boolean> {
    return this.#withLane(channelId, agentId, async () => {
      const binding = this.#coreRepository.getBinding(channelId)
      if (
        binding?.agentId !== agentId ||
        binding.paused ||
        binding.triggerPolicy === 'observe-only' ||
        this.#admissionState !== 'open' ||
        !this.#canAdmitAgent(agentId) ||
        !stillFailed()
      )
        return false
      try {
        const current = this.#runtimeRepository.getActiveEpisode(channelId, agentId)
        if (current && !(await this.#resumeEpisode(current))) return false
        await this.#recoverTriggeredBacklog(channelId, agentId)
        return this.#runtimeRepository.getActiveEpisode(channelId, agentId)?.status === 'active' && !stillFailed()
      } catch (error) {
        this.#deferRecovery(channelId, agentId, error)
        return false
      }
    })
  }

  recover(): Promise<RuntimeRecoveryReport> {
    return this.#recover()
  }

  // Keep the failure inside the lane. Repository-wide scans and storage failures still fail activation.
  async #recoverLane(channelId: ChannelId, agentId: AgentId, failed: Set<string>, run: () => Promise<void>) {
    await this.#withLane(channelId, agentId, async () => {
      try {
        await run()
      } catch (error) {
        if (error instanceof Error && 'code' in error && String(error.code).includes('SQLITE')) throw error
        failed.add(laneKey(channelId, agentId))
        this.#deferRecovery(channelId, agentId, error)
      }
    })
  }

  #deferRecovery(channelId: ChannelId, agentId: AgentId, error: unknown) {
    const pending = this.#runtimeRepository.getActiveEpisode(channelId, agentId)
    if (pending) this.#deferredRecoveryEpisodes.add(pending.id)
    if (error instanceof SessionOpenTimeout) return
    console.error(`[nekro-nxt] 频道 ${channelId} 的会话 ${pending?.id ?? ''} 恢复失败：`, error)
    if (!(error instanceof SessionModelUnavailableError))
      this.#sessionDriver.recoveryIssue?.(
        channelId,
        agentId,
        '会话未能恢复。消息已保留，下次收到请求时会重试。请查看服务日志。',
      )
  }

  async #recover(
    onlyDeferred = false,
    sweeps?: BacklogSweeps,
    failedLanes = new Set<string>(),
  ): Promise<RuntimeRecoveryReport> {
    const report = {
      resumedEpisodes: 0,
      recoveredAdmissions: 0,
      recoveredOutbounds: 0,
      unknownDeliveries: 0,
    }
    if (this.#admissionState === 'closed' || this.#admissionState === 'disposed') return report
    for (const recoverable of this.#runtimeRepository.listRecoverableEpisodes()) {
      if (onlyDeferred && !this.#deferredRecoveryEpisodes.has(recoverable.id)) continue
      await this.#recoverLane(recoverable.channelId, recoverable.agentId, failedLanes, async () => {
        const current = this.#runtimeRepository.getActiveEpisode(recoverable.channelId, recoverable.agentId)
        if (current?.id !== recoverable.id) return
        const episode = await this.#resumeEpisode(current, report)
        if (episode) await this.#recoverTriggeredBacklog(episode.channelId, episode.agentId, sweeps)
      })
    }

    if (onlyDeferred) return report
    for (const outboundId of this.#runtimeRepository.listUnsettledOutboundIds()) {
      if (!this.#runtimeAdmissionOpen()) break
      const result = await this.#delivery.dispatchOutbound(outboundId, new AbortController().signal)
      report.recoveredOutbounds += 1
      report.unknownDeliveries += result.unknownDeliveries
    }
    return report
  }

  /** Called inside the channel lane, both at startup and on a later wake. Reconcile existing
   * admissions before deciding which new messages still need a turn. */
  async #resumeEpisode(
    recoverable: EpisodeRecord,
    report?: { resumedEpisodes: number; recoveredAdmissions: number },
  ): Promise<EpisodeRecord | undefined> {
    if (!this.#admissionAllowed(recoverable.agentId)) {
      this.#deferredRecoveryEpisodes.add(recoverable.id)
      return
    }
    let episode = recoverable
    const handoff = this.#runtimeRepository.getEpisodeHandoffTo(episode.id)
    const recoverableAdmissions = this.#runtimeRepository.listRecoverableAdmissions(episode.id)
    if (episode.status === 'opening' && handoff !== undefined) {
      const previous = this.#runtimeRepository.getEpisode(handoff.fromEpisodeId)
      if (previous?.dshSessionId !== undefined) {
        this.#feedback.markEndReason(previous.id, 'cancelled')
        await this.#sessionDriver.cancelSession(previous.dshSessionId, previous.closeReason ?? 'manual')
        await this.#feedback.cleanupEpisodeFeedback(previous.id)
      }
    }
    const recentEvents =
      handoff?.recentEventIds
        .map((eventId) => this.#coreRepository.getChannelEvent(eventId))
        .filter((event): event is ChannelEventRecord => event !== undefined) ?? []
    let dshSessionId: string
    let rolledOver = false
    try {
      dshSessionId = await this.#openSession({
        episodeId: episode.id,
        channelId: episode.channelId,
        agentId: episode.agentId,
        agentRevisionId: episode.agentRevisionId,
        ...(handoff === undefined
          ? {}
          : {
              handoff: {
                id: handoff.id,
                fromEpisodeId: handoff.fromEpisodeId,
                sourceEventIds: handoff.sourceEventIds,
                createdAt: handoff.createdAt,
                provider: handoff.provider,
                model: handoff.model,
                summary: handoff.summary,
                recentEvents,
              },
            }),
      })
    } catch (error) {
      if (error instanceof SessionModelUnavailableError) {
        const resumed = await this.#handOffUnresumable(episode, error)
        if (resumed === undefined) throw error
        if (resumed.dshSessionId === undefined) throw new Error(`Handed-off Episode has no Session: ${resumed.id}`)
        episode = resumed
        dshSessionId = resumed.dshSessionId
        rolledOver = true
      } else {
        if (!(error instanceof UnrecoverableSessionError)) throw error
        console.error(`[nekro-nxt] 频道 ${episode.channelId} 的对话记录无法读取，已结束这段对话：`, error)
        this.#feedback.markEndReason(episode.id, 'cancelled')
        await this.#feedback.cleanupEpisodeFeedback(episode.id)
        this.#runtimeRepository.closeEpisode(
          episode.id,
          'unrecoverable-session',
          episode.lastAdmittedEventId ?? episode.openedAtEventId,
          this.#timestamp(),
        )
        this.#deferredRecoveryEpisodes.delete(episode.id)
        return
      }
    }
    // A handed-off Episode is already active; the old one's pending input follows it below.
    if (!rolledOver && episode.status === 'opening') {
      episode = this.#runtimeRepository.activateEpisode(episode.id, dshSessionId)
    } else if (!rolledOver && episode.dshSessionId !== dshSessionId) {
      throw new Error(`Recovered DSH Session identity changed for Episode ${episode.id}.`)
    }
    if (report) report.resumedEpisodes += 1

    for (const admission of recoverableAdmissions) {
      if (!this.#admissionAllowed(episode.agentId)) {
        this.#deferredRecoveryEpisodes.add(episode.id)
        return
      }
      if (admission.state === 'pending') this.#runtimeRepository.claimAdmission(admission.id)
      const existing = this.#sessionDriver.findAdmissionMessage(dshSessionId, admission.id)
      const lastEventId = admission.eventIds.at(-1)
      if (!lastEventId) throw new Error(`Recoverable Admission has no Channel Events: ${admission.id}`)
      if (existing) {
        this.#runtimeRepository.completeAdmission(admission.id, existing, lastEventId)
        if (report) report.recoveredAdmissions += 1
        continue
      }
      const events = admission.eventIds.map((id) => {
        const event = this.#coreRepository.getChannelEvent(id)
        if (!event) throw new Error(`Admission references a missing Channel Event: ${id}`)
        if (event.channelId !== episode.channelId) throw new Error(`Admission references a different channel: ${id}`)
        return event
      })
      const binding = this.#coreRepository.getBinding(episode.channelId)
      const current = binding?.agentId === episode.agentId ? binding : undefined
      const visible = current === undefined ? events : this.#visibleEvents(current, events)
      const annotations = current === undefined ? new Map() : this.#annotations(current, visible)
      const result = await this.#sessionDriver.admit({
        dshSessionId,
        admissionId: admission.id,
        events: visible,
        mode: admission.mode,
        ...(admission.triggerEventId === undefined ? {} : { triggerEventId: admission.triggerEventId }),
        replyRequired: current !== undefined && this.#replyRequired(current, visible),
        ...(annotations.size === 0 ? {} : { annotations }),
      })
      this.#runtimeRepository.completeAdmission(admission.id, result.dshMessageId, lastEventId)
      if (report) report.recoveredAdmissions += 1
    }
    this.#sessionDriver.recoveryIssue?.(episode.channelId, episode.agentId)
    this.#deferredRecoveryEpisodes.delete(recoverable.id)
    this.#deferredRecoveryEpisodes.delete(episode.id)
    return episode
  }

  async stopEpisode(
    episodeId: EpisodeId,
    reason: Extract<EpisodeCloseReason, 'permission-revoked' | 'stopped'> = 'stopped',
  ): Promise<EpisodeRecord> {
    const initial = this.#runtimeRepository.getEpisode(episodeId)
    if (!initial) throw new Error(`Unknown Episode: ${episodeId}`)
    return this.#withLane(initial.channelId, initial.agentId, async () => {
      const episode = this.#runtimeRepository.getEpisode(episodeId)
      if (!episode || episode.status !== 'active' || !episode.dshSessionId) {
        throw new Error(`Episode is not active: ${episodeId}`)
      }
      this.#feedback.markEndReason(episode.id, 'cancelled')
      await this.#sessionDriver.cancelSession(episode.dshSessionId, reason)
      await this.#feedback.cleanupEpisodeFeedback(episode.id)
      return this.#runtimeRepository.closeEpisode(
        episode.id,
        reason,
        episode.lastAdmittedEventId ?? episode.openedAtEventId,
        this.#timestamp(),
      )
    })
  }

  /**
   * Stops the bound Agent's current turn in this Channel without resetting its context. Admitted input stays
   * queued for the next turn. An idle Channel reports `idle` instead of failing.
   */
  async stopCurrentTurn(
    channelId: ChannelId,
    expectedEpisodeId?: EpisodeId,
    guard?: () => void,
  ): Promise<{
    readonly result: 'stopped' | 'idle'
    readonly episodeId?: EpisodeId
    readonly retainedPending: number
  }> {
    const binding = this.#coreRepository.getBinding(channelId)
    if (!binding) {
      guard?.()
      return { result: 'idle', retainedPending: 0 }
    }
    return this.#withLane(channelId, binding.agentId, async () => {
      guard?.()
      return this.#interruptActiveTurn(channelId, binding.agentId, expectedEpisodeId)
    })
  }

  /** The body of `stopCurrentTurn`; callers already hold the Channel lane. */
  async #interruptActiveTurn(
    channelId: ChannelId,
    agentId: AgentId,
    expectedEpisodeId?: EpisodeId,
  ): Promise<{
    readonly result: 'stopped' | 'idle'
    readonly episodeId?: EpisodeId
    readonly retainedPending: number
  }> {
    const episode = this.#runtimeRepository.getActiveEpisode(channelId, agentId)
    if (expectedEpisodeId !== undefined && episode?.id !== expectedEpisodeId) {
      throw new ChannelStopConflictError('频道上下文已发生变化，请刷新后重试。')
    }
    if (!episode || episode.status !== 'active' || episode.dshSessionId === undefined) {
      return { result: 'idle' as const, retainedPending: 0 }
    }
    if (this.#sessionDriver.sessionStatus(episode.dshSessionId) === 'idle') {
      return {
        result: 'idle' as const,
        episodeId: episode.id,
        retainedPending: this.#sessionDriver.listPendingAdmissions(episode.dshSessionId).length,
      }
    }
    this.#feedback.markEndReason(episode.id, 'cancelled')
    const outcome = await this.#sessionDriver.interruptTurn(episode.dshSessionId, 'stopped-by-administrator')
    return {
      result: outcome.interrupted ? ('stopped' as const) : ('idle' as const),
      episodeId: episode.id,
      retainedPending: outcome.retainedPending,
    }
  }

  /** Fails before any state change when the Outbound cannot be dispatched again now. */
  assertOutboundDispatchable(id: OutboundIntentId): void {
    const snapshot = this.#runtimeRepository.getOutbound(id)
    const episode =
      snapshot.intent.episodeId === undefined
        ? undefined
        : this.#runtimeRepository.getEpisode(snapshot.intent.episodeId)
    const channelId = snapshot.intent.channelId ?? episode?.channelId
    const channel = channelId === undefined ? undefined : this.#coreRepository.getChannel(channelId)
    if (!channel) throw new Error('这条消息所属的频道已不存在。')
    if (!this.#resolveAdapter(channel.connectionId)) throw new Error('平台连接当前未运行，暂时无法重新发送。')
  }

  /** Dispatches an Outbound that an administrator returned to `planned`; idempotent through the delivery states. */
  async redispatchOutbound(id: OutboundIntentId): Promise<OutboundSnapshot> {
    return (await this.#delivery.dispatchOutbound(id, new AbortController().signal)).snapshot
  }

  /** Re-announces an Outbound so clients refresh its projection after an administrator resolution. */
  publishOutboundFact(id: OutboundIntentId): void {
    const intent = this.#runtimeRepository.getOutbound(id).intent
    const episode = intent.episodeId === undefined ? undefined : this.#runtimeRepository.getEpisode(intent.episodeId)
    const channelId = intent.channelId ?? episode?.channelId
    if (channelId) this.#publishFact({ channelId, kind: 'outbound', sourceId: id })
  }

  /** Admitted input waiting in the bound Agent's live Session, in DSH consumption order. */
  listPendingContext(channelId: ChannelId): {
    readonly episodeId?: EpisodeId
    readonly items: readonly {
      readonly admissionId: AdmissionId
      readonly target: 'next-step' | 'next-turn'
      readonly events: readonly ChannelEventRecord[]
    }[]
  } {
    const binding = this.#coreRepository.getBinding(channelId)
    const episode =
      binding === undefined ? undefined : this.#runtimeRepository.getActiveEpisode(channelId, binding.agentId)
    if (!episode || episode.status !== 'active' || episode.dshSessionId === undefined) return { items: [] }
    return {
      episodeId: episode.id,
      items: this.#sessionDriver.listPendingAdmissions(episode.dshSessionId).map((item) => ({
        admissionId: item.admissionId,
        target: item.target,
        events: item.channelEventIds.flatMap((eventId) => {
          const event = this.#coreRepository.getChannelEvent(eventId)
          return event === undefined || event.channelId !== channelId ? [] : [event]
        }),
      })),
    }
  }

  async rolloverEpisode(episodeId: EpisodeId): Promise<EpisodeRecord> {
    return this.#rolloverEpisodeWithReason(episodeId, 'manual')
  }

  /**
   * Immediately cancels the current run, then either closes without handoff or
   * opens a compacted handoff Episode. Channel facts remain durable and future
   * admissions wait behind this lane boundary.
   */
  async resetEpisode(episodeId: EpisodeId, mode: ContextResetMode, guard?: () => void): Promise<ContextResetResult> {
    const initial = this.#runtimeRepository.getEpisode(episodeId)
    if (!initial) throw new Error(`Unknown Episode: ${episodeId}`)
    return this.#withLane(initial.channelId, initial.agentId, async () => {
      guard?.()
      const episode = this.#runtimeRepository.getEpisode(episodeId)
      if (!episode || episode.status !== 'active' || !episode.dshSessionId) {
        throw new Error(`Episode is not active: ${episodeId}`)
      }
      const binding = this.#coreRepository.getBinding(episode.channelId)
      if (!binding || binding.agentId !== episode.agentId) throw new Error('Episode Binding no longer exists.')
      const anchorId = episode.lastAdmittedEventId ?? episode.openedAtEventId
      const anchor = this.#coreRepository.getChannelEvent(anchorId)
      if (!anchor) throw new Error(`Episode anchor Event no longer exists: ${anchorId}`)
      const reason = mode === 'clear' ? 'context-cleared' : 'context-compacted'

      this.#feedback.markEndReason(episode.id, 'cancelled')
      await this.#sessionDriver.cancelSession(episode.dshSessionId, reason)
      await this.#feedback.cleanupEpisodeFeedback(episode.id)
      if (mode === 'clear') {
        const closedEpisode = this.#runtimeRepository.closeEpisode(episode.id, reason, anchorId, this.#timestamp())
        this.#deferredRecoveryEpisodes.delete(episode.id)
        this.#sessionDriver.recoveryIssue?.(episode.channelId, episode.agentId)
        return {
          mode,
          closedEpisode,
        }
      }

      const sourceEvents = [
        ...new Map(
          [
            this.#coreRepository.getChannelEvent(episode.openedAtEventId),
            episode.lastAdmittedEventId === undefined
              ? undefined
              : this.#coreRepository.getChannelEvent(episode.lastAdmittedEventId),
          ]
            .filter((sourceEvent): sourceEvent is ChannelEventRecord => sourceEvent !== undefined)
            .map((sourceEvent) => [sourceEvent.id, sourceEvent]),
        ).values(),
      ]
      let recentEvents = this.#runtimeRepository.listAdmittedEvents(episode.id, HANDOFF_RECENT_EVENT_LIMIT)
      const previousHandoff = this.#runtimeRepository.getEpisodeHandoffTo(episode.id)
      const handoffCreatedAt = this.#timestamp()
      const previousRevision = this.#coreRepository.getAgentRevision(episode.agentRevisionId)
      if (!previousRevision) throw new Error(`Episode Agent Revision no longer exists: ${episode.agentRevisionId}`)
      const current = this.#coreRepository.getAgent(episode.agentId)
      if (!current) throw new Error(`Episode agent no longer exists: ${episode.agentId}`)
      let summary = deterministicHandoffFallback(episode, previousRevision, sourceEvents)
      try {
        summary = await this.#sessionDriver.createHandoffSummary({
          dshSessionId: episode.dshSessionId,
          episode,
          revision: previousRevision,
          targetRevision: current.revision,
          sourceClosed: true,
          sourceEvents,
          ...(previousHandoff === undefined ? {} : { previousHandoff }),
          generatedAt: handoffCreatedAt,
        })
      } catch {
        // Reset must recover even when the independent summary request fails.
      }
      if (summary.omitRecentEvents) recentEvents = []
      const nextEpisode: EpisodeRecord = {
        id: EpisodeIdSchema.parse(`eps_${this.#nextUlid()}`),
        channelId: episode.channelId,
        agentId: episode.agentId,
        agentRevisionId: current.revision.id,
        status: 'opening',
        openedAtEventId: anchorId,
        createdAt: this.#timestamp(),
      }
      const handoff: EpisodeHandoffRecord = {
        id: EpisodeHandoffIdSchema.parse(`hof_${this.#nextUlid()}`),
        fromEpisodeId: episode.id,
        toEpisodeId: nextEpisode.id,
        sourceEventIds: sourceEvents.map(({ id }) => id),
        recentEventIds: recentEvents.map(({ id }) => id),
        summary: summary.summary,
        provider: summary.provider,
        model: summary.model,
        createdAt: handoffCreatedAt,
      }
      this.#runtimeRepository.commitEpisodeRollover({
        fromEpisodeId: episode.id,
        reason,
        closedAtEventId: anchorId,
        closedAt: this.#timestamp(),
        nextEpisode,
        handoff,
      })
      const dshSessionId = await this.#openSession({
        episodeId: nextEpisode.id,
        channelId: nextEpisode.channelId,
        agentId: nextEpisode.agentId,
        agentRevisionId: nextEpisode.agentRevisionId,
        handoff: {
          id: handoff.id,
          fromEpisodeId: handoff.fromEpisodeId,
          sourceEventIds: handoff.sourceEventIds,
          createdAt: handoff.createdAt,
          provider: handoff.provider,
          model: handoff.model,
          summary: handoff.summary,
          recentEvents,
        },
      })
      const closedEpisode = this.#runtimeRepository.getEpisode(episode.id)
      if (!closedEpisode) throw new Error(`Closed Episode no longer exists: ${episode.id}`)
      return {
        mode,
        closedEpisode,
        nextEpisode: this.#activateEpisode(nextEpisode, dshSessionId),
      }
    })
  }

  /** Hands the given Episodes off to new Sessions because an Extension switch cannot apply inside them. */
  async rolloverEpisodesForActivation(episodeIds: readonly EpisodeId[]): Promise<readonly EpisodeRecord[]> {
    return Promise.all(
      episodeIds.map((episodeId) => this.#rolloverEpisodeWithReason(episodeId, 'incompatible-activation')),
    )
  }

  async #rolloverEpisodeWithReason(
    episodeId: EpisodeId,
    reason: 'manual' | 'incompatible-activation',
  ): Promise<EpisodeRecord> {
    const initial = this.#runtimeRepository.getEpisode(episodeId)
    if (!initial) throw new Error(`Unknown Episode: ${episodeId}`)
    return this.#withLane(initial.channelId, initial.agentId, async () => {
      const episode = this.#runtimeRepository.getEpisode(episodeId)
      if (!episode || episode.status !== 'active' || !episode.dshSessionId) {
        throw new Error(`Episode is not active: ${episodeId}`)
      }
      const binding = this.#coreRepository.getBinding(episode.channelId)
      if (!binding || binding.agentId !== episode.agentId) throw new Error(`Episode Binding no longer exists.`)
      const anchorId = episode.lastAdmittedEventId ?? episode.openedAtEventId
      const anchor = this.#coreRepository.getChannelEvent(anchorId)
      if (!anchor) throw new Error(`Episode anchor Event no longer exists: ${anchorId}`)
      return this.#rolloverIfNeeded(episode, anchor, reason)
    })
  }

  #consoleOpenedAtEvent(channel: { readonly id: ChannelId; readonly connectionId: ConnectionId }): ChannelEventRecord {
    const latest = this.#coreRepository.listChannelEvents(channel.id, { limit: 1 })[0]
    if (latest) return latest
    const connection = this.#coreRepository.getConnection(channel.connectionId)
    if (!connection) throw new Error(`Channel connection no longer exists: ${channel.connectionId}`)
    const now = this.#timestamp()
    return this.#core.appendInbound({
      connectionId: channel.connectionId,
      channelId: channel.id,
      adapterKey: connection.adapterKey,
      kind: 'control',
      parts: [],
      platformTimestamp: now,
      receivedAt: now,
      dedupeKey: `console-anchor:${channel.id}:${now}`,
      facts: { consoleAnchor: true },
    }).event
  }

  #activateEpisode(opening: EpisodeRecord, sessionId: string) {
    const active = this.#runtimeRepository.activateEpisode(opening.id, sessionId)
    this.#sessionDriver.recoveryIssue?.(opening.channelId, opening.agentId)
    return active
  }

  /** Release the lane even if the driver ignores abort. A late handle can only be retired, never activated. */
  async #openSession(input: Parameters<AgentSessionDriver['createSession']>[0]): Promise<string> {
    const { episodeId, channelId, agentId } = input
    if (this.#expiring.has(episodeId)) throw new SessionOpenTimeout()
    const controller = new AbortController()
    const opening = this.#sessionDriver.createSession(input, controller.signal)
    let timer: unknown
    const deadline = new Promise<never>((_, reject) => {
      timer = this.#timers.set(() => reject(new SessionOpenTimeout()), SESSION_OPEN_TIMEOUT_MS)
    })
    try {
      return await Promise.race([opening, deadline])
    } catch (error) {
      if (!(error instanceof SessionOpenTimeout)) throw error
      this.#expiring.add(episodeId)
      controller.abort(error)
      void opening
        .then(
          (id) => this.#sessionDriver.cancelSession(id, 'unrecoverable-session'),
          () => undefined,
        )
        .catch((cause: unknown) => console.error(`[nekro-nxt] 会话 ${episodeId} 超时后关闭失败：`, cause))
        .finally(() => this.#expiring.delete(episodeId))
      const current = this.#runtimeRepository.getEpisode(episodeId)
      if (current?.status === 'opening') {
        this.#runtimeRepository.failEpisode(episodeId, 'unrecoverable-session')
        this.#deferredRecoveryEpisodes.delete(episodeId)
      } else if (current?.status === 'active') this.#deferredRecoveryEpisodes.add(episodeId)
      console.error(`[nekro-nxt] 频道 ${channelId} 的会话 ${episodeId} 启动超时（${current?.status ?? 'unknown'}）。`)
      this.#sessionDriver.recoveryIssue?.(channelId, agentId, error.message)
      throw error
    } finally {
      this.#timers.clear(timer)
    }
  }

  async #ensureActiveEpisode(binding: BindingRecord, openedAtEvent: ChannelEventRecord): Promise<EpisodeRecord> {
    if (!this.#admissionAllowed(binding.agentId)) throw new Error('Agent admission is unavailable.')
    const current = this.#runtimeRepository.getActiveEpisode(binding.channelId, binding.agentId)
    if (current) {
      if (current.status === 'opening' || this.#deferredRecoveryEpisodes.has(current.id)) {
        const resumed = await this.#resumeEpisode(current).catch((error: unknown) => {
          this.#deferRecovery(binding.channelId, binding.agentId, error)
          throw new SessionModelUnavailableError('会话暂时无法恢复，请稍后重试。', { cause: error })
        })
        if (resumed) return resumed
        throw new SessionModelUnavailableError('会话暂时无法恢复，请稍后重试。')
      }
      if (current.status === 'active' && current.dshSessionId !== undefined) return current
      throw new Error(`Episode is not ready: ${current.id}`)
    }
    const agent = this.#coreRepository.getAgent(binding.agentId)
    if (!agent) throw new Error(`Binding agent no longer exists: ${binding.agentId}`)
    const opening: EpisodeRecord = {
      id: EpisodeIdSchema.parse(`eps_${this.#nextUlid()}`),
      channelId: binding.channelId,
      agentId: binding.agentId,
      agentRevisionId: agent.revision.id,
      status: 'opening',
      openedAtEventId: openedAtEvent.id,
      createdAt: this.#timestamp(),
    }
    this.#runtimeRepository.createEpisode(opening)
    try {
      const dshSessionId = await this.#openSession({
        episodeId: opening.id,
        channelId: opening.channelId,
        agentId: opening.agentId,
        agentRevisionId: opening.agentRevisionId,
      })
      return this.#activateEpisode(opening, dshSessionId)
    } catch (error) {
      if (!(error instanceof SessionOpenTimeout)) this.#runtimeRepository.failEpisode(opening.id)
      throw error
    }
  }

  async #admit(
    binding: BindingRecord,
    event: ChannelEventRecord,
    backlog?: readonly ChannelEventRecord[],
    wake: AdmissionWake = {},
  ): Promise<void> {
    if (!this.#admissionAllowed(binding.agentId) || this.#commands?.excludes(event)) return
    const currentBinding = this.#coreRepository.getBinding(binding.channelId)
    if (!currentBinding || currentBinding.agentId !== binding.agentId || currentBinding.boundAt !== binding.boundAt)
      return
    // The channel's history may have been cleared while this message waited for the lane.
    if (this.#coreRepository.getChannelEvent(event.id) === undefined) return
    if (backlog !== undefined)
      backlog = backlog.filter(({ id }) => this.#coreRepository.getChannelEvent(id) !== undefined)
    binding = currentBinding
    let episode: EpisodeRecord
    try {
      episode = await this.#ensureActiveEpisode(binding, event)
      if (!this.#admissionAllowed(binding.agentId)) return
      episode = await this.#rolloverIfNeeded(episode, event)
      episode = await this.#applyCurrentCompatibleRevision(episode)
    } catch (error) {
      // The adapter has already committed the event. A failed session open is not a connection failure.
      if (!(error instanceof SessionModelUnavailableError) && !(error instanceof SessionOpenTimeout)) throw error
      console.warn(`[nekro-nxt] 频道 ${binding.channelId} 的消息已保存，等待会话恢复：${error.message}`)
      return
    }
    const dshSessionId = episode.dshSessionId
    if (dshSessionId === undefined) throw new Error(`Episode has no DSH Session after revision switch: ${episode.id}`)
    if (!this.#admissionAllowed(binding.agentId)) return
    const candidateEvents = (backlog ?? this.#candidateTriggeredEvents(binding, event, episode.id)).filter(
      (candidate) => !this.#commands?.excludes(candidate),
    )
    // Hidden facts still advance the Admission cursor with visible ones, but never form an Admission on their own.
    if (this.#visibleEvents(binding, candidateEvents).length === 0) return
    const feedbackLeaseId = isConsoleInput(event)
      ? undefined
      : await this.#feedback.startProcessingFeedback(binding, episode, wake.feedbackEvent ?? event)
    if (!this.#admissionAllowed(binding.agentId)) {
      if (feedbackLeaseId !== undefined) await this.#feedback.cleanupEpisodeFeedback(episode.id, 'cancelled')
      return
    }
    const existingAdmission = this.#runtimeRepository
      .listRecoverableAdmissions(episode.id)
      .find((candidate) => candidate.eventIds.includes(event.id))
    const admissionId = existingAdmission?.id ?? AdmissionIdSchema.parse(`adm_${this.#nextUlid()}`)
    if (existingAdmission === undefined) {
      this.#runtimeRepository.createAdmission({
        id: admissionId,
        episodeId: episode.id,
        eventIds: candidateEvents.map(({ id }) => id),
        mode:
          this.#sessionDriver.admissionMode?.(dshSessionId) ??
          (this.#sessionDriver.sessionStatus(dshSessionId) === 'running' ? 'inject' : 'followup'),
        triggerEventId: event.id,
        state: 'pending',
        createdAt: this.#timestamp(),
      })
    }
    const admission = this.#runtimeRepository
      .listRecoverableAdmissions(episode.id)
      .find((candidate) => candidate.id === admissionId)
    if (!admission) throw new Error(`Admission was not persisted in target Episode: ${admissionId}`)
    this.#runtimeRepository.claimAdmission(admission.id)
    try {
      const admitted = admission.eventIds.map((eventId) => {
        const candidate = this.#coreRepository.getChannelEvent(eventId)
        if (!candidate) throw new Error(`Admission references a missing Channel Event: ${eventId}`)
        return candidate
      })
      const visible = this.#visibleEvents(binding, admitted)
      const annotations = this.#annotations(binding, visible)
      const lane = laneKey(binding.channelId, binding.agentId)
      // A wait is for whoever woke the agent, not for someone whose remark merely joined the running turn.
      const speaker = event.senderMemberId
      if (
        speaker !== undefined &&
        wake.fromWait !== true &&
        (wake.note !== undefined || this.#triggered(binding, event)) &&
        this.#core.describeChannelMember(event.channelId, speaker)?.kind === 'member'
      ) {
        this.#timing.noteSpeaker(lane, speaker)
      }
      // Only the turn a finished wait opened may not wait again; any later turn may.
      if (wake.fromWait !== true && admission.mode === 'followup') this.#timing.unblock(lane)
      const result = await this.#sessionDriver.admit({
        dshSessionId,
        admissionId: admission.id,
        events: visible,
        mode: admission.mode,
        ...(admission.triggerEventId === undefined ? {} : { triggerEventId: admission.triggerEventId }),
        replyRequired: wake.replyRequired === true || this.#replyRequired(binding, visible),
        ...(annotations.size === 0 ? {} : { annotations }),
        ...(wake.note === undefined ? {} : { wakeNote: wake.note }),
      })
      const lastEventId = admission.eventIds.at(-1)
      if (lastEventId === undefined) throw new Error(`Admission has no events: ${admission.id}`)
      this.#runtimeRepository.completeAdmission(admission.id, result.dshMessageId, lastEventId)
      if (feedbackLeaseId !== undefined) {
        this.#feedback.finishWhenIdle(episode.id, this.#sessionDriver.whenIdle?.(dshSessionId) ?? Promise.resolve())
      }
    } catch (error) {
      if (feedbackLeaseId !== undefined) await this.#feedback.cleanupEpisodeFeedback(episode.id, 'error')
      throw error
    }
  }

  #candidateTriggeredEvents(
    binding: BindingRecord,
    current: ChannelEventRecord,
    episodeId: EpisodeId,
  ): readonly ChannelEventRecord[] {
    const candidates = this.#runtimeRepository.listUnadmittedEvents(binding.channelId, binding.agentId, binding.boundAt)
    if (candidates.some(({ id }) => id === current.id)) return candidates
    // A wake queued behind an earlier turn finds its message already handed over with that turn. Its later lane
    // entry is done; newer candidates wait for their own wake instead of borrowing this wake's requester.
    const handedOver =
      this.#runtimeRepository.isEventAdmitted(binding.channelId, binding.agentId, current.id) &&
      !this.#runtimeRepository
        .listRecoverableAdmissions(episodeId)
        .some((admission) => admission.eventIds.includes(current.id))
    return handedOver ? [] : [...candidates, current]
  }

  /**
   * Decides and admits a lane's durable backlog. Within one opening of admission (`sweeps`), messages an earlier sweep
   * found settled under the same binding and hook coverage are not looked at again; only what arrived since is.
   */
  async #recoverTriggeredBacklog(channelId: ChannelId, agentId: AgentId, sweeps?: BacklogSweeps): Promise<void> {
    if (!this.#admissionAllowed(agentId)) return
    const episode = this.#runtimeRepository.getActiveEpisode(channelId, agentId)
    if (episode && this.#deferredRecoveryEpisodes.has(episode.id)) return
    const binding = this.#coreRepository.getBinding(channelId)
    if (!binding || binding.agentId !== agentId) return
    const events = this.#runtimeRepository.listUnadmittedEvents(channelId, agentId, binding.boundAt)
    const lane = laneKey(channelId, agentId)
    // Everything of the binding that the trigger rule reads.
    const bindingKey = canonicalJson([
      binding.boundAt,
      binding.triggerPolicy,
      binding.paused,
      binding.localAgentMessages,
      { ...binding.activityTriggerOverrides },
    ])
    // One `covers` answer for the whole sweep; it reads the agent and its extensions.
    const covered = this.#inboundHooks?.covers(agentId) ?? false
    const previous = sweeps?.get(lane)
    const known =
      previous !== undefined && previous.binding === bindingKey && previous.covered === covered
        ? previous.settled
        : undefined
    const fresh = known === undefined ? events : events.filter(({ id }) => !known.has(id))
    const settled = new Set<ChannelEventId>()
    let step = 0
    // A crash between commit and hook decision leaves undecided facts; decide them before recomputing triggers.
    for (const candidate of fresh) {
      if (++step % BACKLOG_YIELD_EVERY === 0) await yieldToEventLoop()
      // Activities depend on live adapter state and a wake budget, so every sweep looks at them again.
      if ((await this.#decideInboundHooks(binding, candidate, covered)) && candidate.activityKey === undefined)
        settled.add(candidate.id)
    }
    // Messages settled earlier did not trigger under this binding, so the first trigger can only be a fresh one.
    let event: ChannelEventRecord | undefined
    for (const candidate of fresh) {
      if (++step % BACKLOG_YIELD_EVERY === 0) await yieldToEventLoop()
      if (this.#triggered(binding, candidate)) {
        event = candidate
        break
      }
    }
    if (event !== undefined) {
      sweeps?.delete(lane)
      // One Admission batches the whole eligible backlog. Replaying the stale list would duplicate it.
      await this.#admit(binding, event, events)
      return
    }
    if (sweeps !== undefined) {
      for (const id of known ?? []) settled.add(id)
      sweeps.set(lane, { binding: bindingKey, covered, settled })
    }
  }

  /**
   * Hands an Episode whose model provider is gone off to the agent's current Revision, writing the compaction from
   * its durable history. Undefined when the Episode already runs the current Revision or is still opening; it then
   * waits for the agent to be repaired, as an isolated agent does.
   */
  async #handOffUnresumable(episode: EpisodeRecord, cause: Error): Promise<EpisodeRecord | undefined> {
    const current = this.#coreRepository.getAgent(episode.agentId)
    if (episode.status !== 'active' || current === undefined || current.revision.id === episode.agentRevisionId) {
      return undefined
    }
    const anchorId = episode.lastAdmittedEventId ?? episode.openedAtEventId
    const anchor = this.#coreRepository.getChannelEvent(anchorId)
    if (!anchor) throw new Error(`Episode anchor Event no longer exists: ${anchorId}`)
    console.warn(
      `[nekro-nxt] 频道 ${episode.channelId} 的对话无法按原配置恢复，压缩后按智能体当前配置开新会话：${cause.message}`,
    )
    return this.#rolloverIfNeeded(episode, anchor, 'incompatible-revision')
  }

  async #rolloverIfNeeded(
    episode: EpisodeRecord,
    event: ChannelEventRecord,
    forcedReason?: EpisodeCloseReason,
  ): Promise<EpisodeRecord> {
    const current = this.#coreRepository.getAgent(episode.agentId)
    if (!current) throw new Error(`Episode agent no longer exists: ${episode.agentId}`)
    const previousRevision = this.#coreRepository.getAgentRevision(episode.agentRevisionId)
    if (!previousRevision) throw new Error(`Episode Agent Revision no longer exists: ${episode.agentRevisionId}`)
    let reason: EpisodeCloseReason | undefined = forcedReason ?? this.#pendingRollover?.reasonFor(episode)
    if (reason === undefined && !isSessionCompatibleRevision(previousRevision, current.revision)) {
      reason = 'incompatible-revision'
    }
    if (reason === undefined && this.#idleRolloverMs !== false && episode.lastAdmittedEventId !== undefined) {
      const lastEvent = this.#coreRepository.getChannelEvent(episode.lastAdmittedEventId)
      if (!lastEvent) throw new Error(`Episode last admitted Event no longer exists: ${episode.lastAdmittedEventId}`)
      if (
        event.receivedAt - lastEvent.receivedAt >= this.#idleRolloverMs &&
        episode.dshSessionId !== undefined &&
        this.#sessionDriver.shouldCompactIdleSession?.(episode.dshSessionId) === true
      )
        reason = 'idle-timeout'
    }
    if (reason === undefined) return episode
    if (!episode.dshSessionId) throw new Error(`Episode has no DSH Session for rollover: ${episode.id}`)

    const sourceEvents = [
      ...new Map(
        [
          this.#coreRepository.getChannelEvent(episode.openedAtEventId),
          episode.lastAdmittedEventId === undefined
            ? undefined
            : this.#coreRepository.getChannelEvent(episode.lastAdmittedEventId),
        ]
          .filter((sourceEvent): sourceEvent is ChannelEventRecord => sourceEvent !== undefined)
          .map((sourceEvent) => [sourceEvent.id, sourceEvent]),
      ).values(),
    ]
    let recentEvents = this.#runtimeRepository.listAdmittedEvents(episode.id, HANDOFF_RECENT_EVENT_LIMIT)
    const previousHandoff = this.#runtimeRepository.getEpisodeHandoffTo(episode.id)
    const handoffCreatedAt = this.#timestamp()
    let summary = deterministicHandoffFallback(episode, previousRevision, sourceEvents)
    try {
      summary = await this.#sessionDriver.createHandoffSummary({
        dshSessionId: episode.dshSessionId,
        episode,
        revision: previousRevision,
        targetRevision: current.revision,
        sourceEvents,
        ...(previousHandoff === undefined ? {} : { previousHandoff }),
        generatedAt: handoffCreatedAt,
      })
    } catch {
      // A handoff is advisory. Summary generation and projection failures must not block the Session switch.
    }

    if (summary.omitRecentEvents) recentEvents = []
    const nextEpisode: EpisodeRecord = {
      id: EpisodeIdSchema.parse(`eps_${this.#nextUlid()}`),
      channelId: episode.channelId,
      agentId: episode.agentId,
      agentRevisionId: current.revision.id,
      status: 'opening',
      openedAtEventId: event.id,
      createdAt: this.#timestamp(),
    }
    const handoff: EpisodeHandoffRecord = {
      id: EpisodeHandoffIdSchema.parse(`hof_${this.#nextUlid()}`),
      fromEpisodeId: episode.id,
      toEpisodeId: nextEpisode.id,
      sourceEventIds: sourceEvents.map(({ id }) => id),
      recentEventIds: recentEvents.map(({ id }) => id),
      summary: summary.summary,
      provider: summary.provider,
      model: summary.model,
      createdAt: handoffCreatedAt,
    }
    const closedAtEventId = episode.lastAdmittedEventId ?? episode.openedAtEventId
    this.#runtimeRepository.commitEpisodeRollover({
      fromEpisodeId: episode.id,
      reason,
      closedAtEventId,
      closedAt: this.#timestamp(),
      nextEpisode,
      handoff,
    })
    this.#pendingRollover?.settle(episode.id)
    this.#feedback.markEndReason(episode.id, reason === 'idle-timeout' ? 'timeout' : 'cancelled')
    await this.#sessionDriver.cancelSession(episode.dshSessionId, reason)
    await this.#feedback.cleanupEpisodeFeedback(episode.id)
    const dshSessionId = await this.#openSession({
      episodeId: nextEpisode.id,
      channelId: nextEpisode.channelId,
      agentId: nextEpisode.agentId,
      agentRevisionId: nextEpisode.agentRevisionId,
      handoff: {
        id: handoff.id,
        fromEpisodeId: handoff.fromEpisodeId,
        sourceEventIds: handoff.sourceEventIds,
        createdAt: handoff.createdAt,
        provider: handoff.provider,
        model: handoff.model,
        summary: handoff.summary,
        recentEvents,
      },
    })
    return this.#activateEpisode(nextEpisode, dshSessionId)
  }

  async #applyCurrentCompatibleRevision(episode: EpisodeRecord): Promise<EpisodeRecord> {
    const current = this.#coreRepository.getAgent(episode.agentId)
    if (!current) throw new Error(`Episode agent no longer exists: ${episode.agentId}`)
    if (current.revision.id === episode.agentRevisionId) return episode
    const previous = this.#coreRepository.getAgentRevision(episode.agentRevisionId)
    if (!previous) throw new Error(`Episode Agent Revision no longer exists: ${episode.agentRevisionId}`)
    if (!isSessionCompatibleRevision(previous, current.revision)) {
      throw new Error(
        `Episode ${episode.id} requires rollover before Agent Revision ${current.revision.id} can be admitted.`,
      )
    }
    if (!episode.dshSessionId) throw new Error(`Episode has no DSH Session: ${episode.id}`)
    await this.#sessionDriver.applyCompatibleRevision({
      dshSessionId: episode.dshSessionId,
      episodeId: episode.id,
      previousRevision: previous,
      targetRevision: current.revision,
    })
    return this.#runtimeRepository.updateEpisodeRevision(episode.id, episode.agentRevisionId, current.revision.id)
  }

  #publishFact(fact: ChannelFact): void {
    for (const listener of this.#factListeners) {
      try {
        listener(fact)
      } catch {
        // A projection listener must never roll back an already committed fact.
      }
    }
  }

  async #withLane<T>(channelId: ChannelId, agentId: AgentId, operation: () => Promise<T>): Promise<T> {
    const key = `${channelId}\u0000${agentId}`
    const previous = this.#lanes.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.catch(() => undefined).then(() => gate)
    this.#lanes.set(key, tail)
    await previous.catch(() => undefined)
    try {
      return await operation()
    } finally {
      release()
      if (this.#lanes.get(key) === tail) this.#lanes.delete(key)
    }
  }

  async #withBindingTransition<T>(channelId: ChannelId, operation: () => Promise<T>): Promise<T> {
    const previous = this.#bindingTransitions.get(channelId) ?? Promise.resolve()
    const result = previous.catch(() => undefined).then(operation)
    const tail = result.then(
      () => undefined,
      () => undefined,
    )
    this.#bindingTransitions.set(channelId, tail)
    try {
      return await result
    } finally {
      if (this.#bindingTransitions.get(channelId) === tail) this.#bindingTransitions.delete(channelId)
    }
  }

  #timestamp(): number {
    const value = this.#now()
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('Clock must return a non-negative integer.')
    return value
  }
}

export { isTriggered }
export { ResponseTiming, systemTimers, type ResponseTimerPort, type WaitEndCause } from './response-timing.js'

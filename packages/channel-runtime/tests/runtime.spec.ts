import type {
  AdapterConnectionRuntime,
  AdapterConnectionContext,
  AdapterConnectionInteractions,
  AdapterChannelInboundEvent,
} from '@nekro-nxt/adapter-sdk'
import {
  AgentIdSchema,
  AssetIdSchema,
  ChannelEventIdSchema,
  ChannelIdSchema,
  ChannelMemberIdSchema,
  AdmissionIdSchema,
  EpisodeIdSchema,
  LogicalMessageIdSchema,
  OutboundIntentIdSchema,
  PhysicalDeliveryIdSchema,
} from '@nekro-nxt/contracts'
import type {
  AdmissionId,
  AdapterActivityKey,
  AgentId,
  AgentRevisionId,
  ChannelEventId,
  ChannelId,
  ChannelMemberId,
  ConnectionId,
  EpisodeId,
  JsonValue,
  OutboundIntentId,
  PhysicalDeliveryId,
  PlatformIdentityId,
} from '@nekro-nxt/contracts'
import type {
  AgentAppearance,
  AgentDefinitionRecord,
  AgentRevisionRecord,
  AppendChannelEventCommit,
  AppendConnectionEventCommit,
  BindingRecord,
  ChannelEventRecord,
  ChannelRecord,
  ChannelMemberRecord,
  ConnectionRecord,
  ConnectionEventRecord,
  CoreRepository,
  CreateAgentCommit,
  CreateAgentWithChannelCommit,
  PlatformIdentityRecord,
} from '@nekro-nxt/core'
import { CoreService } from '@nekro-nxt/core'
import { FakeAdapterConnection, FAKE_ADAPTER_CAPABILITIES } from '@nekro-nxt/test-harness'
import { describe, expect, it, vi } from 'vitest'
import type {
  AdmissionRecord,
  ChannelRuntimeOptions,
  CommandGate,
  InboundHookDecision,
  InboundHookGate,
  AgentSessionDriver,
  DeliveryReceiptRecord,
  EpisodeCloseReason,
  EpisodeHandoffRecord,
  EpisodeRecord,
  OutboundIntentRecord,
  OutboundSnapshot,
  OutboundState,
  PhysicalDeliveryRecord,
  RuntimeRepository,
} from '../src/index.ts'
import {
  ChannelRuntime,
  ChannelStopConflictError,
  SessionModelUnavailableError,
  UnrecoverableSessionError,
  isTriggered,
} from '../src/index.ts'

class MemoryCoreRepository implements CoreRepository {
  readonly agents = new Map<AgentId, CreateAgentCommit>()
  readonly revisions = new Map<AgentRevisionId, AgentRevisionRecord>()
  readonly connections = new Map<ConnectionId, ConnectionRecord>()
  readonly archivedConnections = new Map<ConnectionId, { record: ConnectionRecord; archivedAt: number }>()
  readonly channels = new Map<ChannelId, ChannelRecord>()
  readonly bindings: BindingRecord[] = []
  readonly events = new Map<string, ChannelEventRecord>()
  readonly connectionEvents = new Map<string, ConnectionEventRecord>()
  readonly identities = new Map<PlatformIdentityId, PlatformIdentityRecord>()
  readonly members = new Map<ChannelMemberId, ChannelMemberRecord>()

  createAgent(commit: CreateAgentCommit): void {
    this.agents.set(commit.definition.id, commit)
    this.revisions.set(commit.revision.id, commit.revision)
  }
  createAgentWithChannel(commit: CreateAgentWithChannelCommit): void {
    this.createAgent(commit)
    this.createChannel(commit.channel)
    this.replaceBinding(commit.binding)
  }
  tombstoneAgent(id: AgentId): void {
    if (!this.agents.delete(id)) throw new Error(`Unknown or deleted agent: ${id}`)
    for (let index = this.bindings.length - 1; index >= 0; index -= 1) {
      if (this.bindings[index]?.agentId === id) this.bindings.splice(index, 1)
    }
  }
  updateAgentAppearance(id: AgentId, appearance: AgentAppearance): void {
    const current = this.agents.get(id)
    if (!current) throw new Error(`Unknown agent: ${id}`)
    const definition = { ...current.definition }
    delete definition.appearance
    this.agents.set(id, {
      ...current,
      definition: Object.keys(appearance).length === 0 ? definition : { ...definition, appearance },
    })
  }
  getAgent(id: AgentId) {
    return this.agents.get(id)
  }
  listAgents() {
    return [...this.agents.values()].sort(
      (left, right) =>
        left.definition.createdAt - right.definition.createdAt || left.definition.id.localeCompare(right.definition.id),
    )
  }
  getAgentRevision(id: AgentRevisionId) {
    return this.revisions.get(id)
  }
  getAgentRevisionByDigest(agentId: AgentId, contentDigest: string) {
    return [...this.revisions.values()].find(
      (revision) => revision.agentId === agentId && revision.contentDigest === contentDigest,
    )
  }
  listAgentRevisions(agentId: AgentId) {
    return [...this.revisions.values()]
      .filter((revision) => revision.agentId === agentId)
      .sort((left, right) => left.revision - right.revision || left.id.localeCompare(right.id))
  }
  getNextAgentRevisionNumber(agentId: AgentId): number {
    return (
      Math.max(
        0,
        ...[...this.revisions.values()]
          .filter((revision) => revision.agentId === agentId)
          .map((revision) => revision.revision),
      ) + 1
    )
  }
  appendAgentRevision(
    definition: AgentDefinitionRecord,
    revision: AgentRevisionRecord,
    expectedCurrentRevisionId: AgentRevisionId,
  ): void {
    const current = this.agents.get(definition.id)
    if (current?.definition.currentRevisionId !== expectedCurrentRevisionId) throw new Error('revision conflict')
    this.agents.set(definition.id, { definition, revision })
    this.revisions.set(revision.id, revision)
  }
  activateAgentRevision(
    definition: AgentDefinitionRecord,
    revision: AgentRevisionRecord,
    expectedCurrentRevisionId: AgentRevisionId,
  ): void {
    const current = this.agents.get(definition.id)
    if (current?.definition.currentRevisionId !== expectedCurrentRevisionId) throw new Error('revision conflict')
    this.agents.set(definition.id, { definition, revision })
  }
  createConnection(record: ConnectionRecord): void {
    this.connections.set(record.id, record)
  }
  updateConnectionAlias(id: ConnectionId, alias?: string): void {
    const current = this.connections.get(id)
    if (!current) throw new Error(`Unknown connection: ${id}`)
    if (alias === undefined) {
      this.connections.set(id, {
        id: current.id,
        adapterKey: current.adapterKey,
        config: current.config,
        credentialRefs: current.credentialRefs,
        activityTriggerDefaults: current.activityTriggerDefaults,
        createdAt: current.createdAt,
      })
    } else {
      this.connections.set(id, { ...current, alias })
    }
  }
  updateConnectionConfig(id: ConnectionId, config: JsonValue): void {
    const current = this.connections.get(id)
    if (!current) throw new Error(`Unknown connection: ${id}`)
    this.connections.set(id, { ...current, config })
  }
  updateConnectionProvisioning(
    id: ConnectionId,
    config: JsonValue,
    credentialRefs: Readonly<Record<string, string>>,
  ): void {
    const current = this.connections.get(id)
    if (!current) throw new Error(`Unknown connection: ${id}`)
    this.connections.set(id, { ...current, config, credentialRefs })
  }
  updateConnectionActivityTriggerDefaults(
    id: ConnectionId,
    activityTriggerDefaults: readonly AdapterActivityKey[],
  ): void {
    const current = this.connections.get(id)
    if (!current) throw new Error(`Unknown connection: ${id}`)
    this.connections.set(id, { ...current, activityTriggerDefaults })
  }
  archiveConnection(id: ConnectionId, archivedAt: number): void {
    const record = this.connections.get(id)
    if (!record) throw new Error(`Unknown connection: ${id}`)
    this.connections.delete(id)
    this.archivedConnections.set(id, { record, archivedAt })
  }
  restoreConnection(id: ConnectionId): void {
    const archived = this.archivedConnections.get(id)
    if (!archived) throw new Error(`Unknown archived connection: ${id}`)
    this.archivedConnections.delete(id)
    this.connections.set(id, archived.record)
  }
  purgeConnection(id: ConnectionId): void {
    if (!this.connections.delete(id) && !this.archivedConnections.delete(id))
      throw new Error(`Unknown connection: ${id}`)
  }
  getArchivedConnection(id: ConnectionId) {
    const archived = this.archivedConnections.get(id)
    return archived ? { ...archived.record, archivedAt: archived.archivedAt } : undefined
  }
  listArchivedConnections() {
    return [...this.archivedConnections.values()].map(({ record, archivedAt }) => ({ ...record, archivedAt }))
  }
  getConnection(id: ConnectionId) {
    return this.connections.get(id)
  }
  listConnectionIdsByAdapter(adapterKey?: string): readonly ConnectionId[] {
    return [...this.connections.values()]
      .filter((connection) => adapterKey === undefined || connection.adapterKey === adapterKey)
      .map((connection) => connection.id)
  }
  createChannel(record: ChannelRecord): void {
    this.channels.set(record.id, record)
  }
  ensureChannel(record: ChannelRecord): ChannelRecord {
    const existing = this.getChannelByPlatformId(record.connectionId, record.platformChannelId)
    if (existing) return existing
    this.channels.set(record.id, record)
    return record
  }
  tombstoneChannel(id: ChannelId): void {
    if (!this.channels.delete(id)) throw new Error(`Unknown or deleted channel: ${id}`)
    for (let index = this.bindings.length - 1; index >= 0; index -= 1) {
      if (this.bindings[index]?.channelId === id) this.bindings.splice(index, 1)
    }
  }

  updateChannelDisplayName(id: ChannelId, displayName: string): void {
    const current = this.channels.get(id)
    if (!current) throw new Error(`Unknown channel: ${id}`)
    this.channels.set(id, { ...current, displayName })
  }
  getChannel(id: ChannelId) {
    return this.channels.get(id)
  }
  getChannelByPlatformId(connectionId: ConnectionId, platformChannelId: string) {
    return [...this.channels.values()].find(
      (channel) => channel.connectionId === connectionId && channel.platformChannelId === platformChannelId,
    )
  }
  listChannelIdsByConnection(connectionId: ConnectionId): readonly ChannelId[] {
    return [...this.channels.values()]
      .filter((channel) => channel.connectionId === connectionId)
      .map((channel) => channel.id)
  }
  ensurePlatformIdentity(record: PlatformIdentityRecord): PlatformIdentityRecord {
    const existing = [...this.identities.values()].find(
      (identity) => identity.connectionId === record.connectionId && identity.platformUserId === record.platformUserId,
    )
    if (existing) return existing
    this.identities.set(record.id, record)
    return record
  }
  getPlatformIdentity(id: PlatformIdentityId) {
    return this.identities.get(id)
  }
  markAccountIdentity(connectionId: ConnectionId, identityId: PlatformIdentityId) {
    for (const identity of this.identities.values()) {
      if (identity.connectionId !== connectionId) continue
      if (identity.id === identityId) this.identities.set(identity.id, { ...identity, self: 'account' })
      else if (identity.self === 'account') this.identities.set(identity.id, { ...identity, self: 'member' })
    }
  }
  getAccountIdentity(connectionId: ConnectionId) {
    return [...this.identities.values()].find(
      (identity) => identity.connectionId === connectionId && identity.self === 'account',
    )
  }
  findSelfChannelMember() {
    return undefined
  }
  listPlatformUsers() {
    return []
  }
  ensureChannelMember(record: ChannelMemberRecord): ChannelMemberRecord {
    const existing = this.getChannelMemberByIdentity(record.channelId, record.platformIdentityId)
    if (existing) return existing
    this.members.set(record.id, record)
    return record
  }
  getChannelMember(id: ChannelMemberId) {
    return this.members.get(id)
  }
  getChannelMemberByIdentity(channelId: ChannelId, platformIdentityId: PlatformIdentityId) {
    return [...this.members.values()].find(
      (member) => member.channelId === channelId && member.platformIdentityId === platformIdentityId,
    )
  }
  replaceBinding(record: BindingRecord): BindingRecord {
    const currentIndex = this.bindings.findIndex((binding) => binding.channelId === record.channelId)
    if (currentIndex >= 0) this.bindings.splice(currentIndex, 1)
    this.bindings.push(record)
    return record
  }
  clearBinding(channelId: ChannelId): void {
    for (let index = this.bindings.length - 1; index >= 0; index -= 1) {
      if (this.bindings[index]?.channelId === channelId) this.bindings.splice(index, 1)
    }
  }
  getBinding(channelId: ChannelId) {
    return this.bindings.find((binding) => binding.channelId === channelId)
  }
  listBindings(channelId: ChannelId) {
    return this.bindings.filter((binding) => binding.channelId === channelId)
  }
  appendChannelEvent(candidate: ChannelEventRecord): AppendChannelEventCommit {
    const key = `${candidate.channelId}:${candidate.dedupeKey}`
    const existing = this.events.get(key)
    if (existing) return { event: existing, inserted: false }
    this.events.set(key, candidate)
    return { event: candidate, inserted: true }
  }
  appendConnectionEvent(candidate: ConnectionEventRecord): AppendConnectionEventCommit {
    const key = `${candidate.connectionId}:${candidate.dedupeKey}`
    const existing = this.connectionEvents.get(key)
    if (existing) return { event: existing, inserted: false }
    this.connectionEvents.set(key, candidate)
    return { event: candidate, inserted: true }
  }
  listConnectionEvents(
    connectionId: ConnectionId,
    options: Parameters<CoreRepository['listConnectionEvents']>[1] = {},
  ) {
    return [...this.connectionEvents.values()]
      .filter(
        (event) =>
          event.connectionId === connectionId &&
          (options.before === undefined ||
            event.receivedAt < options.before.receivedAt ||
            (event.receivedAt === options.before.receivedAt && event.id < options.before.id)),
      )
      .sort((left, right) => right.receivedAt - left.receivedAt || right.id.localeCompare(left.id))
      .slice(0, options.limit ?? 50)
  }
  getChannelEvent(id: ChannelEventId) {
    return [...this.events.values()].find((event) => event.id === id)
  }
  listChannelEvents(
    channelId: ChannelId,
    options: {
      readonly before?: { readonly receivedAt: number; readonly id: ChannelEventId }
      readonly limit?: number
    } = {},
  ) {
    return [...this.events.values()]
      .filter(
        (event) =>
          event.channelId === channelId &&
          (options.before === undefined ||
            event.receivedAt < options.before.receivedAt ||
            (event.receivedAt === options.before.receivedAt && event.id < options.before.id)),
      )
      .sort((left, right) => left.receivedAt - right.receivedAt || left.id.localeCompare(right.id))
      .slice(-(options.limit ?? 12))
  }
  resolvePlatformMessage(connectionId: ConnectionId, channelId: ChannelId, platformMessageId: string) {
    const event = [...this.events.values()].find(
      (candidate) =>
        this.channels.get(candidate.channelId)?.connectionId === connectionId &&
        candidate.channelId === channelId &&
        candidate.platformMessageId === platformMessageId,
    )
    if (event) return { logicalMessageId: event.logicalMessageId, authoredByAgent: false }
    const outbound = this.agentMessages().find((message) =>
      message.receipts.some(
        ({ receipt }) => receipt.status === 'sent' && receipt.platformMessageId === platformMessageId,
      ),
    )
    return outbound ? { logicalMessageId: outbound.intent.logicalMessageId, authoredByAgent: true } : undefined
  }
  /** What the agent sent, set by the runtime repository so references to agent messages resolve like in SQLite. */
  agentMessages: () => readonly OutboundSnapshot[] = () => []
  resolveLogicalMessage(
    connectionId: ConnectionId,
    channelId: ChannelId,
    logicalMessageId: ChannelEventRecord['logicalMessageId'],
  ) {
    const event = [...this.events.values()].find(
      (candidate) =>
        this.channels.get(candidate.channelId)?.connectionId === connectionId &&
        candidate.channelId === channelId &&
        candidate.logicalMessageId === logicalMessageId,
    )
    if (event) return { logicalMessageId: event.logicalMessageId, authoredByAgent: false }
    return this.agentMessages().some((message) => message.intent.logicalMessageId === logicalMessageId)
      ? { logicalMessageId, authoredByAgent: true }
      : undefined
  }
  resolveLogicalMessagePlatformId(
    connectionId: ConnectionId,
    channelId: ChannelId,
    logicalMessageId: ChannelEventRecord['logicalMessageId'],
  ) {
    return [...this.events.values()].find(
      (event) =>
        this.channels.get(event.channelId)?.connectionId === connectionId &&
        event.channelId === channelId &&
        event.logicalMessageId === logicalMessageId,
    )?.platformMessageId
  }
}

class MemoryRuntimeRepository implements RuntimeRepository {
  readonly episodes = new Map<EpisodeId, EpisodeRecord>()
  readonly admissions = new Map<AdmissionId, AdmissionRecord>()
  readonly outbounds = new Map<OutboundIntentId, OutboundSnapshot>()
  readonly handoffs: EpisodeHandoffRecord[] = []

  constructor(readonly core: MemoryCoreRepository) {
    core.agentMessages = () => [...this.outbounds.values()]
  }

  getEpisode(id: EpisodeId) {
    return this.episodes.get(id)
  }
  getActiveEpisode(channelId: ChannelId, agentId: AgentId) {
    return [...this.episodes.values()].find(
      (episode) =>
        episode.channelId === channelId &&
        episode.agentId === agentId &&
        (episode.status === 'active' || episode.status === 'opening'),
    )
  }
  listRecoverableEpisodes() {
    return [...this.episodes.values()].filter(({ status }) => status === 'opening' || status === 'active')
  }

  listActiveEpisodesForAgent(agentId: AgentId) {
    return [...this.episodes.values()].filter((episode) => episode.agentId === agentId && episode.status === 'active')
  }
  getEpisodeHandoffTo(episodeId: EpisodeId) {
    return this.handoffs.find(({ toEpisodeId }) => toEpisodeId === episodeId)
  }
  createEpisode(record: EpisodeRecord): void {
    this.episodes.set(record.id, record)
  }
  activateEpisode(id: EpisodeId, dshSessionId: string): EpisodeRecord {
    const current = this.requiredEpisode(id)
    const active = { ...current, status: 'active' as const, dshSessionId }
    this.episodes.set(id, active)
    return active
  }
  updateEpisodeRevision(
    id: EpisodeId,
    expectedRevisionId: AgentRevisionId,
    targetRevisionId: AgentRevisionId,
  ): EpisodeRecord {
    const current = this.requiredEpisode(id)
    if (current.agentRevisionId !== expectedRevisionId) throw new Error('episode revision conflict')
    const updated = { ...current, agentRevisionId: targetRevisionId }
    this.episodes.set(id, updated)
    return updated
  }
  closeEpisode(
    id: EpisodeId,
    reason: EpisodeCloseReason,
    closedAtEventId: ChannelEventId,
    closedAt: number,
  ): EpisodeRecord {
    const updated = {
      ...this.requiredEpisode(id),
      status: 'closed' as const,
      closeReason: reason,
      closedAtEventId,
      closedAt,
    }
    this.episodes.set(id, updated)
    return updated
  }
  commitEpisodeRollover(input: {
    readonly fromEpisodeId: EpisodeId
    readonly reason: EpisodeCloseReason
    readonly closedAtEventId: ChannelEventId
    readonly closedAt: number
    readonly nextEpisode: EpisodeRecord
    readonly handoff: EpisodeHandoffRecord
  }): void {
    this.closeEpisode(input.fromEpisodeId, input.reason, input.closedAtEventId, input.closedAt)
    this.episodes.set(input.nextEpisode.id, input.nextEpisode)
    this.handoffs.push(input.handoff)
  }
  failEpisode(id: EpisodeId, reason?: 'unrecoverable-session'): void {
    this.episodes.set(id, { ...this.requiredEpisode(id), status: 'failed', ...(reason ? { closeReason: reason } : {}) })
  }
  createAdmission(record: AdmissionRecord): void {
    this.admissions.set(record.id, record)
  }
  listRecoverableAdmissions(episodeId: EpisodeId) {
    return [...this.admissions.values()].filter(
      (admission) =>
        admission.episodeId === episodeId && (admission.state === 'pending' || admission.state === 'claimed'),
    )
  }
  listAdmittedEvents(episodeId: EpisodeId, limit: number) {
    const eventIds = new Set(
      [...this.admissions.values()]
        .filter((admission) => admission.episodeId === episodeId)
        .flatMap((admission) => admission.eventIds),
    )
    return [...this.core.events.values()]
      .filter((event) => eventIds.has(event.id))
      .sort((left, right) => left.receivedAt - right.receivedAt || left.id.localeCompare(right.id))
      .slice(-limit)
  }
  isEventAdmitted(channelId: ChannelId, agentId: AgentId, eventId: ChannelEventId) {
    return [...this.admissions.values()].some(
      (admission) =>
        admission.eventIds.includes(eventId) &&
        this.episodes.get(admission.episodeId)?.channelId === channelId &&
        this.episodes.get(admission.episodeId)?.agentId === agentId,
    )
  }
  listUnadmittedEvents(channelId: ChannelId, agentId: AgentId, boundAt: number) {
    const episodeIds = new Set(
      [...this.episodes.values()]
        .filter((episode) => episode.channelId === channelId && episode.agentId === agentId)
        .map(({ id }) => id),
    )
    const admitted = new Set(
      [...this.admissions.values()]
        .filter((admission) => episodeIds.has(admission.episodeId))
        .flatMap(({ eventIds }) => [...eventIds]),
    )
    return [...this.core.events.values()]
      .filter((event) => event.channelId === channelId && event.receivedAt >= boundAt && !admitted.has(event.id))
      .sort((left, right) => left.receivedAt - right.receivedAt || left.id.localeCompare(right.id))
  }
  claimAdmission(id: AdmissionId): void {
    const record = this.requiredAdmission(id)
    this.admissions.set(id, { ...record, state: 'claimed' })
  }
  completeAdmission(id: AdmissionId, dshMessageId: string, eventId: ChannelEventId): void {
    const record = this.requiredAdmission(id)
    this.admissions.set(id, { ...record, state: 'logged-to-session', dshMessageId })
    const episode = this.requiredEpisode(record.episodeId)
    this.episodes.set(episode.id, { ...episode, lastAdmittedEventId: eventId })
  }
  findOutboundByClientRequest(agentId: AgentId, channelId: ChannelId, clientRequestId: string) {
    return [...this.outbounds.values()].find(({ intent }) => {
      const episode = intent.episodeId === undefined ? undefined : this.episodes.get(intent.episodeId)
      return (
        episode?.agentId === agentId && episode.channelId === channelId && intent.clientRequestId === clientRequestId
      )
    })
  }
  findOutboundByLogicalMessageId(
    channelId: ChannelId,
    logicalMessageId: ReturnType<typeof LogicalMessageIdSchema.parse>,
  ) {
    return [...this.outbounds.values()].find(({ intent }) => {
      const episode = intent.episodeId === undefined ? undefined : this.episodes.get(intent.episodeId)
      return episode?.channelId === channelId && intent.logicalMessageId === logicalMessageId
    })
  }
  createOutboundPlan(intent: OutboundIntentRecord, deliveries: readonly PhysicalDeliveryRecord[]): void {
    this.outbounds.set(intent.id, { intent, deliveries, receipts: [] })
  }
  markIntentSending(id: OutboundIntentId): void {
    this.updateIntent(id, 'sending')
  }
  markDeliverySending(id: PhysicalDeliveryId): void {
    this.updateDelivery(id, (delivery) => ({ ...delivery, state: 'sending' }))
  }
  recordDeliveryReceipt(id: PhysicalDeliveryId, receipt: DeliveryReceiptRecord['receipt'], completedAt: number): void {
    const outbound = this.outboundForDelivery(id)
    const state = receipt.status
    const record = { physicalDeliveryId: id, receipt, completedAt }
    this.outbounds.set(outbound.intent.id, {
      ...outbound,
      deliveries: outbound.deliveries.map((delivery) =>
        delivery.id === id ? { ...delivery, state, receipt, completedAt } : delivery,
      ),
      receipts: [...outbound.receipts, record],
    })
  }
  completeOutboundIntent(id: OutboundIntentId, state: OutboundState): void {
    this.updateIntent(id, state)
  }
  getOutbound(id: OutboundIntentId): OutboundSnapshot {
    const snapshot = this.outbounds.get(id)
    if (!snapshot) throw new Error(`unknown outbound ${id}`)
    return snapshot
  }
  listUnsettledOutboundIds() {
    return [...this.outbounds.values()]
      .filter(({ intent }) => intent.state === 'planned' || intent.state === 'sending')
      .map(({ intent }) => intent.id)
  }

  private requiredEpisode(id: EpisodeId): EpisodeRecord {
    const episode = this.episodes.get(id)
    if (!episode) throw new Error(`unknown episode ${id}`)
    return episode
  }
  private requiredAdmission(id: AdmissionId): AdmissionRecord {
    const admission = this.admissions.get(id)
    if (!admission) throw new Error(`unknown admission ${id}`)
    return admission
  }
  private updateIntent(id: OutboundIntentId, state: OutboundState): void {
    const snapshot = this.getOutbound(id)
    this.outbounds.set(id, { ...snapshot, intent: { ...snapshot.intent, state } })
  }
  private updateDelivery(
    id: PhysicalDeliveryId,
    update: (delivery: PhysicalDeliveryRecord) => PhysicalDeliveryRecord,
  ): void {
    const snapshot = this.outboundForDelivery(id)
    this.outbounds.set(snapshot.intent.id, {
      ...snapshot,
      deliveries: snapshot.deliveries.map((delivery) => (delivery.id === id ? update(delivery) : delivery)),
    })
  }
  private outboundForDelivery(id: PhysicalDeliveryId): OutboundSnapshot {
    const snapshot = [...this.outbounds.values()].find(({ deliveries }) =>
      deliveries.some((delivery) => delivery.id === id),
    )
    if (!snapshot) throw new Error(`unknown delivery ${id}`)
    return snapshot
  }
}

const setup = async (
  mixedContent = true,
  idleRolloverMs?: number | false,
  handoffSummary?: AgentSessionDriver['createHandoffSummary'],
  feedbackInteractions?: AdapterConnectionInteractions,
  admissionOptions: Pick<
    ChannelRuntimeOptions,
    | 'deferAdmission'
    | 'canAdmitAgent'
    | 'inboundHooks'
    | 'activityDirectedAt'
    | 'messageGapMs'
    | 'sleep'
    | 'sanitizeInbound'
    | 'onOutboundSettled'
    | 'timers'
  > = {},
) => {
  const coreRepository = new MemoryCoreRepository()
  const runtimeRepository = new MemoryRuntimeRepository(coreRepository)
  let coreId = 0
  let runtimeId = 0
  let currentTime = 100
  const core = new CoreService(coreRepository, { now: () => currentTime, nextUlid: () => `C${++coreId}` })
  const agent = core.createAgent({
    displayName: '小奈',
    persona: '',
    model: { provider: 'deepseek', model: 'v4' },
  })
  const connection = core.createConnection({ adapterKey: 'fake', config: {} })
  const channel = core.createChannel({ connectionId: connection.id, platformChannelId: 'main', kind: 'group' })
  core.createBinding({ channelId: channel.id, agentId: agent.definition.id, triggerPolicy: 'always' })

  const sessionCalls: string[] = []
  const admissionCalls: Parameters<AgentSessionDriver['admit']>[0][] = []
  let sessionStatus: 'idle' | 'running' = 'idle'
  let activeAdmissions = 0
  let maxActiveAdmissions = 0
  const persistedAdmissionMessages = new Map<AdmissionId, string>()
  const handoffInputs: Parameters<AgentSessionDriver['createHandoffSummary']>[0][] = []
  let pendingAdmissions: ReturnType<AgentSessionDriver['listPendingAdmissions']> = []
  const sessionDriver: AgentSessionDriver = {
    createSession: ({ episodeId }) => {
      sessionCalls.push(`create:${episodeId}`)
      return Promise.resolve(`dsh-${episodeId}`)
    },
    applyCompatibleRevision: ({ previousRevision, targetRevision }) => {
      sessionCalls.push(`revise:${previousRevision.id}:${targetRevision.id}`)
      return Promise.resolve()
    },
    sessionStatus: () => sessionStatus,
    shouldCompactIdleSession: () => true,
    whenIdle: () => Promise.resolve(),
    findAdmissionMessage: (_sessionId, admissionId) => persistedAdmissionMessages.get(admissionId),
    createHandoffSummary: (input) => {
      handoffInputs.push(input)
      return handoffSummary
        ? handoffSummary(input)
        : Promise.resolve({
            summary: '既有对话压缩摘要',
            provider: input.revision.model.provider,
            model: input.revision.model.model,
          })
    },
    cancelSession: () => Promise.resolve(),
    interruptTurn: (sessionId, reason) => {
      sessionCalls.push(`interrupt:${sessionId}:${reason}`)
      const interrupted = sessionStatus === 'running'
      sessionStatus = 'idle'
      return Promise.resolve({ interrupted, retainedPending: pendingAdmissions.length })
    },
    listPendingAdmissions: () => pendingAdmissions,
    notifyConsoleOutbound: ({ logicalMessageId }) => {
      sessionCalls.push(`console-outbound:${logicalMessageId}`)
      return Promise.resolve()
    },
    admit: async (input) => {
      const { admissionId, events, mode } = input
      admissionCalls.push(input)
      activeAdmissions += 1
      maxActiveAdmissions = Math.max(maxActiveAdmissions, activeAdmissions)
      await Promise.resolve()
      sessionCalls.push(`admit:${mode}:${admissionId}:${events.map(({ id }) => id).join(',')}`)
      activeAdmissions -= 1
      return { dshMessageId: `dsh-message-${admissionId}` }
    },
  }
  const context: AdapterConnectionContext = {
    connectionId: connection.id,
    now: () => currentTime,
    acceptChannelInbound: () => Promise.reject(new Error('test calls runtime directly')),
  }
  const adapter = new FakeAdapterConnection(context, { ...FAKE_ADAPTER_CAPABILITIES, mixedContent })
  if (feedbackInteractions !== undefined) {
    Object.defineProperty(adapter, 'interactions', { value: feedbackInteractions })
  }
  await adapter.start()
  const adapterStateRows = new Map<string, JsonValue>()
  const feedbackOrder: string[] = []
  const runtime = new ChannelRuntime(core, coreRepository, runtimeRepository, sessionDriver, {
    now: () => currentTime,
    nextUlid: () => `R${++runtimeId}`,
    resolveAdapter: (id) => (id === connection.id ? adapter : undefined),
    isActivityTriggerEnabledByDefault: (_channelId, activityKey) =>
      core.getConnection(connection.id)?.activityTriggerDefaults.includes(activityKey) === true,
    adapterState: {
      load: (_connectionId, key) => Promise.resolve(adapterStateRows.get(key)),
      save: (_connectionId, key, value) => {
        feedbackOrder.push('persist')
        adapterStateRows.set(key, value)
        return Promise.resolve()
      },
      clear: (_connectionId, key) => {
        feedbackOrder.push('clear')
        adapterStateRows.delete(key)
        return Promise.resolve()
      },
    },
    ...(idleRolloverMs === undefined ? {} : { idleRolloverMs }),
    ...admissionOptions,
  })
  return {
    runtime,
    runtimeRepository,
    coreRepository,
    sessionDriver,
    adapter,
    connection,
    channel,
    sessionCalls,
    admissionCalls,
    handoffInputs,
    core,
    agent,
    setSessionStatus: (status: 'idle' | 'running') => {
      sessionStatus = status
    },
    setNow: (value: number) => {
      currentTime = value
    },
    maxActiveAdmissions: () => maxActiveAdmissions,
    setPendingAdmissions: (value: ReturnType<AgentSessionDriver['listPendingAdmissions']>) => {
      pendingAdmissions = value
    },
    markAdmissionPersisted: (admissionId: AdmissionId, dshMessageId: string) => {
      persistedAdmissionMessages.set(admissionId, dshMessageId)
    },
    feedbackOrder,
    adapterStateRows,
  }
}

const inbound = (
  connectionId: ConnectionId,
  channelId: ChannelId,
  eventId = 'event-1',
  receivedAt = 102,
): AdapterChannelInboundEvent => ({
  connectionId,
  channelId,
  adapterKey: 'fake',
  platformEventId: eventId,
  kind: 'message-created',
  parts: [{ type: 'text', text: '你好' }],
  platformTimestamp: receivedAt - 1,
  receivedAt,
  dedupeKey: `event:${eventId}`,
})

describe('ChannelRuntime M1 lane', () => {
  it('persists the driver-selected followup while a host continuation is running', async () => {
    const context = await setup()
    context.setSessionStatus('running')
    context.sessionDriver.admissionMode = () => 'followup'
    const accepted = await context.runtime.acceptChannelInbound(
      inbound(context.connection.id, context.channel.id, 'host-continuation'),
    )
    expect(context.admissionCalls[0]).toMatchObject({ mode: 'followup', triggerEventId: accepted.channelEventId })
    expect([...context.runtimeRepository.admissions.values()][0]).toMatchObject({
      mode: 'followup',
      triggerEventId: accepted.channelEventId,
    })
    expect(context.sessionCalls.some((call) => call.startsWith('interrupt:'))).toBe(false)
  })

  it('stores and admits the sanitized inbound event', async () => {
    const harness = await setup(true, undefined, undefined, undefined, {
      sanitizeInbound: (event) => ({
        ...event,
        parts: event.parts.map((part) =>
          part.type === 'text'
            ? { ...part, text: part.text.replace('fictional-secret-0123456789abcdef', '[凭据已隐藏]') }
            : part,
        ),
      }),
    })
    const event = {
      ...inbound(harness.connection.id, harness.channel.id),
      parts: [{ type: 'text' as const, text: '密钥 fictional-secret-0123456789abcdef' }],
    }

    const commit = await harness.runtime.acceptChannelInbound(event)

    const stored = harness.coreRepository.getChannelEvent(commit.channelEventId)
    expect(stored?.parts).toEqual([{ type: 'text', text: '密钥 [凭据已隐藏]' }])
    expect(harness.admissionCalls[0]?.events[0]?.parts).toEqual([{ type: 'text', text: '密钥 [凭据已隐藏]' }])
  })

  it('stores startup inbound facts without Session creation or feedback until admission opens', async () => {
    const feedback = vi.fn(() => Promise.resolve({ status: 'succeeded' as const }))
    const context = await setup(
      true,
      undefined,
      undefined,
      { startProcessingFeedback: feedback },
      { deferAdmission: true },
    )
    const facts: string[] = []
    context.runtime.subscribeFacts((fact) => facts.push(fact.sourceId))
    await context.runtime.acceptChannelInbound({
      ...inbound(context.connection.id, context.channel.id, 'deferred-one'),
      platformMessageId: 'synthetic-feedback-one',
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'deferred-two'))
    expect(context.coreRepository.events.size).toBe(2)
    expect(facts).toHaveLength(2)
    expect(context.sessionCalls).toEqual([])
    expect(context.runtimeRepository.episodes.size).toBe(0)
    expect(feedback).not.toHaveBeenCalled()
    expect(await context.runtime.recover()).toEqual({
      resumedEpisodes: 0,
      recoveredAdmissions: 0,
      recoveredOutbounds: 0,
      unknownDeliveries: 0,
    })
    await Promise.all([context.runtime.openAdmission(), context.runtime.openAdmission()])
    expect(context.admissionCalls).toHaveLength(1)
    expect(context.admissionCalls[0]?.events).toHaveLength(2)
    expect(feedback).toHaveBeenCalledOnce()
    await context.runtime.openAdmission()
    expect(context.admissionCalls).toHaveLength(1)
    await context.runtime.dispose()
    await expect(context.runtime.openAdmission()).rejects.toThrow('disposed')
  })

  it('skips quarantined Agents without failed Episodes and replays their backlog after repair', async () => {
    let compatible = false
    const context = await setup(true, undefined, undefined, undefined, {
      deferAdmission: true,
      canAdmitAgent: () => compatible,
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'quarantined'))
    await context.runtime.openAdmission()
    expect(context.runtimeRepository.episodes.size).toBe(0)
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'still-quarantined'))
    expect(context.runtimeRepository.episodes.size).toBe(0)
    compatible = true
    await context.runtime.openAdmission()
    expect(context.admissionCalls).toHaveLength(1)
    expect(context.admissionCalls[0]?.events).toHaveLength(2)
    expect([...context.runtimeRepository.episodes.values()].map(({ status }) => status)).toEqual(['active'])
  })

  it('dispatches startup Outbounds once and never reclassifies a live delivery on repeated open', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'outbox-seed'))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'already-sent' })
    await context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: '已送达' }] })
    const base = [...context.runtimeRepository.outbounds.values()][0]!
    const plannedId = OutboundIntentIdSchema.parse('out_STARTUPPLANNED')
    context.runtimeRepository.createOutboundPlan(
      {
        ...base.intent,
        id: plannedId,
        logicalMessageId: LogicalMessageIdSchema.parse('msg_STARTUPPLANNED'),
        state: 'planned',
      },
      [
        {
          ...base.deliveries[0]!,
          id: PhysicalDeliveryIdSchema.parse('phy_STARTUPPLANNED'),
          intentId: plannedId,
          state: 'planned',
        },
      ],
    )
    const inflightId = OutboundIntentIdSchema.parse('out_STARTUPINFLIGHT')
    context.runtimeRepository.createOutboundPlan(
      {
        ...base.intent,
        id: inflightId,
        logicalMessageId: LogicalMessageIdSchema.parse('msg_STARTUPINFLIGHT'),
        state: 'sending',
      },
      [
        {
          ...base.deliveries[0]!,
          id: PhysicalDeliveryIdSchema.parse('phy_STARTUPINFLIGHT'),
          intentId: inflightId,
          state: 'sending',
        },
      ],
    )
    const runtime = new ChannelRuntime(
      context.core,
      context.coreRepository,
      context.runtimeRepository,
      context.sessionDriver,
      { deferAdmission: true, resolveAdapter: () => context.adapter },
    )
    const before = context.adapter.deliveries.length
    await runtime.recover()
    expect(context.adapter.deliveries).toHaveLength(before)
    expect(context.runtimeRepository.getOutbound(inflightId).intent.state).toBe('sending')
    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'startup-planned-sent' })
    await runtime.openAdmission()
    expect(context.adapter.deliveries).toHaveLength(before + 1)
    expect(context.runtimeRepository.getOutbound(plannedId).intent.state).toBe('sent')
    expect(context.runtimeRepository.getOutbound(inflightId).intent.state).toBe('unknown')
    expect(context.runtimeRepository.getOutbound(base.intent.id)).toEqual(base)
    const liveId = OutboundIntentIdSchema.parse('out_CURRENTINFLIGHT')
    context.runtimeRepository.createOutboundPlan(
      {
        ...base.intent,
        id: liveId,
        logicalMessageId: LogicalMessageIdSchema.parse('msg_CURRENTINFLIGHT'),
        state: 'sending',
      },
      [
        {
          ...base.deliveries[0]!,
          id: PhysicalDeliveryIdSchema.parse('phy_CURRENTINFLIGHT'),
          intentId: liveId,
          state: 'sending',
        },
      ],
    )
    await runtime.openAdmission()
    expect(context.adapter.deliveries).toHaveLength(before + 1)
    expect(context.runtimeRepository.getOutbound(liveId).intent.state).toBe('sending')
    await runtime.dispose()
  })

  it('preserves quarantined persisted Admissions until their Agent becomes compatible', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'before-restart'))
    const admission = [...context.runtimeRepository.admissions.values()][0]!
    context.runtimeRepository.admissions.set(admission.id, { ...admission, state: 'claimed' })
    let compatible = false
    const runtime = new ChannelRuntime(
      context.core,
      context.coreRepository,
      context.runtimeRepository,
      context.sessionDriver,
      { deferAdmission: true, canAdmitAgent: () => compatible, resolveAdapter: () => context.adapter },
    )
    const callsBefore = context.sessionCalls.length
    await runtime.openAdmission()
    expect(context.sessionCalls).toHaveLength(callsBefore)
    expect(context.runtimeRepository.admissions.get(admission.id)?.state).toBe('claimed')
    compatible = true
    await runtime.openAdmission()
    expect(context.runtimeRepository.admissions.get(admission.id)?.state).toBe('logged-to-session')
    expect(context.admissionCalls).toHaveLength(2)
    expect(admission.triggerEventId).toBe(admission.eventIds[0])
    expect(context.admissionCalls[1]?.triggerEventId).toBe(admission.triggerEventId)
    await runtime.openAdmission()
    expect(context.admissionCalls).toHaveLength(2)
    await runtime.dispose()
  })

  it('waits for an opening lane on dispose and never admits its queued input', async () => {
    const context = await setup(true, undefined, undefined, undefined, { deferAdmission: true })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'held'))
    let created!: () => void
    const started = new Promise<void>((resolve) => {
      created = resolve
    })
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    context.sessionDriver.createSession = async ({ episodeId }) => {
      created()
      await pending
      return `dsh-${episodeId}`
    }
    const opening = context.runtime.openAdmission()
    await started
    let disposed = false
    const disposal = context.runtime.dispose().then(() => {
      disposed = true
    })
    await Promise.resolve()
    expect(disposed).toBe(false)
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'during-disposal'))
    finish()
    await Promise.all([opening, disposal])
    expect(context.admissionCalls).toHaveLength(0)
    expect(context.coreRepository.events.size).toBe(2)
    await expect(context.runtime.openAdmission()).rejects.toThrow('disposed')
  })

  it('keeps messages arriving during the startup sweep exactly once', async () => {
    const context = await setup(true, undefined, undefined, undefined, { deferAdmission: true })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'startup-first'))
    let created!: () => void
    const started = new Promise<void>((resolve) => {
      created = resolve
    })
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const createSession = context.sessionDriver.createSession.bind(context.sessionDriver)
    context.sessionDriver.createSession = async (input) => {
      created()
      await pending
      return createSession(input)
    }
    const opening = context.runtime.openAdmission()
    await started
    const lateInbound = context.runtime.acceptChannelInbound(
      inbound(context.connection.id, context.channel.id, 'startup-late'),
    )
    finish()
    await Promise.all([opening, lateInbound])
    const eventIds = context.admissionCalls.flatMap(({ events }) => events.map(({ id }) => id))
    expect(eventIds).toHaveLength(2)
    expect(new Set(eventIds).size).toBe(2)
  })

  it('persists group processing feedback and removes it after the Session becomes idle', async () => {
    const calls: string[] = []
    const context = await setup(true, undefined, undefined, {
      startProcessingFeedback: ({ platformMessageId }) => {
        calls.push(`start:${platformMessageId}`)
        return Promise.resolve({ status: 'succeeded' })
      },
      finishProcessingFeedback: ({ platformMessageId }) => {
        calls.push(`finish:${platformMessageId}`)
        return Promise.resolve({ status: 'succeeded' })
      },
      retractOwnMessage: () => Promise.resolve({ status: 'succeeded' }),
      nudgeMember: () => Promise.resolve({ status: 'succeeded' }),
    })
    await context.runtime.acceptChannelInbound({
      ...inbound(context.connection.id, context.channel.id, 'feedback-message'),
      platformMessageId: 'platform-message-1',
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls).toEqual(['start:platform-message-1', 'finish:platform-message-1'])
    expect(context.feedbackOrder[0]).toBe('persist')
    expect(context.adapterStateRows.size).toBe(0)
  })

  it.each([false, true])(
    'keeps a queued wake already handed over from claiming a newer message (ordinary injection: %s)',
    async (ordinaryInjection) => {
      const context = await setup()
      context.core.replaceBinding({
        channelId: context.channel.id,
        agentId: context.agent.definition.id,
        triggerPolicy: 'smart',
      })
      let openSession!: () => void
      const opening = new Promise<void>((resolve) => {
        openSession = resolve
      })
      const createSession = context.sessionDriver.createSession.bind(context.sessionDriver)
      context.sessionDriver.createSession = async (input) => {
        await opening
        return createSession(input)
      }
      const accept = (id: string) =>
        context.runtime.acceptChannelInbound({
          ...inbound(context.connection.id, context.channel.id, id),
          platformMessageId: id,
          ...(id === 'later-third' && ordinaryInjection ? {} : { facts: { mentionedBot: true } }),
        })
      let third: ReturnType<typeof accept> | undefined
      const admit = context.sessionDriver.admit.bind(context.sessionDriver)
      context.sessionDriver.admit = async (input) => {
        expect(input.events.map(({ id }) => id)).toContain(input.triggerEventId)
        if (third === undefined) {
          expect(input.events.map(({ dedupeKey }) => dedupeKey)).toEqual(['event:opening-first', 'event:queued-second'])
          if (ordinaryInjection) context.setSessionStatus('running')
          // It commits after the first batch was selected, while the second wake still waits for this lane.
          third = accept('later-third')
        }
        return admit(input)
      }
      // The first wake is still opening the session when the second message arrives and queues behind it.
      const first = accept('opening-first')
      await new Promise((resolve) => setTimeout(resolve, 0))
      const second = accept('queued-second')
      await new Promise((resolve) => setTimeout(resolve, 0))
      openSession()
      await Promise.all([first, second])
      expect(third).toBeDefined()
      await third
      const handedOver = context.admissionCalls.flatMap(({ events }) => events.map(({ dedupeKey }) => dedupeKey))
      expect(handedOver).toEqual(['event:opening-first', 'event:queued-second', 'event:later-third'])
      expect(handedOver.filter((key) => key === 'event:queued-second')).toHaveLength(1)
      expect(new Set(handedOver).size).toBe(handedOver.length)
      expect(context.admissionCalls.map(({ mode }) => mode)).toEqual([
        'followup',
        ordinaryInjection ? 'inject' : 'followup',
      ])
      expect(context.admissionCalls[1]).toMatchObject({
        triggerEventId: context.admissionCalls[1]?.events[0]?.id,
        replyRequired: !ordinaryInjection,
      })
      await context.runtime.dispose()
    },
  )

  it('reacts once per processing cycle, including injected messages after a reply consumes feedback', async () => {
    const calls: string[] = []
    let endTurn!: () => void
    let idle = new Promise<void>((resolve) => {
      endTurn = resolve
    })
    const context = await setup(true, undefined, undefined, {
      startProcessingFeedback: ({ platformMessageId }) => {
        calls.push(`start:${platformMessageId}`)
        return Promise.resolve({ status: 'succeeded' })
      },
      finishProcessingFeedback: ({ platformMessageId }) => {
        calls.push(`finish:${platformMessageId}`)
        return Promise.resolve({ status: 'succeeded' })
      },
    })
    context.sessionDriver.whenIdle = () => idle
    const accept = (id: string) =>
      context.runtime.acceptChannelInbound({
        ...inbound(context.connection.id, context.channel.id, id),
        platformMessageId: id,
      })
    await accept('first-trigger')
    context.setSessionStatus('running')
    await Promise.all([accept('injected-second'), accept('injected-third')])
    expect(calls).toEqual(['start:first-trigger'])
    // Both join the running turn together, each handed over once.
    expect(context.admissionCalls.slice(1).map((call) => call.mode)).toEqual(['inject'])
    expect(context.admissionCalls[1]?.events.map(({ dedupeKey }) => dedupeKey)).toEqual([
      'event:injected-second',
      'event:injected-third',
    ])
    const planOutbound: NonNullable<AdapterConnectionRuntime['planOutbound']> = ({ parts }) =>
      Promise.resolve([{ parts, consumesProcessingFeedback: true }])
    Object.defineProperty(context.adapter, 'planOutbound', { value: planOutbound })
    const episode = context.runtimeRepository.getActiveEpisode(context.channel.id, context.agent.definition.id)!
    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'fixture-reply' })
    await context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: '虚构回复。' }] })
    await accept('injected-after-reply')
    expect(calls).toEqual(['start:first-trigger'])
    endTurn()
    await new Promise((resolve) => setTimeout(resolve, 0))
    context.setSessionStatus('idle')
    idle = Promise.resolve()
    await accept('next-turn')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls).toEqual(['start:first-trigger', 'start:next-turn', 'finish:next-turn'])
  })

  it('does not attach a previous cycle whose cleanup is still in flight to the next reply', async () => {
    let endFirst!: () => void
    let finishCleanup!: () => void
    let cleanupStarted!: () => void
    const firstIdle = new Promise<void>((resolve) => {
      endFirst = resolve
    })
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve
    })
    const started = new Promise<void>((resolve) => {
      cleanupStarted = resolve
    })
    const calls: string[] = []
    const context = await setup(true, undefined, undefined, {
      startProcessingFeedback: ({ platformMessageId }) => {
        calls.push(platformMessageId)
        return Promise.resolve({ status: 'succeeded' })
      },
      finishProcessingFeedback: async () => {
        cleanupStarted()
        await cleanup
        return { status: 'succeeded' }
      },
    })
    context.sessionDriver.whenIdle = () => firstIdle
    const accept = (id: string) =>
      context.runtime.acceptChannelInbound({
        ...inbound(context.connection.id, context.channel.id, id),
        platformMessageId: id,
      })
    await accept('old-cycle')
    endFirst()
    await started
    let endNext!: () => void
    context.sessionDriver.whenIdle = () =>
      new Promise<void>((resolve) => {
        endNext = resolve
      })
    await accept('new-cycle')
    const planOutbound: NonNullable<AdapterConnectionRuntime['planOutbound']> = ({ parts }) =>
      Promise.resolve([{ parts, consumesProcessingFeedback: true }])
    Object.defineProperty(context.adapter, 'planOutbound', { value: planOutbound })
    const episode = context.runtimeRepository.getActiveEpisode(context.channel.id, context.agent.definition.id)!
    await context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: '新一轮的回复。' }] })
    expect(context.adapter.deliveries.at(-1)?.processingFeedback?.platformMessageId).toBe('new-cycle')
    finishCleanup()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await accept('after-old-cleanup')
    expect(calls).toEqual(['old-cycle', 'new-cycle'])
    endNext()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

  it('cancels delayed feedback retries on shutdown and preserves unresolved leases for recovery', async () => {
    vi.useFakeTimers()
    let finishes = 0
    try {
      const context = await setup(true, undefined, undefined, {
        startProcessingFeedback: () => Promise.resolve({ status: 'succeeded' }),
        finishProcessingFeedback: () => {
          finishes += 1
          return Promise.resolve({ status: 'failed', message: 'synthetic unavailable adapter' })
        },
      })
      await context.runtime.acceptChannelInbound({
        ...inbound(context.connection.id, context.channel.id, 'feedback-shutdown'),
        platformMessageId: 'fixture-message',
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      await context.runtime.stopProcessingFeedback()
      const stoppedCalls = finishes
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(finishes).toBe(stoppedCalls)
      expect(context.adapterStateRows.has('host/processing-feedback-leases')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('deduplicates concurrent feedback cleanup and preserves explicit cancellation reasons', async () => {
    const finishes: Array<{ platformMessageId: string; reason: string }> = []
    let releaseIdle!: () => void
    const idle = new Promise<void>((resolve) => {
      releaseIdle = resolve
    })
    let releaseFinish!: () => void
    const finished = new Promise<void>((resolve) => {
      releaseFinish = resolve
    })
    const context = await setup(true, undefined, undefined, {
      startProcessingFeedback: () => Promise.resolve({ status: 'succeeded' }),
      finishProcessingFeedback: async ({ platformMessageId, reason }) => {
        finishes.push({ platformMessageId, reason })
        await finished
        return { status: 'succeeded' }
      },
    })
    context.sessionDriver.whenIdle = () => idle
    await context.runtime.acceptChannelInbound({
      ...inbound(context.connection.id, context.channel.id, 'feedback-cancelled'),
      platformMessageId: 'platform-cancelled',
    })

    const clearing = context.runtime.clearBinding(context.channel.id)
    for (let attempt = 0; attempt < 20 && finishes.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    expect(finishes).toEqual([{ platformMessageId: 'platform-cancelled', reason: 'cancelled' }])

    releaseIdle()
    await Promise.resolve()
    await Promise.resolve()
    expect(finishes).toHaveLength(1)
    releaseFinish()
    await clearing
    expect(context.adapterStateRows.size).toBe(0)
  })

  it('deduplicates concurrent interaction requests before any platform side effect', async () => {
    let calls = 0
    const context = await setup(true, undefined, undefined, {
      nudgeMember: () => {
        calls += 1
        return Promise.resolve({ status: 'succeeded' })
      },
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'concurrent-nudge'))
    const episode = context.runtimeRepository.getActiveEpisode(context.channel.id, context.agent.definition.id)!
    const member = context.core.observeChannelMember({
      connectionId: context.connection.id,
      channelId: context.channel.id,
      platformUserId: 'fixture-member',
      observedAt: 100,
    }).member
    const input = { episodeId: episode.id, memberId: member.id, clientRequestId: 'concurrent-nudge-request' }
    const results = await Promise.all([
      context.runtime.nudgeChannelMember(input),
      context.runtime.nudgeChannelMember(input),
    ])
    expect(results[0]).toEqual(results[1])
    expect(calls).toBe(1)
  })

  it('durably deduplicates safe retract and nudge interactions', async () => {
    const retractCalls: string[] = []
    const nudgeCalls: string[] = []
    const context = await setup(true, undefined, undefined, {
      startProcessingFeedback: () => Promise.resolve({ status: 'succeeded' }),
      finishProcessingFeedback: () => Promise.resolve({ status: 'succeeded' }),
      retractOwnMessage: ({ platformMessageId }) => {
        retractCalls.push(platformMessageId)
        return Promise.resolve({ status: 'succeeded' })
      },
      nudgeMember: ({ memberId }) => {
        nudgeCalls.push(memberId)
        return Promise.resolve({ status: 'succeeded' })
      },
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'interaction-anchor'))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'outbound-platform-1' })
    const sent = await context.runtime.sendMessage({
      episodeId: episode.id,
      parts: [{ type: 'text', text: '稍后撤回' }],
    })
    const first = await context.runtime.retractChannelMessage({
      episodeId: episode.id,
      logicalMessageId: sent.logicalMessageId,
      clientRequestId: 'retract-request-1',
    })
    const replay = await context.runtime.retractChannelMessage({
      episodeId: episode.id,
      logicalMessageId: sent.logicalMessageId,
      clientRequestId: 'retract-request-1',
    })
    expect(first).toMatchObject({ status: 'succeeded' })
    expect(replay).toEqual(first)
    expect(retractCalls).toEqual(['outbound-platform-1'])
    expect([...context.coreRepository.events.values()]).toContainEqual(
      expect.objectContaining({ activityKey: 'message-recalled', targetPlatformMessageId: 'outbound-platform-1' }),
    )

    const members = ['member-a', 'member-b', 'member-c', 'member-d'].map(
      (platformUserId, index) =>
        context.core.observeChannelMember({
          connectionId: context.connection.id,
          channelId: context.channel.id,
          platformUserId,
          observedAt: 100 + index,
        }).member,
    )
    await expect(
      context.runtime.nudgeChannelMember({
        episodeId: episode.id,
        memberId: members[0]!.id,
        clientRequestId: 'nudge-1',
      }),
    ).resolves.toMatchObject({ status: 'succeeded' })
    await expect(
      context.runtime.nudgeChannelMember({
        episodeId: episode.id,
        memberId: members[0]!.id,
        clientRequestId: 'nudge-2',
      }),
    ).rejects.toThrow('30 秒')
    await context.runtime.nudgeChannelMember({
      episodeId: episode.id,
      memberId: members[1]!.id,
      clientRequestId: 'nudge-3',
    })
    await context.runtime.nudgeChannelMember({
      episodeId: episode.id,
      memberId: members[2]!.id,
      clientRequestId: 'nudge-4',
    })
    await expect(
      context.runtime.nudgeChannelMember({
        episodeId: episode.id,
        memberId: members[3]!.id,
        clientRequestId: 'nudge-5',
      }),
    ).rejects.toThrow('每分钟最多')
    expect(nudgeCalls).toHaveLength(3)
  })

  it('recovers valid feedback leases, ignores malformed rows and disables unsupported cleanup', async () => {
    const starts: string[] = []
    const finishes: string[] = []
    const context = await setup(true, undefined, undefined, {
      startProcessingFeedback: ({ platformMessageId }) => {
        starts.push(platformMessageId)
        return Promise.resolve({ status: 'succeeded' })
      },
      finishProcessingFeedback: ({ platformMessageId }) => {
        finishes.push(platformMessageId)
        return Promise.resolve({ status: 'unsupported', message: 'fixture unsupported' })
      },
      retractOwnMessage: () => Promise.resolve({ status: 'succeeded' }),
      nudgeMember: () => Promise.resolve({ status: 'succeeded' }),
    })
    const key = 'host/processing-feedback-leases'
    context.adapterStateRows.set(key, { malformed: true })
    await context.runtime.recoverProcessingFeedback()
    const base = {
      id: 'feedback:fixture',
      connectionId: context.connection.id,
      channelId: context.channel.id,
      episodeId: EpisodeIdSchema.parse('eps_FEEDBACK'),
      platformMessageId: 'platform-feedback',
      state: 'active',
      attempts: 0,
      createdAt: 100,
      updatedAt: 100,
    }
    context.adapterStateRows.set(key, [
      null,
      [],
      {},
      { ...base, id: 1 },
      { ...base, connectionId: 'invalid' },
      { ...base, channelId: 'invalid' },
      { ...base, episodeId: 'invalid' },
      { ...base, platformMessageId: 1 },
      { ...base, state: 'invalid' },
      { ...base, attempts: '0' },
      { ...base, createdAt: '100' },
      { ...base, updatedAt: '100' },
      { ...base, id: 'feedback:other', connectionId: 'con_OTHER' },
      base,
    ])
    await context.runtime.recoverProcessingFeedback()
    await context.runtime.stopProcessingFeedback()
    expect(finishes).toContain('platform-feedback')
    expect(context.adapterStateRows.has(key)).toBe(false)

    await context.runtime.acceptChannelInbound({
      ...inbound(context.connection.id, context.channel.id, 'feedback-disabled'),
      platformMessageId: 'platform-after-disable',
    })
    expect(starts).toEqual([])
  })

  it('drops a feedback start that definitely failed and reports it until the next success', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const calls: string[] = []
      let failNext = true
      const context = await setup(true, undefined, undefined, {
        startProcessingFeedback: ({ platformMessageId }) => {
          calls.push(`start:${platformMessageId}`)
          if (!failNext) return Promise.resolve({ status: 'succeeded' })
          failNext = false
          return Promise.resolve({ status: 'failed', message: '消息不存在' })
        },
        finishProcessingFeedback: ({ platformMessageId }) => {
          calls.push(`finish:${platformMessageId}`)
          return Promise.resolve({ status: 'succeeded' })
        },
      })
      const statusChanges: ConnectionId[] = []
      context.runtime.subscribeProcessingFeedbackStatus((connectionId) => statusChanges.push(connectionId))
      await context.runtime.acceptChannelInbound({
        ...inbound(context.connection.id, context.channel.id, 'feedback-failed'),
        platformMessageId: 'platform-failed',
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      // Nothing was put on the message, so nothing is taken off it.
      expect(calls).toEqual(['start:platform-failed'])
      expect(context.runtime.processingFeedbackStatus(context.connection.id)).toEqual({
        state: 'degraded',
        reason: '最近一次没挂上：消息不存在',
      })
      expect(warn.mock.calls.flat().join('\n')).toContain('消息不存在')

      await context.runtime.acceptChannelInbound({
        ...inbound(context.connection.id, context.channel.id, 'feedback-recovered', 103),
        platformMessageId: 'platform-recovered',
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(calls.slice(1)).toEqual(['start:platform-recovered', 'finish:platform-recovered'])
      expect(context.runtime.processingFeedbackStatus(context.connection.id)).toBeUndefined()
      expect(statusChanges).toEqual([context.connection.id, context.connection.id])
    } finally {
      warn.mockRestore()
    }
  })

  it('gives up on one stuck reaction without switching feedback off for the connection', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const starts: string[] = []
      const context = await setup(true, undefined, undefined, {
        startProcessingFeedback: ({ platformMessageId }) => {
          starts.push(platformMessageId)
          return Promise.resolve({ status: 'succeeded' })
        },
        finishProcessingFeedback: ({ platformMessageId }) =>
          platformMessageId === 'platform-stuck'
            ? Promise.resolve({ status: 'failed', message: '协议端超时' })
            : Promise.resolve({ status: 'succeeded' }),
      })
      context.adapterStateRows.set('host/processing-feedback-leases', [
        {
          id: 'feedback:stuck',
          connectionId: context.connection.id,
          channelId: context.channel.id,
          episodeId: EpisodeIdSchema.parse('eps_STUCK'),
          platformMessageId: 'platform-stuck',
          state: 'cleanup-pending',
          attempts: 6,
          createdAt: 100,
          updatedAt: 100,
        },
      ])
      await context.runtime.recoverProcessingFeedback()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(context.adapterStateRows.has('host/processing-feedback-leases')).toBe(false)
      expect(context.runtime.processingFeedbackStatus(context.connection.id)).toMatchObject({ state: 'degraded' })

      await context.runtime.acceptChannelInbound({
        ...inbound(context.connection.id, context.channel.id, 'feedback-after-stuck'),
        platformMessageId: 'platform-after-stuck',
      })
      expect(starts).toEqual(['platform-after-stuck'])
    } finally {
      warn.mockRestore()
    }
  })

  it('persists failed feedback starts and stops retrying after the durable attempt budget', async () => {
    const context = await setup(true, undefined, undefined, {
      startProcessingFeedback: () => Promise.reject(new Error('start failed')),
      finishProcessingFeedback: () => Promise.resolve({ status: 'succeeded' }),
      retractOwnMessage: () => Promise.resolve({ status: 'succeeded' }),
      nudgeMember: () => Promise.resolve({ status: 'succeeded' }),
    })
    await context.runtime.acceptChannelInbound({
      ...inbound(context.connection.id, context.channel.id, 'feedback-start-failed'),
      platformMessageId: 'platform-start-failed',
    })
    await context.runtime.stopProcessingFeedback()
    expect(context.adapterStateRows.has('host/processing-feedback-leases')).toBe(false)

    const exhausted = await setup(true, undefined, undefined, {
      startProcessingFeedback: () => Promise.resolve({ status: 'succeeded' }),
      finishProcessingFeedback: () => Promise.reject(new Error('cleanup failed')),
      retractOwnMessage: () => Promise.resolve({ status: 'succeeded' }),
      nudgeMember: () => Promise.resolve({ status: 'succeeded' }),
    })
    exhausted.adapterStateRows.set('host/processing-feedback-leases', [
      {
        id: 'feedback:exhausted',
        connectionId: exhausted.connection.id,
        channelId: exhausted.channel.id,
        episodeId: EpisodeIdSchema.parse('eps_EXHAUSTED'),
        platformMessageId: 'platform-exhausted',
        state: 'cleanup-pending',
        attempts: 6,
        createdAt: 100,
        updatedAt: 100,
      },
    ])
    await exhausted.runtime.recoverProcessingFeedback()
    await exhausted.runtime.stopProcessingFeedback()
    const storedLeases = exhausted.adapterStateRows.get('host/processing-feedback-leases')
    if (!Array.isArray(storedLeases)) throw new Error('Expected persisted feedback leases.')
    const storedLease = storedLeases[0]
    expect(storedLease).toMatchObject({ state: 'cleanup-pending' })
    expect(
      typeof (storedLease && typeof storedLease === 'object' && !Array.isArray(storedLease)
        ? storedLease['attempts']
        : undefined),
    ).toBe('number')
  })

  it('restores interaction intents, converts in-flight work to unknown and parses saved outcomes safely', async () => {
    const context = await setup(true, undefined, undefined, {
      startProcessingFeedback: () => Promise.resolve({ status: 'succeeded' }),
      finishProcessingFeedback: () => Promise.resolve({ status: 'succeeded' }),
      retractOwnMessage: () => Promise.resolve({ status: 'succeeded' }),
      nudgeMember: () => Promise.resolve({ status: 'succeeded' }),
    })
    await context.runtime.acceptChannelInbound(
      inbound(context.connection.id, context.channel.id, 'restore-interactions'),
    )
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    const member = context.core.observeChannelMember({
      connectionId: context.connection.id,
      channelId: context.channel.id,
      platformUserId: 'restored-member',
      observedAt: 100,
    }).member
    const base = {
      id: 'interaction:restored',
      connectionId: context.connection.id,
      channelId: context.channel.id,
      episodeId: episode.id,
      agentId: episode.agentId,
      clientRequestId: 'restore-planned',
      kind: 'nudge-member',
      targetId: member.id,
      state: 'planned',
      createdAt: 100,
      updatedAt: 100,
    }
    context.adapterStateRows.set('host/interaction-intents', [
      null,
      [],
      {},
      { ...base, id: 1 },
      { ...base, connectionId: 'invalid' },
      { ...base, channelId: 'invalid' },
      { ...base, episodeId: 'invalid' },
      { ...base, agentId: 'invalid' },
      { ...base, clientRequestId: 1 },
      { ...base, kind: 'invalid' },
      { ...base, targetId: 1 },
      { ...base, state: 'invalid' },
      { ...base, createdAt: '100' },
      { ...base, updatedAt: '100' },
      { ...base, id: 'interaction:other', connectionId: 'con_OTHER' },
      base,
      {
        ...base,
        id: 'interaction:succeeded',
        clientRequestId: 'restore-succeeded',
        state: 'succeeded',
        result: {
          intentId: 'interaction:succeeded',
          status: 'succeeded',
          message: '已恢复结果',
          outcomes: [
            null,
            [],
            {},
            { platformMessageId: 1, status: 'failed' },
            { platformMessageId: 'platform-1', status: 1 },
            { platformMessageId: 'platform-2', status: 'succeeded' },
            { platformMessageId: 'platform-3', status: 'failed', message: '失败原因' },
          ],
        },
      },
      {
        ...base,
        id: 'interaction:invalid-result',
        clientRequestId: 'restore-invalid-result',
        state: 'failed',
        result: 1,
      },
    ])
    const restoredPlanned = await context.runtime.nudgeChannelMember({
      episodeId: episode.id,
      memberId: member.id,
      clientRequestId: 'restore-planned',
    })
    expect(restoredPlanned.status).toBe('unknown')
    expect(restoredPlanned.message).toContain('重启')
    await expect(
      context.runtime.nudgeChannelMember({
        episodeId: episode.id,
        memberId: member.id,
        clientRequestId: 'restore-succeeded',
      }),
    ).resolves.toEqual({
      intentId: 'interaction:succeeded',
      status: 'succeeded',
      message: '已恢复结果',
      outcomes: [
        { platformMessageId: 'platform-2', status: 'succeeded' },
        { platformMessageId: 'platform-3', status: 'failed', message: '失败原因' },
      ],
    })
    const restoredInvalid = await context.runtime.nudgeChannelMember({
      episodeId: episode.id,
      memberId: member.id,
      clientRequestId: 'restore-invalid-result',
    })
    expect(restoredInvalid.status).toBe('unknown')
    expect(restoredInvalid.message).toContain('不会重复执行')
  })

  it('reports partial, unknown and failed retract outcomes without repeating side effects', async () => {
    const retractOutcomes: Array<'succeeded' | 'unknown' | 'failed' | 'throw'> = [
      'succeeded',
      'unknown',
      'failed',
      'unknown',
      'throw',
    ]
    const context = await setup(false, undefined, undefined, {
      startProcessingFeedback: () => Promise.resolve({ status: 'succeeded' }),
      finishProcessingFeedback: () => Promise.resolve({ status: 'succeeded' }),
      retractOwnMessage: () => {
        const outcome = retractOutcomes.shift()
        if (outcome === 'throw') return Promise.reject(new Error('fixture retract failure'))
        if (outcome === 'succeeded') return Promise.resolve({ status: 'succeeded' })
        return Promise.resolve({ status: outcome ?? 'failed', message: `fixture ${outcome ?? 'failed'}` })
      },
      nudgeMember: () => Promise.resolve({ status: 'succeeded' }),
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'retract-matrix'))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'partial-1' })
    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'partial-2' })
    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'partial-3' })
    const partial = await context.runtime.sendMessage({
      episodeId: episode.id,
      parts: [
        { type: 'text', text: '一' },
        { type: 'image', assetId: AssetIdSchema.parse('ast_PARTIAL') },
        { type: 'audio', assetId: AssetIdSchema.parse('ast_AUDIO') },
      ],
    })
    const partialRetraction = await context.runtime.retractChannelMessage({
      episodeId: episode.id,
      logicalMessageId: partial.logicalMessageId,
      clientRequestId: 'retract-partial',
    })
    expect(partialRetraction.status).toBe('partially-succeeded')
    expect(Array.isArray(partialRetraction.outcomes)).toBe(true)

    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'unknown-1' })
    const unknown = await context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: '二' }] })
    await expect(
      context.runtime.retractChannelMessage({
        episodeId: episode.id,
        logicalMessageId: unknown.logicalMessageId,
        clientRequestId: 'retract-unknown',
      }),
    ).resolves.toMatchObject({ status: 'unknown' })

    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'failed-1' })
    const failed = await context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: '三' }] })
    await expect(
      context.runtime.retractChannelMessage({
        episodeId: episode.id,
        logicalMessageId: failed.logicalMessageId,
        clientRequestId: 'retract-failed',
      }),
    ).resolves.toMatchObject({ status: 'failed' })

    context.adapter.queueReceipt({ status: 'failed', failure: { kind: 'invalid', message: 'not sent' } })
    const unsent = await context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: '四' }] })
    const unsentRetraction = await context.runtime.retractChannelMessage({
      episodeId: episode.id,
      logicalMessageId: unsent.logicalMessageId,
      clientRequestId: 'retract-unsent',
    })
    expect(unsentRetraction.status).toBe('failed')
    expect(unsentRetraction.message).toContain('没有可撤回')

    context.adapter.queueReceipt({ status: 'sent' })
    const sentWithoutPlatformId = await context.runtime.sendMessage({
      episodeId: episode.id,
      parts: [{ type: 'text', text: '平台仅确认发送成功' }],
    })
    const noIdRetraction = await context.runtime.retractChannelMessage({
      episodeId: episode.id,
      logicalMessageId: sentWithoutPlatformId.logicalMessageId,
      clientRequestId: 'retract-without-platform-id',
    })
    expect(noIdRetraction.status).toBe('failed')
    expect(noIdRetraction.message).toContain('没有可撤回')
  })

  it('validates interaction ownership, request ids, adapter support and nudge failures', async () => {
    const context = await setup(true, undefined, undefined, {
      startProcessingFeedback: () => Promise.resolve({ status: 'succeeded' }),
      finishProcessingFeedback: () => Promise.resolve({ status: 'succeeded' }),
      retractOwnMessage: () => Promise.resolve({ status: 'succeeded' }),
      nudgeMember: ({ clientRequestId }) =>
        clientRequestId === 'nudge-throw'
          ? Promise.reject(new Error('fixture nudge failure'))
          : Promise.resolve({ status: 'unknown', message: 'fixture unknown' }),
    })
    await context.runtime.acceptChannelInbound(
      inbound(context.connection.id, context.channel.id, 'interaction-validation'),
    )
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    const member = context.core.observeChannelMember({
      connectionId: context.connection.id,
      channelId: context.channel.id,
      platformUserId: 'validation-member',
      observedAt: 100,
    }).member
    await expect(
      context.runtime.nudgeChannelMember({ episodeId: episode.id, memberId: member.id, clientRequestId: '' }),
    ).rejects.toThrow('clientRequestId')
    await expect(
      context.runtime.nudgeChannelMember({
        episodeId: episode.id,
        memberId: ChannelMemberIdSchema.parse('mbr_MISSING'),
        clientRequestId: 'nudge-missing',
      }),
    ).rejects.toThrow('已知成员')
    await expect(
      context.runtime.nudgeChannelMember({
        episodeId: episode.id,
        memberId: member.id,
        clientRequestId: 'nudge-unknown',
      }),
    ).resolves.toMatchObject({ status: 'unknown' })
    context.setNow(31_000)
    await expect(
      context.runtime.nudgeChannelMember({
        episodeId: episode.id,
        memberId: member.id,
        clientRequestId: 'nudge-throw',
      }),
    ).resolves.toMatchObject({ status: 'failed', message: 'fixture nudge failure' })
    await expect(
      context.runtime.retractChannelMessage({
        episodeId: EpisodeIdSchema.parse('eps_MISSING'),
        logicalMessageId: LogicalMessageIdSchema.parse('msg_MISSING'),
        clientRequestId: 'missing-episode',
      }),
    ).rejects.toThrow('活动频道会话')
    await expect(
      context.runtime.retractChannelMessage({
        episodeId: episode.id,
        logicalMessageId: LogicalMessageIdSchema.parse('msg_MISSING'),
        clientRequestId: 'missing-message',
      }),
    ).rejects.toThrow('找不到')

    const unsupported = await setup()
    await unsupported.runtime.acceptChannelInbound(
      inbound(unsupported.connection.id, unsupported.channel.id, 'unsupported-interaction'),
    )
    const unsupportedEpisode = [...unsupported.runtimeRepository.episodes.values()][0]!
    const unsupportedMember = unsupported.core.observeChannelMember({
      connectionId: unsupported.connection.id,
      channelId: unsupported.channel.id,
      platformUserId: 'unsupported-member',
      observedAt: 100,
    }).member
    await expect(
      unsupported.runtime.nudgeChannelMember({
        episodeId: unsupportedEpisode.id,
        memberId: unsupportedMember.id,
        clientRequestId: 'unsupported-nudge',
      }),
    ).rejects.toThrow('不支持戳一戳')
  })

  it('creates a binding through the runtime after the channel becomes unbound', async () => {
    const context = await setup()
    await context.runtime.clearBinding(context.channel.id)
    expect(context.coreRepository.getBinding(context.channel.id)).toBeUndefined()

    await expect(
      context.runtime.replaceBinding({
        channelId: context.channel.id,
        agentId: context.agent.definition.id,
        triggerPolicy: 'always',
      }),
    ).resolves.toMatchObject({ channelId: context.channel.id, agentId: context.agent.definition.id })
  })

  it('creates one Episode and Admission for a replayed inbound event', async () => {
    const context = await setup()
    expect(
      (await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id))).inserted,
    ).toBe(true)
    expect(
      (await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id))).inserted,
    ).toBe(false)
    expect(context.runtimeRepository.episodes).toHaveLength(1)
    expect(context.runtimeRepository.admissions).toHaveLength(1)
    expect(context.sessionCalls.filter((call) => call.startsWith('create:'))).toHaveLength(1)
    expect([...context.runtimeRepository.admissions.values()][0]).toMatchObject({ state: 'logged-to-session' })
  })

  it('resolves Connection activity defaults with per-Channel on/off overrides', async () => {
    const context = await setup()
    const activity = {
      ...inbound(context.connection.id, context.channel.id, 'poke-default'),
      kind: 'control' as const,
      activityKey: 'member-poked' as const,
    }
    await context.runtime.acceptChannelInbound(activity)
    expect(context.coreRepository.events.size).toBe(1)
    expect(context.runtimeRepository.admissions).toHaveLength(0)

    context.core.updateConnectionActivityTriggerDefaults(context.connection.id, ['member-poked'])
    await context.runtime.acceptChannelInbound({
      ...activity,
      platformEventId: 'poke-default-enabled',
      dedupeKey: 'event:poke-default-enabled',
    })
    expect(context.runtimeRepository.admissions).toHaveLength(1)

    await context.runtime.replaceBinding({
      channelId: context.channel.id,
      agentId: context.agent.definition.id,
      triggerPolicy: 'always',
      activityTriggerOverrides: { 'member-poked': false },
    })
    await context.runtime.acceptChannelInbound({
      ...activity,
      platformEventId: 'poke-disabled',
      dedupeKey: 'event:poke-disabled',
    })
    expect(context.runtimeRepository.admissions).toHaveLength(1)

    context.core.updateConnectionActivityTriggerDefaults(context.connection.id, [])
    await context.runtime.replaceBinding({
      channelId: context.channel.id,
      agentId: context.agent.definition.id,
      triggerPolicy: 'always',
      activityTriggerOverrides: { 'member-poked': true },
    })
    await context.runtime.acceptChannelInbound({
      ...activity,
      platformEventId: 'poke-enabled',
      dedupeKey: 'event:poke-enabled',
    })
    expect(context.runtimeRepository.admissions).toHaveLength(2)

    await context.runtime.replaceBinding({
      channelId: context.channel.id,
      agentId: context.agent.definition.id,
      triggerPolicy: 'observe-only',
      activityTriggerOverrides: { 'member-poked': true },
    })
    await context.runtime.acceptChannelInbound({
      ...activity,
      platformEventId: 'poke-observed',
      dedupeKey: 'event:poke-observed',
    })
    expect(context.runtimeRepository.admissions).toHaveLength(2)
  })

  it('wakes the agent only for activities someone else directs at its own account, and caps a burst', async () => {
    const context = await setup(true, undefined, undefined, undefined, {
      activityDirectedAt: (_channelId, activityKey) =>
        activityKey === 'member-poked' ? 'member' : activityKey === 'message-reaction-added' ? 'message' : undefined,
    })
    context.core.updateConnectionActivityTriggerDefaults(context.connection.id, [
      'member-poked',
      'message-reaction-added',
    ])
    context.core.reportConnectionAccount({
      connectionId: context.connection.id,
      platformUserId: 'bot',
      observedAt: 100,
    })
    const observe = (platformUserId: string) =>
      context.core.observeChannelMember({
        connectionId: context.connection.id,
        channelId: context.channel.id,
        platformUserId,
        observedAt: 100,
      }).member
    const self = observe('bot')
    const alice = observe('alice')
    const bob = observe('bob')
    let sequence = 0
    const activity = (
      activityKey: 'member-poked' | 'message-reaction-added',
      sender: typeof alice,
      extra: { readonly facts?: Readonly<Record<string, string>>; readonly targetPlatformMessageId?: string } = {},
    ) => {
      sequence += 1
      return {
        ...inbound(context.connection.id, context.channel.id, `activity-${sequence}`),
        kind: 'control' as const,
        activityKey,
        senderMemberId: sender.id,
        ...extra,
      }
    }
    const admissions = () => [...context.runtimeRepository.admissions.values()].length

    // The account's own poke and a poke between two members stay context.
    await context.runtime.acceptChannelInbound(activity('member-poked', self, { facts: { targetMemberId: alice.id } }))
    await context.runtime.acceptChannelInbound(activity('member-poked', alice, { facts: { targetMemberId: bob.id } }))
    expect(admissions()).toBe(0)
    await context.runtime.acceptChannelInbound(activity('member-poked', alice, { facts: { targetMemberId: self.id } }))
    expect(admissions()).toBe(1)

    // A reaction counts only on a message the agent sent, and never when the account reacts itself.
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'agent-platform-1' })
    await context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: '在呢' }] })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'member-message'))
    const before = admissions()
    await context.runtime.acceptChannelInbound(
      activity('message-reaction-added', bob, { targetPlatformMessageId: 'platform-member-message' }),
    )
    await context.runtime.acceptChannelInbound(
      activity('message-reaction-added', self, { targetPlatformMessageId: 'agent-platform-1' }),
    )
    expect(admissions()).toBe(before)
    await context.runtime.acceptChannelInbound(
      activity('message-reaction-added', bob, { targetPlatformMessageId: 'agent-platform-1' }),
    )
    expect(admissions()).toBe(before + 1)

    // However it slips through, a burst of activities cannot keep waking the agent.
    for (let index = 0; index < 4; index += 1) {
      await context.runtime.acceptChannelInbound(
        activity('member-poked', alice, { facts: { targetMemberId: self.id } }),
      )
    }
    expect(admissions()).toBe(before + 2)
  })

  it('keeps messages of another local agent as context unless it addresses this agent or the binding opts in', async () => {
    const context = await setup()
    const other = context.core.createConnection({ adapterKey: 'fake', config: {} })
    context.core.createChannel({ connectionId: other.id, platformChannelId: 'main', kind: 'group' })
    context.core.reportConnectionAccount({ connectionId: other.id, platformUserId: '20002', observedAt: 100 })
    const recorder = context.core.observeChannelMember({
      connectionId: context.connection.id,
      channelId: context.channel.id,
      platformUserId: '20002',
      observedAt: 100,
    }).member
    const fromRecorder = (eventId: string, facts?: Readonly<Record<string, boolean>>) => ({
      ...inbound(context.connection.id, context.channel.id, eventId),
      senderMemberId: recorder.id,
      ...(facts === undefined ? {} : { facts }),
    })

    await context.runtime.acceptChannelInbound(fromRecorder('recorder-chat'))
    expect(context.runtimeRepository.admissions).toHaveLength(0)
    await context.runtime.acceptChannelInbound(fromRecorder('recorder-mention', { mentionedBot: true }))
    expect(context.runtimeRepository.admissions).toHaveLength(1)

    await context.runtime.replaceBinding({
      channelId: context.channel.id,
      agentId: context.agent.definition.id,
      triggerPolicy: 'always',
      localAgentMessages: 'trigger',
    })
    await context.runtime.acceptChannelInbound(fromRecorder('recorder-opted-in'))
    expect(context.runtimeRepository.admissions).toHaveLength(2)
  })

  it('admits private console inputs once even for a passive connection, injecting safely while busy', async () => {
    const c = await setup()
    const channelId = c.channel.id
    const binding = c.coreRepository.getBinding(channelId)!
    c.coreRepository.replaceBinding({ ...binding, triggerPolicy: 'mentioned-or-replied' })
    Object.assign(c.adapter.capabilities.outbound, { proactiveSend: false })
    const input = { channelId, clientRequestId: 'private-1', parts: [{ type: 'text' as const, text: '/status 示例' }] }
    const first = await c.runtime.postConsoleInput(input)
    expect(first.inserted).toBe(true)
    expect(await c.runtime.postConsoleInput(input)).toEqual({ ...first, inserted: false })
    expect(c.admissionCalls).toHaveLength(1)
    expect(c.admissionCalls[0]).toMatchObject({
      mode: 'followup',
      triggerEventId: first.channelEventId,
      replyRequired: false,
      events: [{ kind: 'control', facts: { consoleInput: true }, parts: input.parts }],
    })
    expect(c.admissionCalls[0]?.events[0]?.senderMemberId).toBeUndefined()
    c.setNow(125)
    c.setSessionStatus('running')
    await c.runtime.postConsoleInput({ ...input, clientRequestId: 'private-2' })
    expect(c.admissionCalls[1]).toMatchObject({ mode: 'inject', replyRequired: false })
    expect(c.sessionCalls.some((call) => call.startsWith('interrupt:'))).toBe(false)
    expect(c.adapter.deliveries).toHaveLength(0)
    expect(c.runtimeRepository.outbounds.size).toBe(0)
    await expect(c.runtime.sendAdminConsoleMessage({ ...input, channelOnly: true })).rejects.toThrow('proactive')
  })

  it('rejects private inputs with no responding agent and rejects a forged sender', async () => {
    const c = await setup()
    const channelId = c.channel.id
    const binding = c.coreRepository.getBinding(channelId)!
    const input = { channelId, parts: [{ type: 'text' as const, text: '仅内部' }] }
    await expect(
      c.runtime.acceptChannelInbound({
        ...inbound(c.connection.id, channelId),
        facts: { consoleInput: true },
      }),
    ).rejects.toThrow('平台消息')
    c.coreRepository.replaceBinding({ ...binding, paused: true })
    await expect(c.runtime.postConsoleInput(input)).rejects.toThrow('无法处理')
    c.coreRepository.replaceBinding({ ...binding, triggerPolicy: 'observe-only' })
    await expect(c.runtime.postConsoleInput(input)).rejects.toThrow('无法处理')
    c.coreRepository.clearBinding(channelId)
    await expect(c.runtime.postConsoleInput(input)).rejects.toThrow('尚未绑定')
    expect(c.sessionCalls).toEqual([])
    expect(c.adapter.deliveries).toHaveLength(0)
  })

  it('delivers an isolated message with a receipt without opening a session or telling an active one', async () => {
    const c = await setup()
    const input = { channelId: c.channel.id, channelOnly: true, parts: [{ type: 'text' as const, text: '仅群内' }] }
    c.adapter.queueReceipt({ status: 'sent', platformMessageId: 'isolated-1' })
    await expect(c.runtime.sendAdminConsoleMessage(input)).resolves.toMatchObject({ status: 'sent' })
    expect(c.sessionCalls).toEqual([])
    const outbound = [...c.runtimeRepository.outbounds.values()][0]!
    expect(outbound.intent.episodeId).toBeUndefined()
    expect(outbound.intent.sourceTurnId).toBe('admin-console-isolated')
    await c.runtime.acceptChannelInbound(inbound(c.connection.id, c.channel.id))
    const before = [...c.sessionCalls]
    c.setSessionStatus('running')
    c.adapter.queueReceipt({ status: 'sent', platformMessageId: 'isolated-2' })
    await c.runtime.sendAdminConsoleMessage(input)
    expect(c.adapter.deliveries.map(({ parts }) => parts)).toEqual([input.parts, input.parts])
    expect(c.sessionCalls).toEqual(before)
  })

  it('sends admin console outbound as the robot account and notifies the session without a model turn', async () => {
    const context = await setup()
    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'console-1' })
    const signal = new AbortController().signal
    const result = await context.runtime.sendAdminConsoleMessage({
      channelId: context.channel.id,
      parts: [{ type: 'text', text: '今晚维护' }],
      clientRequestId: 'console-request-1',
      signal,
    })
    expect(result).toMatchObject({ status: 'sent' })
    expect(context.adapter.deliveries).toHaveLength(1)
    expect(context.adapter.deliveries[0]?.parts).toEqual([{ type: 'text', text: '今晚维护' }])
    const outbound = [...context.runtimeRepository.outbounds.values()][0]
    expect(outbound?.intent.sourceTurnId).toBe('admin-console')
    expect(outbound?.intent.clientRequestId).toBe('console-request-1')
    expect(context.sessionCalls.some((call) => call.startsWith('create:'))).toBe(true)
    expect(context.sessionCalls.some((call) => call.startsWith('console-outbound:'))).toBe(true)
    expect(context.sessionCalls.some((call) => call.startsWith('admit:'))).toBe(false)
  })

  it('validates admin console targets before proactive delivery', async () => {
    const context = await setup()
    const message = { parts: [{ type: 'text' as const, text: '维护通知' }] }

    await expect(
      context.runtime.sendAdminConsoleMessage({
        channelId: ChannelIdSchema.parse('chn_missing'),
        ...message,
      }),
    ).rejects.toThrow('Unknown channel')

    const webChannel = context.core.createChannel({
      connectionId: context.connection.id,
      platformChannelId: 'internal-console',
      kind: 'internal',
    })
    await expect(context.runtime.sendAdminConsoleMessage({ channelId: webChannel.id, ...message })).rejects.toThrow(
      'Web channels accept inbound conversation',
    )

    const unboundChannel = context.core.createChannel({
      connectionId: context.connection.id,
      platformChannelId: 'unbound-console',
      kind: 'group',
    })
    await expect(context.runtime.sendAdminConsoleMessage({ channelId: unboundChannel.id, ...message })).rejects.toThrow(
      'Channel has no Binding',
    )

    const unavailableRuntime = new ChannelRuntime(
      context.core,
      context.coreRepository,
      context.runtimeRepository,
      context.sessionDriver,
      { resolveAdapter: () => undefined },
    )
    await expect(
      unavailableRuntime.sendAdminConsoleMessage({ channelId: context.channel.id, ...message }),
    ).rejects.toThrow('Connection adapter is not running')

    Object.assign(context.adapter.capabilities.outbound, { proactiveSend: false })
    await expect(
      context.runtime.sendAdminConsoleMessage({ channelId: context.channel.id, ...message }),
    ).rejects.toThrow('Adapter does not allow proactive send')
  })

  it('notifies the session for partially sent and unknown admin console delivery', async () => {
    const context = await setup(false)
    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'console-partial-1' })
    context.adapter.queueReceipt({
      status: 'failed',
      failure: { kind: 'permanent', message: 'attachment rejected' },
    })
    await expect(
      context.runtime.sendAdminConsoleMessage({
        channelId: context.channel.id,
        parts: [
          { type: 'text', text: '维护说明' },
          { type: 'file', assetId: AssetIdSchema.parse('ast_console'), name: 'notice.txt' },
        ],
      }),
    ).resolves.toMatchObject({ status: 'partially-sent' })

    context.adapter.queueReceipt({ status: 'unknown', message: 'response lost after submit' })
    await expect(
      context.runtime.sendAdminConsoleMessage({
        channelId: context.channel.id,
        parts: [{ type: 'text', text: '补充说明' }],
      }),
    ).resolves.toMatchObject({ status: 'unknown' })
    expect(context.sessionCalls.filter((call) => call.startsWith('console-outbound:'))).toHaveLength(2)
  })

  it('splits non-mixed delivery, preserves partial success and deduplicates clientRequestId', async () => {
    const context = await setup(false)
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'platform-1' })
    context.adapter.queueReceipt({
      status: 'failed',
      failure: { kind: 'permanent', message: 'media rejected' },
    })
    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'platform-3' })
    const input = {
      episodeId: episode.id,
      parts: [
        { type: 'text' as const, text: '结果' },
        { type: 'file' as const, assetId: AssetIdSchema.parse('ast_ASSET1'), name: 'result.txt' },
        { type: 'text' as const, text: '补充说明' },
      ],
      clientRequestId: 'request-1',
    }
    const first = await context.runtime.sendMessage(input)
    const replay = await context.runtime.sendMessage(input)
    expect(first.status).toBe('partially-sent')
    expect(replay).toEqual(first)
    expect(context.adapter.deliveries).toHaveLength(3)
  })

  it('waits out the remaining gap before a message that follows another in the same channel', async () => {
    const sleeps: number[] = []
    const gapInputs: string[] = []
    const context = await setup(true, undefined, undefined, undefined, {
      messageGapMs: (_channelId, parts) => {
        gapInputs.push(parts.map((part) => (part.type === 'text' ? part.text : part.type)).join(''))
        return 1000
      },
      sleep: (ms) => {
        sleeps.push(ms)
        return Promise.resolve()
      },
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'pacing-seed'))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    context.setNow(1_000)
    await context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: '第一条' }] })
    context.setNow(1_400)
    const second = { episodeId: episode.id, parts: [{ type: 'text' as const, text: '第二条' }], clientRequestId: 'r2' }
    await context.runtime.sendMessage(second)
    context.setNow(1_500)
    await context.runtime.sendMessage(second)
    context.setNow(5_000)
    await context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: '很久以后' }] })
    expect(sleeps).toEqual([600])
    expect(gapInputs).toEqual(['第二条', '很久以后'])
    expect(context.adapter.deliveries).toHaveLength(3)
  })

  it('stops waiting and sends nothing when the turn is cancelled during the gap', async () => {
    const context = await setup(true, undefined, undefined, undefined, { messageGapMs: () => 60_000 })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'pacing-abort'))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    await context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: '先说一句' }] })
    const controller = new AbortController()
    const pending = context.runtime.sendMessage({
      episodeId: episode.id,
      parts: [{ type: 'text', text: '被取消' }],
      signal: controller.signal,
    })
    controller.abort(new Error('turn cancelled'))
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(context.adapter.deliveries).toHaveLength(1)
    expect(context.runtimeRepository.outbounds.size).toBe(1)
  })

  it('batches triggered Channel Events that were persisted before a runtime failure', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'event-1', 101))
    context.core.appendInbound(inbound(context.connection.id, context.channel.id, 'event-2', 102))
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'event-3', 103))
    const admissions = [...context.runtimeRepository.admissions.values()]
    expect(admissions).toHaveLength(2)
    expect(admissions[1]?.eventIds).toHaveLength(2)
  })

  it('applies display-only revisions in place and rolls incompatible revisions into a handoff Session', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    const displayRevision = context.core.reviseAgent(context.agent.definition.id, context.agent.revision.id, {
      displayName: '小奈·新名称',
      persona: '',
      model: { provider: 'deepseek', model: 'v4' },
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'event-2'))
    expect(context.runtimeRepository.getEpisode(episode.id)).toMatchObject({
      id: episode.id,
      dshSessionId: episode.dshSessionId,
      agentRevisionId: displayRevision.revision.id,
    })
    expect(context.sessionCalls.some((call) => call.startsWith(`revise:${episode.agentRevisionId}:`))).toBe(true)

    const incompatibleRevision = context.core.reviseAgent(context.agent.definition.id, displayRevision.revision.id, {
      displayName: '小奈·新名称',
      persona: '这一修改会改变模型输入。',
      model: { provider: 'deepseek', model: 'v4' },
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'event-3', 103))
    expect(context.runtimeRepository.getEpisode(episode.id)).toMatchObject({
      status: 'closed',
      closeReason: 'incompatible-revision',
      agentRevisionId: displayRevision.revision.id,
    })
    const active = [...context.runtimeRepository.episodes.values()].find(({ status }) => status === 'active')
    expect(active).toMatchObject({ agentRevisionId: incompatibleRevision.revision.id })
    expect(active?.id).not.toBe(episode.id)
    expect(active?.dshSessionId).not.toBe(episode.dshSessionId)
    expect(context.runtimeRepository.handoffs).toHaveLength(1)
    expect(context.runtimeRepository.handoffs[0]?.sourceEventIds).toHaveLength(2)
    expect(context.runtimeRepository.handoffs[0]?.recentEventIds).toHaveLength(2)
    expect(context.runtimeRepository.admissions).toHaveLength(3)

    context.core.reviseAgent(context.agent.definition.id, incompatibleRevision.revision.id, {
      displayName: '小奈·新名称',
      persona: '这是第二次不兼容修改。',
      model: { provider: 'deepseek', model: 'v4' },
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'event-4', 104))
    expect(context.handoffInputs).toHaveLength(2)
    expect(context.handoffInputs[1]?.previousHandoff?.id).toBe(context.runtimeRepository.handoffs[0]?.id)
  })

  it('continues rollover with a deterministic fallback when handoff generation throws', async () => {
    const context = await setup(true, undefined, () => Promise.reject(new Error('summary unavailable')))
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id))
    const first = [...context.runtimeRepository.episodes.values()][0]!
    context.core.reviseAgent(context.agent.definition.id, context.agent.revision.id, {
      displayName: '小奈',
      persona: '触发不兼容切换。',
      model: { provider: 'deepseek', model: 'v4' },
    })

    await expect(
      context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'event-2', 103)),
    ).resolves.toMatchObject({ inserted: true })
    expect(context.runtimeRepository.getEpisode(first.id)).toMatchObject({ status: 'closed' })
    expect([...context.runtimeRepository.episodes.values()].filter(({ status }) => status === 'active')).toHaveLength(1)
    expect(context.runtimeRepository.handoffs[0]?.summary).toContain('模型压缩摘要不可用')
    expect(context.runtimeRepository.handoffs[0]?.sourceEventIds).toHaveLength(1)
  })

  it('serializes one lane and injects ordinary messages that arrive while DSH is running', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id))
    context.setSessionStatus('running')
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, `running-${index}`)),
      ),
    )

    expect(context.maxActiveAdmissions()).toBe(1)
    // Messages queued behind the busy lane go in together, each exactly once.
    const injected = [...context.runtimeRepository.admissions.values()].slice(1)
    expect(injected.every(({ mode }) => mode === 'inject')).toBe(true)
    const injectedEvents = injected.flatMap(({ eventIds }) => eventIds)
    expect(injectedEvents).toHaveLength(20)
    expect(new Set(injectedEvents).size).toBe(20)
    expect(context.sessionCalls.filter((call) => call.startsWith('admit:inject:'))).toHaveLength(injected.length)
  })

  it('recovers a DSH-committed Admission and marks an in-flight delivery unknown without resending', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    const admission = [...context.runtimeRepository.admissions.values()][0]!
    context.runtimeRepository.admissions.set(admission.id, {
      id: admission.id,
      episodeId: admission.episodeId,
      eventIds: admission.eventIds,
      mode: admission.mode,
      state: 'claimed',
      createdAt: admission.createdAt,
    })
    context.markAdmissionPersisted(admission.id, 'dsh-existing-message')

    context.adapter.queueReceipt({ status: 'sent', platformMessageId: 'already-submitted' })
    await context.runtime.sendMessage({
      episodeId: episode.id,
      parts: [{ type: 'text', text: '可能已经送达' }],
      clientRequestId: 'recovery-outbound',
    })
    const outbound = [...context.runtimeRepository.outbounds.values()][0]!
    context.runtimeRepository.outbounds.set(outbound.intent.id, {
      intent: { ...outbound.intent, state: 'sending' },
      deliveries: outbound.deliveries.map((delivery) => ({ ...delivery, state: 'sending' as const })),
      receipts: [],
    })
    const deliveriesBeforeRecovery = context.adapter.deliveries.length

    expect(await context.runtime.recover()).toEqual({
      resumedEpisodes: 1,
      recoveredAdmissions: 1,
      recoveredOutbounds: 1,
      unknownDeliveries: 1,
    })
    expect(context.runtimeRepository.admissions.get(admission.id)).toMatchObject({
      state: 'logged-to-session',
      dshMessageId: 'dsh-existing-message',
    })
    expect(context.runtimeRepository.getOutbound(outbound.intent.id).intent.state).toBe('unknown')
    expect(context.adapter.deliveries).toHaveLength(deliveriesBeforeRecovery)
  })

  it('reports each settled delivery, recovered ones too, and tells the sender which message it planned', async () => {
    const settled: string[] = []
    const context = await setup(true, undefined, undefined, undefined, {
      onOutboundSettled: (snapshot) => settled.push(`${snapshot.intent.id}:${snapshot.intent.state}`),
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    const planned: string[] = []
    const result = await context.runtime.sendMessage({
      episodeId: episode.id,
      parts: [{ type: 'text', text: '第一条' }],
      clientRequestId: 'settled-outbound',
      onIntentPlanned: (intent) => planned.push(intent.logicalMessageId),
    })
    expect(planned).toEqual([result.logicalMessageId])
    const outbound = [...context.runtimeRepository.outbounds.values()][0]!
    expect(settled).toEqual([`${outbound.intent.id}:sent`])

    // A repeated request is answered from the stored message and plans nothing.
    await context.runtime.sendMessage({
      episodeId: episode.id,
      parts: [{ type: 'text', text: '第一条' }],
      clientRequestId: 'settled-outbound',
      onIntentPlanned: (intent) => planned.push(intent.logicalMessageId),
    })
    expect(planned).toHaveLength(1)

    context.runtimeRepository.outbounds.set(outbound.intent.id, {
      intent: { ...outbound.intent, state: 'sending' },
      deliveries: outbound.deliveries.map((delivery) => ({ ...delivery, state: 'sending' as const })),
      receipts: [],
    })
    await context.runtime.recover()
    expect(settled).toEqual([`${outbound.intent.id}:sent`, `${outbound.intent.id}:unknown`])
  })

  it('closes only the Episode whose stored conversation cannot be read and keeps recovering the rest', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    context.sessionDriver.createSession = () => Promise.reject(new UnrecoverableSessionError('示例会话记录损坏'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await expect(context.runtime.recover()).resolves.toMatchObject({ resumedEpisodes: 0 })
    } finally {
      errors.mockRestore()
    }
    expect(context.runtimeRepository.getEpisode(episode.id)).toMatchObject({
      status: 'closed',
      closeReason: 'unrecoverable-session',
    })
  })

  it('hands an Episode whose model provider is gone off to the current Revision instead of leaving the channel silent', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    const current = context.core.reviseAgent(context.agent.definition.id, context.agent.revision.id, {
      displayName: '小奈',
      persona: '换了模型供应商。',
      model: { provider: 'other-provider', model: 'v5' },
    })
    const createSession = context.sessionDriver.createSession.bind(context.sessionDriver)
    context.sessionDriver.createSession = (input) =>
      input.agentRevisionId === episode.agentRevisionId
        ? Promise.reject(new SessionModelUnavailableError('模型供应商 deepseek 尚未启用。'))
        : createSession(input)
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await expect(context.runtime.recover()).resolves.toMatchObject({ resumedEpisodes: 1 })
    } finally {
      warnings.mockRestore()
    }
    expect(context.runtimeRepository.getEpisode(episode.id)).toMatchObject({
      status: 'closed',
      closeReason: 'incompatible-revision',
    })
    const active = [...context.runtimeRepository.episodes.values()].find(({ status }) => status === 'active')
    expect(active).toMatchObject({ agentRevisionId: current.revision.id })
    expect(context.runtimeRepository.handoffs).toHaveLength(1)
    // The channel keeps answering in the new Session.
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'after-handoff', 104))
    expect(context.runtimeRepository.getEpisode(active!.id)?.lastAdmittedEventId).toBeDefined()
  })

  it('stops a live Episode only after the owned DSH Session reaches its cancellation boundary', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    expect(await context.runtime.stopEpisode(episode.id, 'permission-revoked')).toMatchObject({
      status: 'closed',
      closeReason: 'permission-revoked',
      closedAtEventId: episode.lastAdmittedEventId,
    })
    await expect(
      context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: '不能再发送' }] }),
    ).rejects.toThrow('inactive Episode')
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'fresh-event', 103))
    const fresh = [...context.runtimeRepository.episodes.values()].find(({ status }) => status === 'active')
    expect(fresh?.id).not.toBe(episode.id)
    expect(context.runtimeRepository.handoffs).toHaveLength(0)
  })

  it('rolls over after the configured idle gap but never because Session context merely grew', async () => {
    const context = await setup(true, 1000)
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'idle-1', 100))
    const first = [...context.runtimeRepository.episodes.values()][0]!
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'idle-2', 1099))
    expect(context.runtimeRepository.getEpisode(first.id)?.status).toBe('active')
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'idle-3', 2100))
    expect(context.runtimeRepository.getEpisode(first.id)).toMatchObject({
      status: 'closed',
      closeReason: 'idle-timeout',
    })
    expect([...context.runtimeRepository.episodes.values()].filter(({ status }) => status === 'active')).toHaveLength(1)
  })

  it('keeps an idle session below its occupancy threshold and checks again on the next idle wake', async () => {
    const context = await setup(true, 1000)
    context.sessionDriver.shouldCompactIdleSession = () => false
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'low-1', 100))
    const first = [...context.runtimeRepository.episodes.values()][0]!
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'low-2', 1100))
    expect(context.runtimeRepository.getEpisode(first.id)?.status).toBe('active')
    expect(context.handoffInputs).toHaveLength(0)
    expect(context.admissionCalls.at(-1)?.dshSessionId).toBe(first.dshSessionId)

    context.sessionDriver.shouldCompactIdleSession = () => true
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'high-1', 1200))
    expect(context.runtimeRepository.getEpisode(first.id)?.status).toBe('active')
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'high-2', 2200))
    expect(context.runtimeRepository.getEpisode(first.id)?.closeReason).toBe('idle-timeout')
    expect(context.handoffInputs).toHaveLength(1)
  })

  it('keeps idle sessions without occupancy support while still allowing manual and incompatible rollovers', async () => {
    const context = await setup(true, 1000)
    delete context.sessionDriver.shouldCompactIdleSession
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'unknown-1', 100))
    const first = [...context.runtimeRepository.episodes.values()][0]!
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'unknown-2', 1100))
    expect(context.runtimeRepository.getEpisode(first.id)?.status).toBe('active')
    expect(context.handoffInputs).toHaveLength(0)
    const next = await context.runtime.rolloverEpisode(first.id)
    expect(context.runtimeRepository.getEpisode(first.id)?.closeReason).toBe('manual')

    context.core.reviseAgent(context.agent.definition.id, context.agent.revision.id, {
      displayName: context.agent.revision.displayName,
      model: context.agent.revision.model,
      persona: '新的设定',
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'revised', 1200))
    expect(context.runtimeRepository.getEpisode(next.id)?.closeReason).toBe('incompatible-revision')
  })

  it('supports an explicit new Session without fabricating a new Channel Event', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id))
    const first = [...context.runtimeRepository.episodes.values()][0]!
    const eventCount = context.runtimeRepository.admissions.size
    const next = await context.runtime.rolloverEpisode(first.id)
    expect(context.runtimeRepository.getEpisode(first.id)).toMatchObject({ status: 'closed', closeReason: 'manual' })
    expect(next).toMatchObject({ status: 'active', openedAtEventId: first.lastAdmittedEventId })
    expect(next.dshSessionId).not.toBe(first.dshSessionId)
    expect(context.runtimeRepository.admissions).toHaveLength(eventCount)
  })

  it('covers every trigger policy and admits a non-triggering event while the Session is running', async () => {
    const event = (facts?: ChannelEventRecord['facts']): ChannelEventRecord => ({
      id: ChannelEventIdSchema.parse('evt_trigger'),
      logicalMessageId: LogicalMessageIdSchema.parse('msg_trigger'),
      channelId: ChannelIdSchema.parse('chn_trigger'),
      kind: 'message-created',
      parts: [{ type: 'text', text: 'trigger' }],
      sourceTimestamp: 1,
      receivedAt: 1,
      dedupeKey: 'trigger',
      searchText: 'trigger',
      ...(facts === undefined ? {} : { facts }),
    })
    const binding = (triggerPolicy: BindingRecord['triggerPolicy']): BindingRecord => ({
      channelId: ChannelIdSchema.parse('chn_trigger'),
      agentId: AgentIdSchema.parse('agt_trigger'),
      triggerPolicy,
      paused: false,
      processingFeedback: 'auto',
      localAgentMessages: 'observe',
      activityTriggerOverrides: {},
      responseTiming: {},
      boundAt: 1,
    })

    expect(isTriggered(binding('always'), event())).toBe(true)
    expect(isTriggered(binding('observe-only'), event())).toBe(false)
    expect(isTriggered(binding('mentioned-or-replied'), event())).toBe(false)
    expect(isTriggered(binding('mentioned-or-replied'), event({ mentionedBot: true }))).toBe(true)
    expect(isTriggered(binding('mentioned-or-replied'), event({ replyToBot: true }))).toBe(true)
    expect(isTriggered(binding('command'), event({ command: '' }))).toBe(false)
    expect(isTriggered(binding('command'), event({ command: 123 }))).toBe(false)
    expect(isTriggered(binding('command'), event({ command: '/help' }))).toBe(true)
    expect(isTriggered(binding('always'), event({ consoleAnchor: true }))).toBe(false)

    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'initial'))
    expect(context.admissionCalls.at(-1)?.replyRequired).toBe(true)
    context.core.replaceBinding({
      channelId: context.channel.id,
      agentId: context.agent.definition.id,
      triggerPolicy: 'observe-only',
    })
    context.setSessionStatus('running')
    await context.runtime.acceptChannelInbound(
      inbound(context.connection.id, context.channel.id, 'running-observe-only'),
    )
    expect([...context.runtimeRepository.admissions.values()]).toHaveLength(2)
    expect([...context.runtimeRepository.admissions.values()][1]).toMatchObject({ mode: 'inject' })
    expect(context.admissionCalls.at(-1)?.replyRequired).toBe(false)

    context.core.replaceBinding({
      channelId: context.channel.id,
      agentId: context.agent.definition.id,
      triggerPolicy: 'mentioned-or-replied',
    })
    await context.runtime.acceptChannelInbound({
      ...inbound(context.connection.id, context.channel.id, 'running-mention'),
      facts: { mentionedBot: true },
    })
    expect(context.admissionCalls.at(-1)?.replyRequired).toBe(true)

    context.core.replaceBinding({
      channelId: context.channel.id,
      agentId: context.agent.definition.id,
      triggerPolicy: 'command',
    })
    await context.runtime.acceptChannelInbound({
      ...inbound(context.connection.id, context.channel.id, 'running-command'),
      facts: { command: '/status' },
    })
    expect(context.admissionCalls.at(-1)?.replyRequired).toBe(true)
  })

  it('publishes inbound and outbound facts while isolating and removing listeners', async () => {
    const context = await setup()
    const observed: string[] = []
    const throwingUnsubscribe = context.runtime.subscribeFacts((fact) => {
      observed.push(`${fact.kind}:${fact.sourceId}`)
      throw new Error('projection failed')
    })
    const unsubscribe = context.runtime.subscribeFacts((fact) => {
      observed.push(`${fact.kind}:${fact.sourceId}`)
    })

    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'facts-inbound'))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    await context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: 'facts-outbound' }] })
    expect(observed.filter((fact) => fact.startsWith('inbound:'))).toHaveLength(2)
    expect(observed.filter((fact) => fact.startsWith('outbound:'))).toHaveLength(4)

    unsubscribe()
    throwingUnsubscribe()
    const before = observed.length
    await context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: 'after-unsubscribe' }] })
    expect(observed).toHaveLength(before)
  })

  it('rejects an invalid rollover option and allows rollover with idle detection disabled', async () => {
    await expect(setup(true, 0)).rejects.toThrow('idleRolloverMs must be a positive integer or false')
    const context = await setup(true, false)
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'no-idle-1', 100))
    const first = [...context.runtimeRepository.episodes.values()][0]!
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'no-idle-2', 100_000))
    expect(context.runtimeRepository.getEpisode(first.id)?.status).toBe('active')
  })

  it('recovers pending and claimed Admissions by checking the Session before re-admitting', async () => {
    const pendingContext = await setup()
    await pendingContext.runtime.acceptChannelInbound(
      inbound(pendingContext.connection.id, pendingContext.channel.id, 'pending'),
    )
    const pendingEpisode = [...pendingContext.runtimeRepository.episodes.values()][0]!
    const pendingAdmission = [...pendingContext.runtimeRepository.admissions.values()][0]!
    pendingContext.runtimeRepository.admissions.set(pendingAdmission.id, {
      id: pendingAdmission.id,
      episodeId: pendingAdmission.episodeId,
      eventIds: pendingAdmission.eventIds,
      mode: pendingAdmission.mode,
      state: 'pending',
      createdAt: pendingAdmission.createdAt,
    })

    await expect(pendingContext.runtime.recover()).resolves.toMatchObject({
      resumedEpisodes: 1,
      recoveredAdmissions: 1,
    })
    expect(pendingContext.runtimeRepository.getEpisode(pendingEpisode.id)).toMatchObject({
      status: 'active',
      lastAdmittedEventId: pendingAdmission.eventIds.at(-1),
    })
    expect(pendingContext.runtimeRepository.admissions.get(pendingAdmission.id)).toMatchObject({
      state: 'logged-to-session',
      dshMessageId: `dsh-message-${pendingAdmission.id}`,
    })

    const claimedContext = await setup()
    await claimedContext.runtime.acceptChannelInbound(
      inbound(claimedContext.connection.id, claimedContext.channel.id, 'claimed'),
    )
    const claimedAdmission = [...claimedContext.runtimeRepository.admissions.values()][0]!
    claimedContext.runtimeRepository.admissions.set(claimedAdmission.id, { ...claimedAdmission, state: 'claimed' })
    await expect(claimedContext.runtime.recover()).resolves.toMatchObject({ recoveredAdmissions: 1 })
    expect(claimedContext.runtimeRepository.admissions.get(claimedAdmission.id)).toMatchObject({
      state: 'logged-to-session',
    })
  })

  it('expires a stalled opening, retries both messages once and retires the late handle', async () => {
    let expire: (() => void) | undefined
    const context = await setup(true, false, undefined, undefined, {
      timers: {
        set(callback, ms) {
          expect(ms).toBe(90_000)
          expire = callback
          return callback
        },
        clear() {
          expire = undefined
        },
      },
    })
    const create = context.sessionDriver.createSession.bind(context.sessionDriver)
    let release!: (id: string) => void
    let signal: AbortSignal | undefined
    const issue = vi.fn()
    context.sessionDriver.recoveryIssue = issue
    context.sessionDriver.createSession = (_input, abort) => {
      signal = abort
      return new Promise((resolve) => {
        release = resolve
      })
    }
    const cancel = vi.spyOn(context.sessionDriver, 'cancelSession')
    const accept = (key: string) =>
      context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, key))
    const first = accept('first')
    await vi.waitFor(() => expect(expire).toBeDefined())
    context.sessionDriver.createSession = create
    const second = accept('second')
    expire!()
    await Promise.all([first, second])
    expect(signal?.aborted).toBe(true)
    expect(expire).toBeUndefined()
    expect([...context.runtimeRepository.episodes.values()].map((e) => e.status)).toEqual(['failed', 'active'])
    expect([...context.runtimeRepository.episodes.values()][0]?.closeReason).toBe('unrecoverable-session')
    expect(issue.mock.calls[0]?.[2]).toContain('超时')
    expect(issue).toHaveBeenLastCalledWith(context.channel.id, context.agent.definition.id)
    expect(context.admissionCalls.map((call) => call.events.map((e) => e.dedupeKey))).toEqual([
      ['event:first', 'event:second'],
    ])
    release('late-fixture')
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith('late-fixture', 'unrecoverable-session'))
    expect(context.admissionCalls).toHaveLength(1)
    await context.runtime.dispose()
  })

  it('isolates a broken claimed admission on startup and retries it before newer input', async () => {
    const c = await setup()
    const admit = c.sessionDriver.admit.bind(c.sessionDriver)
    c.sessionDriver.admit = () => Promise.reject(new Error('crash'))
    await expect(c.runtime.acceptChannelInbound(inbound(c.connection.id, c.channel.id, 'lost'))).rejects.toThrow(
      'crash',
    )
    const claimed = [...c.runtimeRepository.admissions.values()][0]!
    c.runtimeRepository.admissions.set(claimed.id, {
      ...claimed,
      eventIds: [ChannelEventIdSchema.parse('evt_MISSING')],
    })
    await c.runtime.dispose()
    c.sessionDriver.admit = admit
    const issue = vi.fn()
    c.sessionDriver.recoveryIssue = issue
    const runtime = new ChannelRuntime(c.core, c.coreRepository, c.runtimeRepository, c.sessionDriver, {
      deferAdmission: true,
      resolveAdapter: () => c.adapter,
      now: () => 120,
    })
    const other = c.core.createChannel({ connectionId: c.connection.id, platformChannelId: 'healthy', kind: 'group' })
    c.core.createBinding({ channelId: other.id, agentId: c.agent.definition.id, triggerPolicy: 'always' })
    await runtime.acceptChannelInbound(inbound(c.connection.id, other.id, 'healthy'))
    await runtime.openAdmission()
    expect(issue.mock.calls[0]?.[0]).toBe(c.channel.id)
    expect(issue.mock.calls[0]?.[2]).toContain('未能恢复')
    expect(c.admissionCalls.map((a) => a.events[0]?.dedupeKey)).toEqual(['event:healthy'])
    expect(c.runtimeRepository.admissions.get(claimed.id)?.state).toBe('claimed')
    c.runtimeRepository.admissions.set(claimed.id, claimed)
    await runtime.acceptChannelInbound(inbound(c.connection.id, c.channel.id, 'new', 121))
    expect(c.admissionCalls.map((a) => a.events[0]?.dedupeKey)).toEqual(['event:healthy', 'event:lost', 'event:new'])
    expect(issue).toHaveBeenLastCalledWith(c.channel.id, c.agent.definition.id)
    await runtime.dispose()
  })

  it('isolates a backlog driver error but preserves storage errors as startup failures', async () => {
    const c = await setup(true, false, undefined, undefined, { deferAdmission: true })
    const create = c.sessionDriver.createSession.bind(c.sessionDriver)
    const issue = vi.fn()
    c.sessionDriver.recoveryIssue = issue
    c.sessionDriver.createSession = () => Promise.reject(new Error('fixture unavailable'))
    await c.runtime.acceptChannelInbound(inbound(c.connection.id, c.channel.id))
    await c.runtime.openAdmission()
    expect(issue).toHaveBeenCalledOnce()
    c.sessionDriver.createSession = () =>
      Promise.reject(Object.assign(new Error('fixture database'), { code: 'ERR_SQLITE_ERROR' }))
    await expect(c.runtime.openAdmission()).rejects.toThrow('Unable to open Channel admission')
    c.sessionDriver.createSession = create
    await c.runtime.openAdmission()
    expect(c.admissionCalls).toHaveLength(1)
    await c.runtime.dispose()
  })

  it('fails an opening Episode cleanly when Session creation fails, then permits a fresh retry', async () => {
    const context = await setup()
    context.sessionDriver.createSession = () => Promise.reject(new Error('Session unavailable'))

    await expect(
      context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'session-failure')),
    ).rejects.toThrow('Session unavailable')
    const failed = [...context.runtimeRepository.episodes.values()][0]!
    expect(failed).toMatchObject({ status: 'failed' })
    expect(context.runtimeRepository.admissions).toHaveLength(0)

    context.sessionDriver.createSession = ({ episodeId }) => Promise.resolve(`dsh-${episodeId}`)
    await expect(
      context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'session-retry')),
    ).resolves.toMatchObject({
      inserted: true,
    })
    expect([...context.runtimeRepository.episodes.values()].filter(({ status }) => status === 'active')).toHaveLength(1)
  })

  it('leaves a claimed Admission recoverable after admission failure', async () => {
    const context = await setup()
    context.sessionDriver.admit = () => Promise.reject(new Error('DSH admission failed'))

    await expect(
      context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'admit-failure')),
    ).rejects.toThrow('DSH admission failed')
    const admission = [...context.runtimeRepository.admissions.values()][0]!
    expect(admission).toMatchObject({ state: 'claimed' })

    context.sessionDriver.admit = ({ admissionId }) => Promise.resolve({ dshMessageId: `dsh-message-${admissionId}` })
    await expect(context.runtime.recover()).resolves.toMatchObject({ recoveredAdmissions: 1 })
    expect(context.runtimeRepository.admissions.get(admission.id)).toMatchObject({ state: 'logged-to-session' })
  })

  it('closes the old Episode on binding replacement and creates a clean Episode for the new binding', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'before-replace'))
    const oldEpisode = [...context.runtimeRepository.episodes.values()][0]!
    const replacement = context.core.createAgent({
      displayName: '小新',
      persona: '',
      model: { provider: 'deepseek', model: 'v4' },
    })

    await expect(
      context.runtime.replaceBinding({
        channelId: context.channel.id,
        agentId: replacement.definition.id,
        triggerPolicy: 'always',
      }),
    ).resolves.toMatchObject({ agentId: replacement.definition.id })
    expect(context.runtimeRepository.getEpisode(oldEpisode.id)).toMatchObject({
      status: 'closed',
      closeReason: 'binding-replaced',
    })

    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'after-replace'))
    const active = [...context.runtimeRepository.episodes.values()].find(({ status }) => status === 'active')
    expect(active).toMatchObject({ agentId: replacement.definition.id })
    expect(context.runtimeRepository.handoffs).toHaveLength(0)
  })

  it('serializes concurrent Binding replacements by Channel and stops the actual previous owner', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(
      inbound(context.connection.id, context.channel.id, 'before-concurrent-replace'),
    )
    const firstEpisode = [...context.runtimeRepository.episodes.values()][0]!
    const second = context.core.createAgent({
      displayName: '第二个智能体',
      persona: '',
      model: { provider: 'deepseek', model: 'v4' },
    })
    const third = context.core.createAgent({
      displayName: '第三个智能体',
      persona: '',
      model: { provider: 'deepseek', model: 'v4' },
    })
    const secondEpisodeId = EpisodeIdSchema.parse('eps_CONCURRENTSECOND')
    const originalReplace = context.coreRepository.replaceBinding.bind(context.coreRepository)
    context.coreRepository.replaceBinding = (record) => {
      const saved = originalReplace(record)
      if (record.agentId === second.definition.id) {
        context.runtimeRepository.createEpisode({
          id: secondEpisodeId,
          channelId: context.channel.id,
          agentId: second.definition.id,
          agentRevisionId: second.revision.id,
          dshSessionId: `dsh-${secondEpisodeId}`,
          status: 'active',
          openedAtEventId: firstEpisode.openedAtEventId,
          createdAt: 100,
        })
      }
      return saved
    }
    const cancellations: string[] = []
    context.sessionDriver.cancelSession = (sessionId, reason) => {
      cancellations.push(`${sessionId}:${reason}`)
      return Promise.resolve()
    }

    const toSecond = context.runtime.replaceBinding({
      channelId: context.channel.id,
      agentId: second.definition.id,
      triggerPolicy: 'always',
    })
    const toThird = context.runtime.replaceBinding({
      channelId: context.channel.id,
      agentId: third.definition.id,
      triggerPolicy: 'always',
    })

    await expect(Promise.all([toSecond, toThird])).resolves.toHaveLength(2)
    expect(context.coreRepository.getBinding(context.channel.id)).toMatchObject({ agentId: third.definition.id })
    expect(context.runtimeRepository.getEpisode(firstEpisode.id)).toMatchObject({
      status: 'closed',
      closeReason: 'binding-replaced',
    })
    expect(context.runtimeRepository.getEpisode(secondEpisodeId)).toMatchObject({
      status: 'closed',
      closeReason: 'binding-replaced',
    })
    expect(cancellations).toEqual([
      `dsh-${firstEpisode.id}:binding-replaced`,
      `dsh-${secondEpisodeId}:binding-replaced`,
    ])
  })

  it('stops an active Episode before clearing a Binding', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'before-clear'))
    const oldEpisode = [...context.runtimeRepository.episodes.values()][0]!
    await expect(context.runtime.clearBinding(context.channel.id)).resolves.toBeUndefined()
    expect(context.runtimeRepository.getEpisode(oldEpisode.id)).toMatchObject({
      status: 'closed',
      closeReason: 'stopped',
    })
    expect(context.coreRepository.getBinding(context.channel.id)).toBeUndefined()
  })

  it('waits for active Sessions on Adapter Connections to reach an idle checkpoint', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'adapter-safe-wait'))
    let releaseIdle!: () => void
    const idle = new Promise<void>((resolve) => {
      releaseIdle = resolve
    })
    let settled = false
    context.sessionDriver.whenIdle = () => idle

    const waiting = context.runtime.waitUntilConnectionsSafe([context.connection.id]).then(() => {
      settled = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)

    releaseIdle()
    await expect(waiting).resolves.toBeUndefined()
    expect(settled).toBe(true)
  })

  it('cancels without handoff before tombstoning a channel', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(
      inbound(context.connection.id, context.channel.id, 'before-channel-delete'),
    )
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    const event = context.coreRepository.listChannelEvents(context.channel.id, { limit: 1 })[0]!
    const cancellations: string[] = []
    context.sessionDriver.cancelSession = (sessionId, reason) => {
      cancellations.push(`${sessionId}:${reason}`)
      return Promise.resolve()
    }

    await expect(context.runtime.deleteChannel(context.channel.id)).resolves.toBeUndefined()

    expect(cancellations).toEqual([`dsh-${episode.id}:channel-deleted`])
    expect(context.runtimeRepository.getEpisode(episode.id)).toMatchObject({
      status: 'closed',
      closeReason: 'channel-deleted',
    })
    expect(context.coreRepository.getChannel(context.channel.id)).toBeUndefined()
    expect(context.coreRepository.getBinding(context.channel.id)).toBeUndefined()
    expect(context.coreRepository.getChannelEvent(event.id)).toEqual(event)
    expect(context.runtimeRepository.handoffs).toHaveLength(0)
  })

  it('stops the live conversation before clearing history and opens a fresh one on the next message', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'before-purge'))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    const cancellations: string[] = []
    context.sessionDriver.cancelSession = (sessionId, reason) => {
      cancellations.push(`${sessionId}:${reason}`)
      return Promise.resolve()
    }

    await expect(
      context.runtime.purgeChannelHistory(
        context.channel.id,
        () => Promise.resolve('unused'),
        () => {
          throw new Error('refused')
        },
      ),
    ).rejects.toThrow('refused')
    expect(cancellations).toEqual([])
    expect(context.runtimeRepository.getEpisode(episode.id)?.status).toBe('active')

    let statusDuringPurge: string | undefined
    await expect(
      context.runtime.purgeChannelHistory(context.channel.id, () => {
        statusDuringPurge = context.runtimeRepository.getEpisode(episode.id)?.status
        for (const [id, event] of context.coreRepository.events) {
          if (event.channelId === context.channel.id) context.coreRepository.events.delete(id)
        }
        context.runtimeRepository.episodes.clear()
        return Promise.resolve('purged')
      }),
    ).resolves.toBe('purged')
    expect(cancellations).toEqual([`dsh-${episode.id}:context-cleared`])
    expect(statusDuringPurge).toBe('closed')
    expect(context.coreRepository.getBinding(context.channel.id)).toBeDefined()

    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'after-purge'))
    const fresh = [...context.runtimeRepository.episodes.values()]
    expect(fresh).toHaveLength(1)
    expect(fresh[0]).toMatchObject({ status: 'active' })
    expect(context.coreRepository.getChannelEvent(fresh[0]!.openedAtEventId)?.dedupeKey).toBe('event:after-purge')
  })

  it('clears an active context immediately without a handoff and starts clean on the next message', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(
      inbound(context.connection.id, context.channel.id, 'before-context-clear'),
    )
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    const cancellations: string[] = []
    context.sessionDriver.cancelSession = (sessionId, reason) => {
      cancellations.push(`${sessionId}:${reason}`)
      return Promise.resolve()
    }

    await expect(context.runtime.resetEpisode(episode.id, 'clear')).resolves.toMatchObject({ mode: 'clear' })
    expect(cancellations).toEqual([`dsh-${episode.id}:context-cleared`])
    expect(context.runtimeRepository.getEpisode(episode.id)).toMatchObject({
      status: 'closed',
      closeReason: 'context-cleared',
    })
    expect(context.runtimeRepository.handoffs).toHaveLength(0)
    expect([...context.runtimeRepository.episodes.values()]).toHaveLength(1)

    await context.runtime.acceptChannelInbound(
      inbound(context.connection.id, context.channel.id, 'after-context-clear'),
    )
    const active = [...context.runtimeRepository.episodes.values()].find(({ status }) => status === 'active')
    expect(active?.id).not.toBe(episode.id)
    expect(context.runtimeRepository.handoffs).toHaveLength(0)
    if (!active) throw new Error('Expected a post-clear active Episode.')
    await context.runtime.resetEpisode(active.id, 'compact')
    const postClearEvent = [...context.coreRepository.events.values()].find(
      ({ dedupeKey }) => dedupeKey === 'event:after-context-clear',
    )
    expect(context.runtimeRepository.handoffs[0]?.recentEventIds).toEqual([postClearEvent?.id])
  })

  it('compacts an active context after cancellation and falls back deterministically when summary generation fails', async () => {
    const context = await setup(true, undefined, () => Promise.reject(new Error('summary unavailable')))
    await context.runtime.acceptChannelInbound(
      inbound(context.connection.id, context.channel.id, 'before-context-compact'),
    )
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    const cancellations: string[] = []
    context.sessionDriver.cancelSession = (sessionId, reason) => {
      cancellations.push(`${sessionId}:${reason}`)
      return Promise.resolve()
    }

    const result = await context.runtime.resetEpisode(episode.id, 'compact')
    expect(cancellations).toEqual([`dsh-${episode.id}:context-compacted`])
    expect(result).toMatchObject({
      mode: 'compact',
      closedEpisode: { id: episode.id, status: 'closed', closeReason: 'context-compacted' },
      nextEpisode: { status: 'active' },
    })
    expect(context.runtimeRepository.handoffs).toHaveLength(1)
    expect(context.runtimeRepository.handoffs[0]?.summary).toContain('模型压缩摘要不可用')
    expect(context.handoffInputs).toHaveLength(1)
  })

  it('stops only the live turn, keeps the Episode and queued input, and reports idle channels', async () => {
    const context = await setup(true)
    await expect(context.runtime.stopCurrentTurn(context.channel.id)).resolves.toEqual({
      result: 'idle',
      retainedPending: 0,
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'stop-target'))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    const queued = [...context.coreRepository.events.values()].find(
      ({ dedupeKey }) => dedupeKey === 'event:stop-target',
    )!
    context.setPendingAdmissions([
      { admissionId: AdmissionIdSchema.parse('adm_QUEUED'), target: 'next-step', channelEventIds: [queued.id] },
    ])
    expect(context.runtime.listPendingContext(context.channel.id)).toEqual({
      episodeId: episode.id,
      items: [{ admissionId: 'adm_QUEUED', target: 'next-step', events: [queued] }],
    })

    context.setSessionStatus('idle')
    await expect(context.runtime.stopCurrentTurn(context.channel.id)).resolves.toEqual({
      result: 'idle',
      episodeId: episode.id,
      retainedPending: 1,
    })
    expect(context.sessionCalls.filter((call) => call.startsWith('interrupt:'))).toEqual([])

    context.setSessionStatus('running')
    await expect(
      context.runtime.stopCurrentTurn(context.channel.id, EpisodeIdSchema.parse('eps_STALE')),
    ).rejects.toThrow(ChannelStopConflictError)
    await expect(context.runtime.stopCurrentTurn(context.channel.id, episode.id)).resolves.toEqual({
      result: 'stopped',
      episodeId: episode.id,
      retainedPending: 1,
    })
    expect(context.sessionCalls).toContain(`interrupt:dsh-${episode.id}:stopped-by-administrator`)
    expect(context.runtimeRepository.getEpisode(episode.id)).toMatchObject({ status: 'active' })

    context.setPendingAdmissions([])
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'after-stop', 120))
    expect(context.admissionCalls.at(-1)?.events.map(({ dedupeKey }) => dedupeKey)).toEqual(['event:after-stop'])
    expect([...context.runtimeRepository.episodes.values()]).toHaveLength(1)
  })

  it('validates outbound targets and sends every structured part with reply metadata', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(
      inbound(context.connection.id, context.channel.id, 'outbound-validation'),
    )
    const episode = [...context.runtimeRepository.episodes.values()][0]!

    await expect(
      context.runtime.sendMessage({
        episodeId: EpisodeIdSchema.parse('eps_missing'),
        parts: [{ type: 'text', text: 'x' }],
      }),
    ).rejects.toThrow('Unknown or inactive Episode')
    await expect(context.runtime.sendMessage({ episodeId: episode.id, parts: [] })).rejects.toThrow(
      'at least one content part',
    )

    const parts = [
      { type: 'text' as const, text: 'text' },
      { type: 'mention' as const, memberId: ChannelMemberIdSchema.parse('mbr_member') },
      { type: 'image' as const, assetId: AssetIdSchema.parse('ast_image') },
      { type: 'file' as const, assetId: AssetIdSchema.parse('ast_file'), name: 'file.txt' },
      { type: 'audio' as const, assetId: AssetIdSchema.parse('ast_audio') },
      { type: 'quote' as const, messageId: LogicalMessageIdSchema.parse('msg_previous') },
    ]
    const result = await context.runtime.sendMessage({
      episodeId: episode.id,
      parts,
      replyTo: 'platform-parent',
      sourceTurnId: 'turn-1',
    })
    expect(result.status).toBe('sent')
    expect(context.adapter.deliveries.at(-1)).toMatchObject({
      parts,
      replyTo: 'platform-parent',
    })

    const aborted = new AbortController()
    aborted.abort()
    await expect(
      context.runtime.sendMessage({
        episodeId: episode.id,
        parts: [{ type: 'text', text: 'cancelled' }],
        signal: aborted.signal,
      }),
    ).resolves.toMatchObject({ status: 'failed' })
  })

  it('rejects unsupported parts and missing runtime resources before sending', async () => {
    const limited = await setup()
    await limited.runtime.acceptChannelInbound(inbound(limited.connection.id, limited.channel.id, 'unsupported'))
    const episode = [...limited.runtimeRepository.episodes.values()][0]!
    Object.assign(limited.adapter.capabilities.outbound, { images: false })
    await expect(
      limited.runtime.sendMessage({
        episodeId: episode.id,
        parts: [{ type: 'image', assetId: AssetIdSchema.parse('ast_noimage') }],
      }),
    ).rejects.toThrow('这个平台不能发送图片')
    await expect(
      limited.runtime.sendMessage({
        episodeId: episode.id,
        parts: [{ type: 'rich', adapterKey: 'sample', kind: 'card', summary: '卡片摘要' }],
      }),
    ).rejects.toThrow('这个平台不能发送卡片消息')

    const noAdapter = new ChannelRuntime(
      limited.core,
      limited.coreRepository,
      limited.runtimeRepository,
      limited.sessionDriver,
      {
        resolveAdapter: () => undefined,
      },
    )
    await expect(
      noAdapter.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: 'no adapter' }] }),
    ).rejects.toThrow('Connection adapter is not running')

    limited.coreRepository.channels.delete(limited.channel.id)
    await expect(
      limited.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: 'no channel' }] }),
    ).rejects.toThrow('Episode channel no longer exists')
  })

  it('checks planner output, adapter context, and over-limit planner results', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'planner'))
    const episode = [...context.runtimeRepository.episodes.values()][0]!
    const setPlan = (plans: readonly { readonly parts: readonly object[]; readonly adapterContext?: object }[]) => {
      Object.defineProperty(context.adapter, 'planOutbound', {
        configurable: true,
        writable: true,
        value: () => Promise.resolve(plans),
      })
    }

    setPlan([])
    await expect(
      context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: 'empty plans' }] }),
    ).rejects.toThrow('empty PhysicalDelivery')

    setPlan([{ parts: [] }])
    await expect(
      context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: 'empty delivery' }] }),
    ).rejects.toThrow('empty PhysicalDelivery')

    setPlan([{ parts: [{ type: 'text', text: 'planned' }], adapterContext: { route: 'special' } }])
    const planned = await context.runtime.sendMessage({
      episodeId: episode.id,
      parts: [{ type: 'text', text: 'original' }],
      replyTo: 'parent',
    })
    expect(planned.status).toBe('sent')
    expect(context.adapter.deliveries.at(-1)).toMatchObject({ adapterContext: { route: 'special' }, replyTo: 'parent' })

    Object.assign(context.adapter.capabilities.outbound, { images: false })
    setPlan([{ parts: [{ type: 'image', assetId: AssetIdSchema.parse('ast_planned') }] }])
    await expect(
      context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: 'unsupported plan' }] }),
    ).rejects.toThrow('planner produced an unsupported part')

    Object.assign(context.adapter.capabilities.outbound, { images: true, maxTextLength: 2 })
    setPlan([{ parts: [{ type: 'text', text: 'too long' }] }])
    await expect(
      context.runtime.sendMessage({ episodeId: episode.id, parts: [{ type: 'text', text: 'short' }] }),
    ).rejects.toThrow('over-limit text')
  })

  it('records a failed delivery and turns a thrown adapter error into unknown', async () => {
    const failedContext = await setup()
    await failedContext.runtime.acceptChannelInbound(
      inbound(failedContext.connection.id, failedContext.channel.id, 'failed-delivery'),
    )
    const failedEpisode = [...failedContext.runtimeRepository.episodes.values()][0]!
    failedContext.adapter.queueReceipt({ status: 'failed', failure: { kind: 'permanent', message: 'rejected' } })
    await expect(
      failedContext.runtime.sendMessage({ episodeId: failedEpisode.id, parts: [{ type: 'text', text: 'failed' }] }),
    ).resolves.toMatchObject({ status: 'failed' })

    const thrownContext = await setup()
    await thrownContext.runtime.acceptChannelInbound(
      inbound(thrownContext.connection.id, thrownContext.channel.id, 'thrown-delivery'),
    )
    const thrownEpisode = [...thrownContext.runtimeRepository.episodes.values()][0]!
    thrownContext.adapter.deliver = () => Promise.reject(new Error('transport broke'))
    await expect(
      thrownContext.runtime.sendMessage({ episodeId: thrownEpisode.id, parts: [{ type: 'text', text: 'unknown' }] }),
    ).resolves.toMatchObject({ status: 'unknown' })
    const outbound = [...thrownContext.runtimeRepository.outbounds.values()][0]!
    const receipt = outbound.receipts[0]?.receipt
    expect(receipt?.status).toBe('unknown')
    if (receipt?.status === 'unknown') expect(receipt.message).toContain('transport broke')
  })

  it('recovers an Episode left opening when rollover Session creation crashes after commit', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(
      inbound(context.connection.id, context.channel.id, 'rollover-before-crash'),
    )
    const first = [...context.runtimeRepository.episodes.values()][0]!
    let failHandoffCreation = true
    context.sessionDriver.createSession = (input) => {
      if (input.handoff !== undefined && failHandoffCreation) {
        failHandoffCreation = false
        return Promise.reject(new Error('new Session crashed'))
      }
      return Promise.resolve(`dsh-${input.episodeId}`)
    }
    context.core.reviseAgent(context.agent.definition.id, context.agent.revision.id, {
      displayName: '小奈',
      persona: '需要新 Session。',
      model: { provider: 'deepseek', model: 'v4' },
    })

    await expect(
      context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'rollover-crash', 103)),
    ).rejects.toThrow('new Session crashed')
    const opening = [...context.runtimeRepository.episodes.values()].find(({ status }) => status === 'opening')
    expect(context.runtimeRepository.getEpisode(first.id)).toMatchObject({
      status: 'closed',
      closeReason: 'incompatible-revision',
    })
    expect(opening).toBeDefined()
    expect(context.runtimeRepository.handoffs).toHaveLength(1)

    await expect(context.runtime.recover()).resolves.toMatchObject({ resumedEpisodes: 1 })
    expect(context.runtimeRepository.getEpisode(opening!.id)).toMatchObject({ status: 'active' })
    expect([...context.runtimeRepository.admissions.values()]).toHaveLength(2)
  })

  it('retries a deferred handoff on the next wake without reconnecting the adapter or replaying prior messages', async () => {
    const context = await setup()
    const accept = (key: string, at: number) =>
      context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, key, at))
    await accept('before', 101)
    context.core.reviseAgent(context.agent.definition.id, context.agent.revision.id, {
      displayName: '星图',
      persona: '切换配置',
      model: { provider: 'fixture', model: 'night' },
    })
    let offline = true
    const create = context.sessionDriver.createSession.bind(context.sessionDriver)
    const opens: string[] = []
    context.sessionDriver.createSession = (input) => {
      opens.push(input.episodeId)
      expect(input.handoff?.summary).toBe('既有对话压缩摘要')
      if (offline) return Promise.reject(new SessionModelUnavailableError('无法加载扩展。'))
      return create(input)
    }
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const one = await accept('first', 103)
      const opening = context.runtimeRepository.getActiveEpisode(context.channel.id, context.agent.definition.id)!
      expect(opening.status).toBe('opening')
      expect((await context.runtime.recover()).resumedEpisodes).toBe(0)
      const two = await accept('second', 104)
      expect(context.admissionCalls.length).toBe(1)
      offline = false
      const three = await accept('third', 105)
      expect(opens).toEqual(Array(4).fill(opening.id))
      expect(context.runtimeRepository.handoffs).toHaveLength(1)
      expect(context.runtimeRepository.getEpisode(opening.id)?.status).toBe('active')
      expect(context.admissionCalls).toHaveLength(2)
      expect(context.admissionCalls[1]!.events.map((e) => e.id)).toEqual([
        one.channelEventId,
        two.channelEventId,
        three.channelEventId,
      ])
      await context.runtime.openAdmission()
      expect(context.admissionCalls).toHaveLength(2)
    } finally {
      warnings.mockRestore()
    }
  })

  it('reports missing rollover anchors instead of fabricating a new Episode', async () => {
    const missingAgent = await setup()
    await missingAgent.runtime.acceptChannelInbound(
      inbound(missingAgent.connection.id, missingAgent.channel.id, 'missing-agent'),
    )
    const missingAgentEpisode = [...missingAgent.runtimeRepository.episodes.values()][0]!
    missingAgent.coreRepository.agents.delete(missingAgent.agent.definition.id)
    await expect(missingAgent.runtime.rolloverEpisode(missingAgentEpisode.id)).rejects.toThrow('agent no longer exists')

    const missingRevision = await setup()
    await missingRevision.runtime.acceptChannelInbound(
      inbound(missingRevision.connection.id, missingRevision.channel.id, 'missing-revision'),
    )
    const missingRevisionEpisode = [...missingRevision.runtimeRepository.episodes.values()][0]!
    missingRevision.coreRepository.revisions.delete(missingRevisionEpisode.agentRevisionId)
    await expect(missingRevision.runtime.rolloverEpisode(missingRevisionEpisode.id)).rejects.toThrow(
      'Revision no longer exists',
    )

    const missingBinding = await setup()
    await missingBinding.runtime.acceptChannelInbound(
      inbound(missingBinding.connection.id, missingBinding.channel.id, 'missing-binding'),
    )
    const missingBindingEpisode = [...missingBinding.runtimeRepository.episodes.values()][0]!
    missingBinding.coreRepository.bindings.splice(0, 1)
    await expect(missingBinding.runtime.rolloverEpisode(missingBindingEpisode.id)).rejects.toThrow(
      'Binding no longer exists',
    )
  })

  it('replays a triggered Channel Event that was persisted before recovery scanning', async () => {
    const context = await setup()
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'backlog-first'))
    context.core.appendInbound(inbound(context.connection.id, context.channel.id, 'backlog-persisted'))
    expect(context.runtimeRepository.admissions).toHaveLength(1)

    await expect(context.runtime.recover()).resolves.toMatchObject({ resumedEpisodes: 1 })
    expect(context.runtimeRepository.admissions).toHaveLength(2)
    expect([...context.runtimeRepository.admissions.values()][1]).toMatchObject({ state: 'logged-to-session' })
  })

  it('invokes platform actions and respects rate limits', async () => {
    let actionCalls = 0
    const context = await setup(true, undefined, undefined, {
      invokePlatformAction: () => {
        actionCalls += 1
        return Promise.resolve({ status: 'succeeded' })
      },
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'platform-action'))
    const episode = context.runtimeRepository.getActiveEpisode(context.channel.id, context.agent.definition.id)!

    // Test successful platform action invocation
    const result = await context.runtime.invokeChannelPlatformAction({
      episodeId: episode.id,
      action: 'test_action',
      args: { param: 'value' },
      clientRequestId: 'action-1',
    })
    expect(result).toMatchObject({ status: 'succeeded', message: '平台动作已完成。' })
    expect(actionCalls).toBe(1)

    // Test concurrent requests with different clientRequestIds (should both succeed)
    const results = await Promise.all([
      context.runtime.invokeChannelPlatformAction({
        episodeId: episode.id,
        action: 'test_action',
        args: { param: 'value' },
        clientRequestId: 'action-2',
      }),
      context.runtime.invokeChannelPlatformAction({
        episodeId: episode.id,
        action: 'test_action',
        args: { param: 'value' },
        clientRequestId: 'action-3',
      }),
    ])
    expect(results[0]).toMatchObject({ status: 'succeeded' })
    expect(results[1]).toMatchObject({ status: 'succeeded' })
    expect(actionCalls).toBe(3)

    // Test invalid episode
    await expect(
      context.runtime.invokeChannelPlatformAction({
        episodeId: EpisodeIdSchema.parse('eps_MISSING'),
        action: 'test_action',
        args: {},
        clientRequestId: 'invalid-episode',
      }),
    ).rejects.toThrow('活动频道会话')
  })

  it('refuses a platform action aimed at the account placeholder instead of reaching the Adapter', async () => {
    let actionCalls = 0
    const context = await setup(true, undefined, undefined, {
      invokePlatformAction: () => {
        actionCalls += 1
        return Promise.resolve({ status: 'succeeded' })
      },
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'self-action'))
    const episode = context.runtimeRepository.getActiveEpisode(context.channel.id, context.agent.definition.id)!
    const self = context.core.ensureSelfChannelMember(context.channel.id)
    await expect(
      context.runtime.invokeChannelPlatformAction({
        episodeId: episode.id,
        action: 'set_member_card',
        args: { memberId: self.id, card: '值班中' },
        clientRequestId: 'self-card',
      }),
    ).rejects.toThrow('无法确定机器人账号的平台身份')
    expect(actionCalls).toBe(0)
  })

  it('reports failed, uncertain and valued platform actions and replays a repeated request', async () => {
    type PlatformOutcome = ReturnType<NonNullable<AdapterConnectionInteractions['invokePlatformAction']>>
    const outcomes: (() => PlatformOutcome)[] = [
      () => Promise.resolve({ status: 'succeeded', result: { liked: 1 } }),
      () => Promise.resolve({ status: 'failed', message: '对方已不在群里' }),
      () => Promise.resolve({ status: 'unknown', message: '平台没有回应' }),
      () => Promise.reject(new Error('连接已断开')),
    ]
    let calls = 0
    const context = await setup(true, undefined, undefined, {
      invokePlatformAction: () => outcomes[calls++]!(),
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'platform-outcomes'))
    const episode = context.runtimeRepository.getActiveEpisode(context.channel.id, context.agent.definition.id)!
    const invoke = (clientRequestId: string) =>
      context.runtime.invokeChannelPlatformAction({
        episodeId: episode.id,
        action: 'like_member',
        args: {},
        clientRequestId,
      })

    expect(await invoke('valued')).toMatchObject({ status: 'succeeded', value: { liked: 1 } })
    expect(await invoke('failed')).toMatchObject({ status: 'failed', message: '对方已不在群里' })
    expect(await invoke('unknown')).toMatchObject({ status: 'unknown', message: '平台没有回应' })
    expect(await invoke('thrown')).toMatchObject({ status: 'failed', message: '连接已断开' })
    // The same client request returns the recorded outcome instead of acting twice.
    expect(await invoke('valued')).toMatchObject({ status: 'succeeded' })
    expect(calls).toBe(4)

    for (let index = 0; index < 6; index += 1) outcomes.push(() => Promise.resolve({ status: 'succeeded' }))
    for (let index = 0; index < 6; index += 1) await invoke(`burst-${index}`)
    await expect(invoke('over-limit')).rejects.toThrow('每分钟最多 10 次')
  })

  it('passes raw API calls through, replays repeats and limits bursts', async () => {
    let calls = 0
    const context = await setup(true, undefined, undefined, {
      invokeRawApi: () => {
        calls += 1
        return Promise.resolve({ status: 'succeeded', result: { ok: true } })
      },
    })
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'raw-api-ok'))
    const episode = context.runtimeRepository.getActiveEpisode(context.channel.id, context.agent.definition.id)!
    const invoke = (clientRequestId: string) =>
      context.runtime.invokeChannelRawApi({ episodeId: episode.id, api: 'get_info', params: {}, clientRequestId })
    expect(await invoke('first')).toMatchObject({ status: 'succeeded', value: { ok: true } })
    expect(await invoke('first')).toMatchObject({ status: 'succeeded' })
    expect(calls).toBe(1)
    for (let index = 0; index < 19; index += 1) await invoke(`burst-${index}`)
    await expect(invoke('over-limit')).rejects.toThrow('每分钟最多 20 次')
  })

  it('invokes raw API with unsupported adapter', async () => {
    const context = await setup(true)
    await context.runtime.acceptChannelInbound(inbound(context.connection.id, context.channel.id, 'raw-api'))
    const episode = context.runtimeRepository.getActiveEpisode(context.channel.id, context.agent.definition.id)!

    // Test unsupported raw API (default adapter doesn't have invokeRawApi)
    await expect(
      context.runtime.invokeChannelRawApi({
        episodeId: episode.id,
        api: 'test_api',
        params: {},
        clientRequestId: 'unsupported-api',
      }),
    ).rejects.toThrow('不支持')

    // Test invalid episode
    await expect(
      context.runtime.invokeChannelRawApi({
        episodeId: EpisodeIdSchema.parse('eps_MISSING'),
        api: 'test_api',
        params: {},
        clientRequestId: 'missing-episode',
      }),
    ).rejects.toThrow('活动频道会话')
  })
})

describe('ChannelRuntime extension inbound hooks and scheduled jobs', () => {
  const hookGate = (decide: (text: string) => InboundHookDecision) => {
    const stored = new Map<string, InboundHookDecision>()
    const calls: string[] = []
    const gate: InboundHookGate = {
      covers: () => true,
      decide: ({ event, binding, defaultTriggered }) => {
        calls.push(`${event.id}:${String(defaultTriggered)}`)
        const part = event.parts[0]
        const decision = decide(part?.type === 'text' ? part.text : '')
        stored.set(`${event.id}:${binding.agentId}`, decision)
        return Promise.resolve(decision)
      },
      stored: (eventId, agentId) => stored.get(`${eventId}:${agentId}`),
    }
    return { gate, calls }
  }
  const text = (event: AdapterChannelInboundEvent, value: string): AdapterChannelInboundEvent => ({
    ...event,
    parts: [{ type: 'text', text: value }],
  })

  it('keeps hidden messages as facts, out of the agent view, and lets them ride along later Admissions', async () => {
    const { gate, calls } = hookGate((value) =>
      value.startsWith('广告') ? { trigger: 'default', hidden: true } : { trigger: 'default', hidden: false },
    )
    const harness = await setup(true, undefined, undefined, undefined, { inboundHooks: gate })
    const hidden = await harness.runtime.acceptChannelInbound(
      text(inbound(harness.connection.id, harness.channel.id, 'ad', 102), '广告：示例'),
    )
    expect(harness.admissionCalls).toHaveLength(0)
    expect(harness.coreRepository.getChannelEvent(hidden.channelEventId)).toBeDefined()
    await harness.runtime.acceptChannelInbound(
      text(inbound(harness.connection.id, harness.channel.id, 'hello', 103), '你好'),
    )
    expect(harness.admissionCalls).toHaveLength(1)
    expect(harness.admissionCalls[0]?.events.map(({ id }) => id)).not.toContain(hidden.channelEventId)
    expect(calls).toEqual([`${hidden.channelEventId}:true`, expect.stringMatching(/:true$/u)])
  })

  it('forces a reply to a message the binding would ignore, except on observe-only bindings', async () => {
    const { gate } = hookGate((value) => ({ trigger: value === '叫醒' ? 'force' : 'default', hidden: false }))
    const harness = await setup(true, undefined, undefined, undefined, { inboundHooks: gate })
    harness.core.clearBinding(harness.channel.id)
    harness.core.createBinding({
      channelId: harness.channel.id,
      agentId: harness.agent.definition.id,
      triggerPolicy: 'mentioned-or-replied',
    })
    await harness.runtime.acceptChannelInbound(
      text(inbound(harness.connection.id, harness.channel.id, 'plain', 102), '普通消息'),
    )
    expect(harness.admissionCalls).toHaveLength(0)
    await harness.runtime.acceptChannelInbound(
      text(inbound(harness.connection.id, harness.channel.id, 'wake', 103), '叫醒'),
    )
    expect(harness.admissionCalls).toHaveLength(1)
    expect(harness.admissionCalls[0]?.replyRequired).toBe(true)

    harness.core.clearBinding(harness.channel.id)
    harness.core.createBinding({
      channelId: harness.channel.id,
      agentId: harness.agent.definition.id,
      triggerPolicy: 'observe-only',
    })
    await harness.runtime.acceptChannelInbound(
      text(inbound(harness.connection.id, harness.channel.id, 'observe', 104), '叫醒'),
    )
    expect(harness.admissionCalls).toHaveLength(1)
  })

  it('suppresses triggers and carries annotations to the agent', async () => {
    const { gate } = hookGate((value) =>
      value === '安静'
        ? { trigger: 'suppress', hidden: false }
        : {
            trigger: 'default',
            hidden: false,
            annotation: '情绪：积极',
            hostAnnotations: [{ label: '语音转写', text: '示例转写' }],
          },
    )
    const harness = await setup(true, undefined, undefined, undefined, { inboundHooks: gate })
    await harness.runtime.acceptChannelInbound(
      text(inbound(harness.connection.id, harness.channel.id, 'quiet', 102), '安静'),
    )
    expect(harness.admissionCalls).toHaveLength(0)
    const loud = await harness.runtime.acceptChannelInbound(
      text(inbound(harness.connection.id, harness.channel.id, 'loud', 103), '太好了'),
    )
    const call = harness.admissionCalls[0]
    expect(call?.replyRequired).toBe(true)
    // NekroNXT's own notes come first, each under its own label; extensions' under 扩展标注.
    expect(call?.annotations?.get(loud.channelEventId)).toEqual([
      { label: '语音转写', text: '示例转写' },
      { label: '扩展标注', text: '情绪：积极' },
    ])
  })

  it('wakes the agent for a due job without a reply obligation and fires each occurrence once', async () => {
    const harness = await setup()
    const job = {
      channelId: harness.channel.id,
      agentId: harness.agent.definition.id,
      jobId: 'job_FIXTURE',
      label: '每日示例提醒',
      extensionName: '示例扩展',
      payload: { topic: '示例' },
      scheduledAt: 1_000,
      firedAt: 61_000,
    }
    const first = await harness.runtime.fireExtensionJob(job)
    expect(first?.inserted).toBe(true)
    expect(harness.admissionCalls).toHaveLength(1)
    expect(harness.admissionCalls[0]?.replyRequired).toBe(false)
    const fact = harness.coreRepository.getChannelEvent(first!.channelEventId)
    expect(fact?.kind).toBe('control')
    expect(fact?.facts?.['extensionJob']).toMatchObject({ jobId: 'job_FIXTURE', delayMinutes: 1 })
    expect(await harness.runtime.fireExtensionJob({ ...job, firedAt: 62_000 })).toMatchObject({ inserted: false })
    expect(harness.admissionCalls).toHaveLength(1)
    expect(
      await harness.runtime.fireExtensionJob({ ...job, agentId: AgentIdSchema.parse('agt_OTHER') }),
    ).toBeUndefined()
  })

  it('writes what each kind of due job carries for the agent to read', async () => {
    const harness = await setup()
    const fire = async (input: { payload: JsonValue; extensionName?: string; note?: string }, scheduledAt: number) => {
      const committed = await harness.runtime.fireExtensionJob({
        channelId: harness.channel.id,
        agentId: harness.agent.definition.id,
        jobId: 'job_FIXTURE',
        label: '示例任务',
        scheduledAt,
        firedAt: scheduledAt,
        ...input,
      })
      const event = harness.coreRepository.getChannelEvent(committed!.channelEventId)!
      const part = event.parts[0]
      return { text: part?.type === 'text' ? part.text : '', facts: event.facts?.['extensionJob'] }
    }
    // A chat-created task: its note is shown as a supplement and kept as a fact.
    expect(await fire({ payload: { note: '由示例成员发起' } }, 1_000)).toMatchObject({
      text: '示例任务\n补充：由示例成员发起',
      facts: { note: '由示例成员发起' },
    })
    // An extension job: the handler's note first, then its payload for the agent.
    expect(
      await fire({ payload: { feed: 'a' }, extensionName: '示例扩展', note: '新内容：2 篇' }, 2_000),
    ).toMatchObject({
      text: '示例任务\n新内容：2 篇\n{"feed":"a"}',
      facts: { note: '新内容：2 篇', extensionName: '示例扩展' },
    })
    // An extension payload that only looks like a chat note stays JSON.
    expect((await fire({ payload: { note: 'x' }, extensionName: '示例扩展' }, 3_000)).text).toBe(
      '示例任务\n{"note":"x"}',
    )
    expect((await fire({ payload: null, extensionName: '示例扩展' }, 4_000)).text).toBe('示例任务')
    expect((await fire({ payload: {} }, 5_000)).text).toBe('示例任务')
    expect((await fire({ payload: ['a'] }, 6_000)).text).toBe('示例任务\n["a"]')
  })
})

describe('ChannelRuntime response timing (Decision 2026-10-31)', () => {
  /** Timers the test advances by hand, sharing the runtime clock. */
  const manualTimers = (start: number, setNow: (value: number) => void) => {
    let now = start
    let sequence = 0
    const tasks = new Map<number, { readonly at: number; readonly callback: () => void }>()
    return {
      port: {
        set: (callback: () => void, ms: number) => {
          sequence += 1
          tasks.set(sequence, { at: now + ms, callback })
          return sequence
        },
        clear: (handle: unknown) => {
          if (typeof handle === 'number') tasks.delete(handle)
        },
      },
      /** Moves the clock, running due timers in order, then lets their lane work settle. */
      advance: async (ms: number) => {
        const target = now + ms
        for (;;) {
          const due = [...tasks.entries()].filter(([, task]) => task.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
          if (due === undefined) break
          tasks.delete(due[0])
          now = due[1].at
          setNow(now)
          due[1].callback()
          for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve))
        }
        now = target
        setNow(now)
        for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve))
      },
      pending: () => tasks.size,
    }
  }

  const harness = async (
    triggerPolicy: 'always' | 'mentioned-or-replied' | 'smart',
    responseTiming: Record<string, number | boolean> = {},
    feedback?: AdapterConnectionInteractions,
  ) => {
    let setNow: (value: number) => void = () => undefined
    const timers = manualTimers(1_000, (value) => setNow(value))
    const context = await setup(true, false, undefined, feedback, { timers: timers.port })
    setNow = context.setNow
    context.setNow(1_000)
    context.core.reportConnectionAccount({ connectionId: context.connection.id, platformUserId: 'bot', observedAt: 1 })
    const observe = (platformUserId: string) =>
      context.core.observeChannelMember({
        connectionId: context.connection.id,
        channelId: context.channel.id,
        platformUserId,
        displayName: platformUserId === 'alice' ? '阿离' : platformUserId,
        observedAt: 1,
      }).member
    const alice = observe('alice')
    const bob = observe('bob')
    await context.runtime.replaceBinding({
      channelId: context.channel.id,
      agentId: context.agent.definition.id,
      triggerPolicy,
      responseTiming,
    })
    let sequence = 0
    const say = async (
      sender: typeof alice,
      text: string,
      options: { readonly mention?: boolean } = {},
    ): Promise<void> => {
      sequence += 1
      await context.runtime.acceptChannelInbound({
        ...inbound(context.connection.id, context.channel.id, `timing-${sequence}`, 1_000 + sequence),
        platformMessageId: `timing-message-${sequence}`,
        parts: [{ type: 'text', text }],
        senderMemberId: alice.id === sender.id ? alice.id : bob.id,
        ...(options.mention === true ? { facts: { mentionedBot: true } } : {}),
      })
    }
    const episodeId = () => [...context.runtimeRepository.episodes.values()][0]!.id
    const texts = (call: Parameters<AgentSessionDriver['admit']>[0]) =>
      call.events.map((event) => event.parts.map((part) => (part.type === 'text' ? part.text : '')).join(''))
    return { ...context, timers, alice, bob, say, episodeId, texts }
  }

  it('waits for the latest speaker to go quiet, collects what they add, then obliges a reply', async () => {
    const h = await harness('mentioned-or-replied')
    await h.say(h.alice, '荧，我想问一下', { mention: true })
    expect(h.admissionCalls).toHaveLength(1)
    expect(h.runtime.requestWaitForMore({ episodeId: h.episodeId(), seconds: 15 })).toMatchObject({
      accepted: true,
      memberId: h.alice.id,
      displayName: '阿离',
      seconds: 15,
    })
    await h.timers.advance(5_000)
    await h.say(h.alice, '就是那个配置')
    await h.timers.advance(10_000)
    await h.say(h.alice, '怎么改端口')
    // Someone else talking does not end the wait, and the awaited speaker's messages open no turn.
    await h.say(h.bob, '路过')
    await h.timers.advance(14_000)
    expect(h.admissionCalls).toHaveLength(1)
    await h.timers.advance(1_000)
    expect(h.admissionCalls).toHaveLength(2)
    const fired = h.admissionCalls[1]!
    expect(fired.replyRequired).toBe(true)
    expect(h.texts(fired)).toEqual(['就是那个配置', '怎么改端口', '路过', '阿离 已经 15 秒没再说话'])
    expect(fired.events.at(-1)?.facts).toMatchObject({ responseWait: { cause: 'quiet', memberId: h.alice.id } })
    // The turn a finished wait opened may not wait again.
    expect(h.runtime.requestWaitForMore({ episodeId: h.episodeId(), seconds: 15 })).toMatchObject({ accepted: false })
    await h.say(h.alice, '@荧 在吗', { mention: true })
    expect(h.runtime.requestWaitForMore({ episodeId: h.episodeId(), seconds: 15 })).toMatchObject({ accepted: true })
  })

  it('puts the processing reaction for a finished wait on what the awaited speaker said last', async () => {
    const calls: string[] = []
    const h = await harness(
      'mentioned-or-replied',
      {},
      {
        startProcessingFeedback: ({ platformMessageId }) => {
          calls.push(`start:${platformMessageId}`)
          return Promise.resolve({ status: 'succeeded' })
        },
        finishProcessingFeedback: ({ platformMessageId }) => {
          calls.push(`finish:${platformMessageId}`)
          return Promise.resolve({ status: 'succeeded' })
        },
      },
    )
    await h.say(h.alice, '荧，我想问一下', { mention: true })
    h.runtime.requestWaitForMore({ episodeId: h.episodeId(), seconds: 15 })
    await h.timers.advance(5_000)
    await h.say(h.alice, '就是那个配置')
    await h.timers.advance(15_000)
    expect(h.admissionCalls).toHaveLength(2)
    expect(calls).toEqual([
      'start:timing-message-1',
      'finish:timing-message-1',
      'start:timing-message-2',
      'finish:timing-message-2',
    ])
  })

  it('waits for whoever woke the agent, not for a remark that joined the running turn', async () => {
    const h = await harness('mentioned-or-replied')
    await h.say(h.alice, '@荧 帮我看个东西', { mention: true })
    h.setSessionStatus('running')
    await h.say(h.bob, '我也想看')
    expect(h.admissionCalls.map((call) => call.mode)).toEqual(['followup', 'inject'])
    h.setSessionStatus('idle')
    expect(h.runtime.requestWaitForMore({ episodeId: h.episodeId(), seconds: 10 })).toMatchObject({
      memberId: h.alice.id,
    })
  })

  it('stops waiting at the total limit and clamps the quiet period to the channel bounds', async () => {
    const h = await harness('mentioned-or-replied', { waitMaxQuietSeconds: 20, waitMaxTotalSeconds: 30 })
    await h.say(h.alice, '等下', { mention: true })
    expect(h.runtime.requestWaitForMore({ episodeId: h.episodeId(), seconds: 90 })).toMatchObject({ seconds: 20 })
    for (let index = 0; index < 3; index += 1) {
      await h.timers.advance(10_000)
      if (h.admissionCalls.length === 1) await h.say(h.alice, `第 ${index + 1} 句`)
    }
    expect(h.admissionCalls).toHaveLength(2)
    expect(h.admissionCalls[1]!.events.at(-1)?.facts).toMatchObject({
      responseWait: { cause: 'limit', waitedSeconds: 30 },
    })
    expect(h.runtime.requestWaitForMore({ episodeId: h.episodeId(), seconds: 1 })).toMatchObject({ accepted: false })
  })

  it('lets another signal end the wait, and refuses when the channel turned waiting off', async () => {
    const h = await harness('mentioned-or-replied')
    await h.say(h.alice, '荧', { mention: true })
    h.runtime.requestWaitForMore({ episodeId: h.episodeId(), seconds: 10 })
    await h.say(h.bob, '@荧 帮我看看', { mention: true })
    expect(h.admissionCalls).toHaveLength(2)
    // The wait is gone: the awaited speaker's plain message is context again, and no timer is left.
    await h.say(h.alice, '算了')
    await h.timers.advance(60_000)
    expect(h.admissionCalls).toHaveLength(2)

    const off = await harness('mentioned-or-replied', { waitEnabled: false })
    await off.say(off.alice, '荧', { mention: true })
    expect(off.runtime.requestWaitForMore({ episodeId: off.episodeId(), seconds: 10 })).toMatchObject({
      accepted: false,
    })
    expect(off.runtime.waitForMoreAvailable(off.channel.id)).toBe(false)
    expect(h.runtime.waitForMoreAvailable(h.channel.id)).toBe(true)
  })

  it("merges the awaited speaker's messages in an always channel instead of opening a turn for each", async () => {
    const h = await harness('always')
    await h.say(h.alice, '我说')
    h.runtime.requestWaitForMore({ episodeId: h.episodeId(), seconds: 10 })
    await h.say(h.alice, '一件事')
    await h.say(h.alice, '很长的事')
    expect(h.admissionCalls).toHaveLength(1)
    await h.timers.advance(10_000)
    expect(h.texts(h.admissionCalls[1]!)).toEqual(['一件事', '很长的事', '阿离 已经 10 秒没再说话'])
  })

  it('wakes a smart agent by name or alias without obliging a reply, within the rate limit', async () => {
    const h = await harness('smart', { debounceSeconds: 0, midWakesPerMinute: 2 })
    h.core.reviseAgent(h.agent.definition.id, h.agent.revision.id, {
      displayName: '小奈',
      persona: '',
      model: { provider: 'deepseek', model: 'v4' },
      aliases: ['奈奈子'],
    })
    await h.say(h.bob, '今天吃什么')
    expect(h.admissionCalls).toHaveLength(0)
    await h.say(h.bob, '小奈觉得呢')
    expect(h.admissionCalls).toHaveLength(1)
    expect(h.admissionCalls[0]).toMatchObject({ replyRequired: false })
    expect(h.admissionCalls[0]!.wakeNote).toContain('小奈')
    expect(h.texts(h.admissionCalls[0]!)).toEqual(['今天吃什么', '小奈觉得呢'])
    await h.say(h.bob, '问问奈奈子')
    expect(h.admissionCalls).toHaveLength(2)
    await h.say(h.bob, '小奈？')
    expect(h.admissionCalls).toHaveLength(2)
    // A strong signal is never limited.
    await h.say(h.bob, '@小奈', { mention: true })
    expect(h.admissionCalls).toHaveLength(3)
    expect(h.admissionCalls[2]).toMatchObject({ replyRequired: true })
  })

  it('keeps listening to whoever just talked with a smart agent, for the attention window only', async () => {
    const h = await harness('smart', { debounceSeconds: 0, nameWake: false, attentionSeconds: 60 })
    await h.say(h.alice, '@荧 早', { mention: true })
    expect(h.admissionCalls).toHaveLength(1)
    await h.timers.advance(30_000)
    await h.say(h.bob, '早啊')
    expect(h.admissionCalls).toHaveLength(1)
    await h.say(h.alice, '今天好冷')
    expect(h.admissionCalls).toHaveLength(2)
    expect(h.admissionCalls[1]).toMatchObject({ replyRequired: false })
    expect(h.admissionCalls[1]!.wakeNote).toContain('接着说')
    await h.timers.advance(61_000)
    await h.say(h.alice, '我去忙了')
    expect(h.admissionCalls).toHaveLength(2)
  })

  it('debounces a smart burst into one turn, flushing at the message cap', async () => {
    const h = await harness('smart', { debounceSeconds: 3, debounceMaxMessages: 3 })
    await h.say(h.alice, '@荧', { mention: true })
    await h.timers.advance(2_000)
    await h.say(h.alice, '问个事')
    // The plain follow-up restarted the quiet period.
    await h.timers.advance(2_000)
    expect(h.admissionCalls).toHaveLength(0)
    await h.timers.advance(1_000)
    expect(h.admissionCalls).toHaveLength(1)
    expect(h.texts(h.admissionCalls[0]!)).toEqual(['@荧', '问个事'])
    expect(h.admissionCalls[0]).toMatchObject({ replyRequired: true })

    await h.say(h.bob, '@荧 一', { mention: true })
    await h.say(h.bob, '二')
    expect(h.admissionCalls).toHaveLength(1)
    // A plain message can fill the burst too; it still opens the turn the first @ asked for.
    await h.say(h.bob, '三')
    await h.timers.advance(0)
    expect(h.admissionCalls).toHaveLength(2)
    expect(h.texts(h.admissionCalls[1]!)).toEqual(['@荧 一', '二', '三'])
    expect(h.admissionCalls[1]).toMatchObject({ replyRequired: true })
  })
})

describe('ChannelRuntime startup backlog sweep (R-348)', () => {
  type Harness = Awaited<ReturnType<typeof setup>>
  /** A host restart over the same stores, counting how often the sweep looks at each message. */
  const restart = (context: Harness, options: Partial<ChannelRuntimeOptions> = {}) => {
    const looked = new Map<ChannelEventId, number>()
    const commands: CommandGate = {
      commitInbound: (event) => context.core.appendInbound(event),
      excludes: (event) => {
        looked.set(event.id, (looked.get(event.id) ?? 0) + 1)
        return false
      },
      project: (event) => event,
    }
    const runtime = new ChannelRuntime(
      context.core,
      context.coreRepository,
      context.runtimeRepository,
      context.sessionDriver,
      { deferAdmission: true, resolveAdapter: () => context.adapter, commands, ...options },
    )
    return { runtime, looked }
  }
  const recordingHooks = (
    decide: (text: string) => InboundHookDecision = () => ({ trigger: 'default', hidden: false }),
  ) => {
    const stored = new Map<string, InboundHookDecision>()
    const decided: ChannelEventId[] = []
    const gate: InboundHookGate = {
      covers: () => true,
      decide: ({ event, binding }) => {
        decided.push(event.id)
        const part = event.parts[0]
        const decision = decide(part?.type === 'text' ? part.text : '')
        stored.set(`${event.id}:${binding.agentId}`, decision)
        return Promise.resolve(decision)
      },
      stored: (eventId, agentId) => stored.get(`${eventId}:${agentId}`),
    }
    return { gate, decided }
  }
  const say = (
    context: Harness,
    eventId: string,
    receivedAt: number,
    extra: Partial<AdapterChannelInboundEvent> = {},
  ): AdapterChannelInboundEvent => ({
    ...inbound(context.connection.id, context.channel.id, eventId, receivedAt),
    parts: [{ type: 'text', text: eventId }],
    ...extra,
  })
  const texts = (events: readonly ChannelEventRecord[]) =>
    events.map(({ parts }) => (parts[0]?.type === 'text' ? parts[0].text : ''))
  /** A lane with a live Episode and plain chat after it, as a "mentioned or replied" group looks after a restart. */
  const laneWithBacklog = async (plain: number) => {
    const context = await setup()
    context.core.replaceBinding({
      channelId: context.channel.id,
      agentId: context.agent.definition.id,
      triggerPolicy: 'mentioned-or-replied',
    })
    await context.runtime.acceptChannelInbound(say(context, 'wake', 102, { facts: { mentionedBot: true } }))
    expect(context.admissionCalls).toHaveLength(1)
    const backlog: ChannelEventId[] = []
    for (let index = 0; index < plain; index += 1) {
      const commit = await context.runtime.acceptChannelInbound(say(context, `chat-${index}`, 110 + index))
      backlog.push(commit.channelEventId)
    }
    expect(context.admissionCalls).toHaveLength(1)
    await context.runtime.dispose()
    return { context, backlog }
  }

  it('looks at each backlog message once per opening, though recovery already swept the lane', async () => {
    const { context, backlog } = await laneWithBacklog(3)
    const { runtime, looked } = restart(context)
    await runtime.openAdmission()
    // Recovery resumed the Episode and swept its lane; the closing sweep did not read the same messages again.
    expect(context.sessionCalls.filter((call) => call.startsWith('create:'))).toHaveLength(2)
    expect(backlog.map((id) => looked.get(id))).toEqual([1, 1, 1])
    expect(context.admissionCalls).toHaveLength(1)
    await runtime.dispose()
  })

  it('decides a backlog message once and admits one that arrived after recovery swept the lane', async () => {
    const { context, backlog } = await laneWithBacklog(3)
    const hooks = recordingHooks()
    let late: ChannelEventId | undefined
    const { runtime } = restart(context, {
      inboundHooks: {
        ...hooks.gate,
        decide: async (input) => {
          const decision = await hooks.gate.decide(input)
          // The last backlog message: recovery has already listed the lane, so this one is new to it.
          if (input.event.id === backlog.at(-1) && late === undefined) {
            const commit = await runtime.acceptChannelInbound(
              say(context, 'late', 200, { facts: { mentionedBot: true } }),
            )
            late = commit.channelEventId
          }
          return decision
        },
      },
    })
    const published: string[] = []
    runtime.subscribeFacts((fact) => {
      if (fact.kind === 'inbound') published.push(fact.sourceId)
    })
    await runtime.openAdmission()
    expect(late).toBeDefined()
    expect(hooks.decided).toEqual([...backlog, late])
    // Published once on commit, then once with each decision.
    expect([...published].sort()).toEqual([...backlog, late, late].sort())
    expect(context.admissionCalls).toHaveLength(2)
    expect(context.admissionCalls[1]?.events.map(({ id }) => id)).toEqual([...backlog, late])
    expect(context.admissionCalls[1]?.replyRequired).toBe(true)
    await runtime.dispose()

    // Decisions are kept, so the next start neither decides nor publishes again.
    const again = restart(context, { inboundHooks: hooks.gate })
    const republished: string[] = []
    again.runtime.subscribeFacts((fact) => republished.push(fact.sourceId))
    await again.runtime.openAdmission()
    expect(hooks.decided).toHaveLength(4)
    expect(republished).toEqual([])
    await again.runtime.dispose()
  })

  it('recovers a committed private input without invoking platform hooks or requiring a reply', async () => {
    const c = await setup()
    const event = c.core.appendInbound({
      ...inbound(c.connection.id, c.channel.id),
      kind: 'control',
      facts: { consoleInput: true },
    }).event
    const hooks = recordingHooks()
    const after = restart(c, { inboundHooks: hooks.gate })
    await after.runtime.openAdmission()
    expect(hooks.decided).toEqual([])
    expect(c.admissionCalls).toHaveLength(1)
    expect(c.admissionCalls[0]).toMatchObject({ replyRequired: false, triggerEventId: event.id })
    expect(c.adapter.deliveries).toHaveLength(0)
  })

  it('skips command recognition for agents whose hooks do not cover the message', async () => {
    const { context, backlog } = await laneWithBacklog(2)
    const decide = vi.fn<InboundHookGate['decide']>()
    const { runtime, looked } = restart(context, {
      inboundHooks: { covers: () => false, decide, stored: () => undefined },
    })
    await runtime.openAdmission()
    expect(decide).not.toHaveBeenCalled()
    // Only the trigger rule looked at them, once.
    expect(backlog.map((id) => looked.get(id))).toEqual([1, 1])
    await runtime.dispose()
  })

  it('checks the sender only for a would-be trigger, while a forced hook decision still wakes the agent', async () => {
    const context = await setup()
    context.core.replaceBinding({
      channelId: context.channel.id,
      agentId: context.agent.definition.id,
      triggerPolicy: 'mentioned-or-replied',
    })
    const alice = context.core.observeChannelMember({
      connectionId: context.connection.id,
      channelId: context.channel.id,
      platformUserId: '30001',
      observedAt: 100,
    }).member
    const hooks = recordingHooks((text) => ({ trigger: text === 'force' ? 'force' : 'default', hidden: false }))
    const members = vi.spyOn(context.core, 'describeChannelMember')
    const first = restart(context, { inboundHooks: hooks.gate })
    for (const [index, eventId] of ['chat-a', 'chat-b'].entries())
      await first.runtime.acceptChannelInbound(say(context, eventId, 110 + index, { senderMemberId: alice.id }))
    await first.runtime.openAdmission()
    expect(members).not.toHaveBeenCalled()
    expect(context.admissionCalls).toHaveLength(0)
    await first.runtime.dispose()

    const second = restart(context, { inboundHooks: hooks.gate })
    await second.runtime.acceptChannelInbound(say(context, 'force', 120, { senderMemberId: alice.id }))
    await second.runtime.openAdmission()
    expect(context.admissionCalls).toHaveLength(1)
    expect(texts(context.admissionCalls[0]!.events)).toEqual(['chat-a', 'chat-b', 'force'])
    expect(context.admissionCalls[0]?.replyRequired).toBe(true)
    await second.runtime.dispose()
  })

  it('keeps every trigger rule when the backlog is swept at startup', async () => {
    const outcome = async (
      prepare: (context: Harness) => void,
      event: (context: Harness) => AdapterChannelInboundEvent,
    ) => {
      const context = await setup()
      prepare(context)
      const { runtime } = restart(context)
      await runtime.acceptChannelInbound(event(context))
      await runtime.openAdmission()
      await runtime.dispose()
      return context.admissionCalls.map(({ replyRequired }) => replyRequired)
    }
    const policy =
      (triggerPolicy: BindingRecord['triggerPolicy'], localAgentMessages?: 'observe' | 'trigger') =>
      (context: Harness) => {
        context.core.replaceBinding({
          channelId: context.channel.id,
          agentId: context.agent.definition.id,
          triggerPolicy,
          ...(localAgentMessages === undefined ? {} : { localAgentMessages }),
        })
      }
    const plain = (context: Harness) => say(context, 'plain', 110)
    expect(await outcome(policy('always'), plain)).toEqual([true])
    expect(await outcome(policy('observe-only'), plain)).toEqual([])
    expect(await outcome(policy('mentioned-or-replied'), plain)).toEqual([])
    expect(
      await outcome(policy('mentioned-or-replied'), (context) =>
        say(context, 'reply', 110, { facts: { replyToBot: true } }),
      ),
    ).toEqual([true])
    expect(await outcome(policy('command'), plain)).toEqual([])
    expect(
      await outcome(policy('command'), (context) => say(context, 'command', 110, { facts: { command: '/status' } })),
    ).toEqual([true])
    // A paused channel wakes for nothing.
    expect(
      await outcome((context) => {
        const binding = context.coreRepository.getBinding(context.channel.id)!
        context.coreRepository.replaceBinding({ ...binding, paused: true })
      }, plain),
    ).toEqual([])
    // Another agent's account on this host stays context, even under "always", unless the binding opts in.
    const fromLocalAgent = (context: Harness) => {
      const other = context.core.createConnection({ adapterKey: 'fake', config: {} })
      context.core.reportConnectionAccount({ connectionId: other.id, platformUserId: '20002', observedAt: 100 })
      const recorder = context.core.observeChannelMember({
        connectionId: context.connection.id,
        channelId: context.channel.id,
        platformUserId: '20002',
        observedAt: 100,
      }).member
      return say(context, 'local-agent', 110, { senderMemberId: recorder.id })
    }
    expect(await outcome(policy('always'), fromLocalAgent)).toEqual([])
    expect(await outcome(policy('always', 'trigger'), fromLocalAgent)).toEqual([true])
  })

  it('wakes the agent for a due job found in the backlog without obliging a reply', async () => {
    const context = await setup()
    context.core.replaceBinding({
      channelId: context.channel.id,
      agentId: context.agent.definition.id,
      triggerPolicy: 'mentioned-or-replied',
    })
    const { runtime } = restart(context)
    await runtime.fireExtensionJob({
      channelId: context.channel.id,
      agentId: context.agent.definition.id,
      jobId: 'job_FIXTURE',
      label: '示例提醒',
      payload: null,
      scheduledAt: 110,
      firedAt: 110,
    })
    expect(context.admissionCalls).toHaveLength(0)
    await runtime.openAdmission()
    expect(context.admissionCalls.map(({ replyRequired }) => replyRequired)).toEqual([false])
    await runtime.dispose()
  })

  it('lets timers run during a long backlog and keeps the lane in order', async () => {
    const { context, backlog } = await laneWithBacklog(1_200)
    const { runtime } = restart(context)
    let late: Promise<unknown> | undefined
    let lateBeforeOpened = false
    const opening = runtime.openAdmission().then(() => {
      lateBeforeOpened = late !== undefined
    })
    // Queued before the sweep starts: without yielding it could only run once the whole sweep is done.
    setImmediate(() => {
      late = runtime.acceptChannelInbound(say(context, 'late', 5_000, { facts: { mentionedBot: true } }))
    })
    await opening
    await late
    expect(lateBeforeOpened).toBe(true)
    // The new message waited for the lane, then took the whole backlog with it, in order and once.
    expect(context.admissionCalls).toHaveLength(2)
    const admitted = context.admissionCalls[1]!.events.map(({ id }) => id)
    expect(admitted).toEqual([...backlog, admitted.at(-1)])
    expect(texts(context.admissionCalls[1]!.events).at(-1)).toBe('late')
    await runtime.dispose()
  })
})

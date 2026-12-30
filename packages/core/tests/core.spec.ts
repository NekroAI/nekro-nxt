import type { AdapterChannelInboundEvent, AdapterConnectionInboundEvent } from '@nekro-nxt/adapter-sdk'
import type {
  AgentId,
  AgentRevisionId,
  AdapterActivityKey,
  ChannelId,
  ChannelMemberId,
  ConnectionId,
  JsonValue,
  PlatformIdentityId,
} from '@nekro-nxt/contracts'
import {
  AgentIdSchema,
  AssetIdSchema,
  ChannelIdSchema,
  ChannelMemberIdSchema,
  ConnectionIdSchema,
} from '@nekro-nxt/contracts'
import { describe, expect, it } from 'vitest'
import type {
  AgentAppearance,
  AgentDefinitionRecord,
  AgentRevisionRecord,
  AppendChannelEventCommit,
  AppendConnectionEventCommit,
  BindingRecord,
  ChannelEventRecord,
  ChannelMemberRecord,
  ChannelRecord,
  ConnectionRecord,
  ConnectionEventRecord,
  CoreRepository,
  CreateAgentCommit,
  CreateAgentWithChannelCommit,
  PlatformIdentityRecord,
} from '../src/index.ts'
import {
  CoreService,
  DEFAULT_IMAGE_UNDERSTANDING_POLICY,
  canonicalJson,
  diffAgentRevisions,
  digestRevision,
  parseAgentCapabilityGrants,
  parseStoredAgentCapabilityGrants,
  storedAgentCapabilityGrants,
  parseImageUnderstandingPolicy,
  SELF_PLACEHOLDER_PLATFORM_USER_ID,
} from '../src/index.ts'

const deniedCapabilities = {
  subagents: false,
  fileTools: false,
  webSearch: false,
  dynamicCreation: false,
  developmentShell: false,
  unrestrictedFileAccess: false,
} as const

class MemoryRepository implements CoreRepository {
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
        ...(current.accountKey === undefined ? {} : { accountKey: current.accountKey }),
        config: current.config,
        credentialRefs: current.credentialRefs,
        activityTriggerDefaults: current.activityTriggerDefaults,
        createdAt: current.createdAt,
      })
    } else {
      this.connections.set(id, { ...current, alias })
    }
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
    const existing = [...this.channels.values()].find(
      (channel) =>
        channel.connectionId === record.connectionId && channel.platformChannelId === record.platformChannelId,
    )
    if (existing) {
      const updated = { ...existing, ...(record.displayName === undefined ? {} : { displayName: record.displayName }) }
      this.channels.set(existing.id, updated)
      return updated
    }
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
    const self: PlatformIdentityRecord['self'] =
      existing?.self === 'account' || record.self === 'account' ? 'account' : (existing?.self ?? record.self)
    const stored: PlatformIdentityRecord = existing
      ? {
          ...existing,
          ...(record.displayName === undefined ? {} : { displayName: record.displayName }),
          ...(self === undefined ? {} : { self }),
        }
      : record
    this.identities.set(stored.id, stored)
    return stored
  }

  getPlatformIdentity(id: PlatformIdentityId) {
    return this.identities.get(id)
  }

  markAccountIdentity(connectionId: ConnectionId, identityId: PlatformIdentityId): void {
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

  findSelfChannelMember(channelId: ChannelId) {
    const rank = (member: ChannelMemberRecord): number => {
      const identity = this.identities.get(member.platformIdentityId)
      if (identity?.self === undefined) return Number.POSITIVE_INFINITY
      if (identity.self === 'account') return 0
      return identity.platformUserId === SELF_PLACEHOLDER_PLATFORM_USER_ID ? 2 : 1
    }
    return [...this.members.values()]
      .filter((member) => member.channelId === channelId && Number.isFinite(rank(member)))
      .sort((left, right) => rank(left) - rank(right))[0]
  }

  listPlatformUsers() {
    return []
  }

  ensureChannelMember(record: ChannelMemberRecord): ChannelMemberRecord {
    const existing = this.getChannelMemberByIdentity(record.channelId, record.platformIdentityId)
    const stored = existing
      ? {
          ...existing,
          ...(record.displayName === undefined ? {} : { displayName: record.displayName }),
        }
      : record
    this.members.set(stored.id, stored)
    return stored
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
    const existingIndex = this.bindings.findIndex(
      (binding) => binding.channelId === record.channelId && binding.agentId === record.agentId,
    )
    if (existingIndex >= 0) this.bindings.splice(existingIndex, 1)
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

  getChannelEvent(id: ChannelEventRecord['id']) {
    return [...this.events.values()].find((event) => event.id === id)
  }

  listChannelEvents(
    channelId: ChannelId,
    options: {
      readonly before?: { readonly receivedAt: number; readonly id: ChannelEventRecord['id'] }
      readonly limit?: number
    } = {},
  ) {
    const rows = [...this.events.values()]
      .filter((event) => event.channelId === channelId)
      .filter(
        (event) =>
          options.before === undefined ||
          event.receivedAt < options.before.receivedAt ||
          (event.receivedAt === options.before.receivedAt && event.id < options.before.id),
      )
      .sort((left, right) => right.receivedAt - left.receivedAt || right.id.localeCompare(left.id))
    return rows.slice(0, options.limit ?? 12).toReversed()
  }

  resolvePlatformMessage(connectionId: ConnectionId, channelId: ChannelId, platformMessageId: string) {
    const event = [...this.events.values()].find(
      (candidate) =>
        this.channels.get(candidate.channelId)?.connectionId === connectionId &&
        candidate.channelId === channelId &&
        candidate.platformMessageId === platformMessageId,
    )
    return event ? { logicalMessageId: event.logicalMessageId, authoredByAgent: false } : undefined
  }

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
    return event ? { logicalMessageId: event.logicalMessageId, authoredByAgent: false } : undefined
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

describe('CoreService', () => {
  it('creates immutable agent revisions and rejects stale updates', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const first = core.createAgent({
      displayName: '小奈',
      persona: '保持简洁。',
      model: { provider: 'deepseek', model: 'v4' },
    })
    expect(core.listAgents()).toEqual([first])
    const unchanged = core.reviseAgent(first.definition.id, first.revision.id, {
      displayName: '小奈',
      persona: '保持简洁。',
      model: { provider: 'deepseek', model: 'v4' },
    })
    expect(unchanged.revision.id).toBe(first.revision.id)

    const second = core.reviseAgent(first.definition.id, first.revision.id, {
      displayName: '小奈',
      persona: '保持简洁并说明来源。',
      model: { provider: 'deepseek', model: 'v4' },
    })
    expect(second.revision).toMatchObject({ revision: 2, agentId: first.definition.id })
    const restored = core.reviseAgent(first.definition.id, second.revision.id, {
      displayName: '小奈',
      persona: '保持简洁。',
      model: { provider: 'deepseek', model: 'v4' },
    })
    expect(restored.revision.id).toBe(first.revision.id)
    const third = core.reviseAgent(first.definition.id, restored.revision.id, {
      displayName: '小奈',
      persona: '第三种配置。',
      model: { provider: 'deepseek', model: 'v4' },
    })
    expect(third.revision.revision).toBe(3)
    expect(() =>
      core.reviseAgent(first.definition.id, first.revision.id, {
        displayName: '过期修改',
        persona: '',
        model: { provider: 'deepseek', model: 'v4' },
      }),
    ).toThrow('revision conflict')
  })

  it('keeps the compaction models when a revision leaves them out, and stores defaults as no change', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const first = core.createAgent({
      displayName: '小奈',
      persona: '',
      model: { provider: 'deepseek', model: 'v4' },
    })
    expect(first.revision.compaction).toEqual({ inSession: { mode: 'follow' }, newSession: { mode: 'follow' } })
    const followed = core.reviseAgent(first.definition.id, first.revision.id, {
      displayName: '小奈',
      persona: '',
      model: { provider: 'deepseek', model: 'v4' },
      compaction: { inSession: { mode: 'follow' }, newSession: { mode: 'follow' } },
    })
    expect(followed.revision.id).toBe(first.revision.id)
    const compaction = {
      inSession: { mode: 'follow' as const },
      newSession: { mode: 'custom' as const, model: { provider: 'deepseek', model: 'flash' } },
    }
    const custom = core.reviseAgent(first.definition.id, first.revision.id, {
      displayName: '小奈',
      persona: '',
      model: { provider: 'deepseek', model: 'v4' },
      compaction,
    })
    expect(custom.revision.compaction).toEqual(compaction)
    const renamed = core.reviseAgent(first.definition.id, custom.revision.id, {
      displayName: '小奈二号',
      persona: '',
      model: { provider: 'deepseek', model: 'v4' },
    })
    expect(renamed.revision.compaction).toEqual(compaction)
  })

  it('keeps the request image limit through revisions, and no limit leaves earlier digests unchanged', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const base = { displayName: '小奈', persona: '', model: { provider: 'deepseek', model: 'v4' } }
    const first = core.createAgent(base)
    expect(first.revision.imagePolicy.history.maxRequestImages).toBeUndefined()
    // A policy saved before the setting existed is the same revision as one saved without a limit.
    expect(
      core.reviseAgent(first.definition.id, first.revision.id, {
        ...base,
        imagePolicy: DEFAULT_IMAGE_UNDERSTANDING_POLICY,
      }).revision.id,
    ).toBe(first.revision.id)
    const limitedPolicy = {
      ...DEFAULT_IMAGE_UNDERSTANDING_POLICY,
      history: { ...DEFAULT_IMAGE_UNDERSTANDING_POLICY.history, maxRequestImages: 12 },
    }
    const limited = core.reviseAgent(first.definition.id, first.revision.id, { ...base, imagePolicy: limitedPolicy })
    expect(limited.revision.id).not.toBe(first.revision.id)
    expect(limited.revision.imagePolicy.history.maxRequestImages).toBe(12)
    expect(diffAgentRevisions(first.revision, limited.revision)).toEqual(['imagePolicy'])
    const renamed = core.reviseAgent(first.definition.id, limited.revision.id, {
      ...base,
      displayName: '小奈二号',
      imagePolicy: limited.revision.imagePolicy,
    })
    expect(renamed.revision.imagePolicy.history.maxRequestImages).toBe(12)
    const parseLimit = (maxRequestImages: number) =>
      parseImageUnderstandingPolicy({
        ...DEFAULT_IMAGE_UNDERSTANDING_POLICY,
        history: { ...DEFAULT_IMAGE_UNDERSTANDING_POLICY.history, maxRequestImages },
      })
    for (const limit of [1, 2, 100]) expect(parseLimit(limit).history.maxRequestImages).toBe(limit)
    for (const limit of [0, 1.5, 101]) expect(() => parseLimit(limit)).toThrow()
  })

  it('stores a compaction threshold rounded, the default as no change, and keeps it when a revision leaves it out', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const base = { displayName: '小奈', persona: '', model: { provider: 'deepseek', model: 'v4' } }
    const follow = { inSession: { mode: 'follow' as const }, newSession: { mode: 'follow' as const } }
    const first = core.createAgent(base)
    // Picking the default again is what every earlier revision meant.
    expect(
      core.reviseAgent(first.definition.id, first.revision.id, {
        ...base,
        compaction: { ...follow, thresholdRatio: 0.8 },
      }).revision.id,
    ).toBe(first.revision.id)
    const lowered = core.reviseAgent(first.definition.id, first.revision.id, {
      ...base,
      compaction: { ...follow, thresholdRatio: 0.40000000001 },
    })
    expect(lowered.revision.compaction).toEqual({ ...follow, thresholdRatio: 0.4 })
    expect(diffAgentRevisions(first.revision, lowered.revision)).toEqual(['compaction'])
    const renamed = core.reviseAgent(first.definition.id, lowered.revision.id, { ...base, displayName: '小奈二号' })
    expect(renamed.revision.compaction.thresholdRatio).toBe(0.4)
    for (const thresholdRatio of [0.1, 0.95])
      expect(() =>
        core.reviseAgent(first.definition.id, renamed.revision.id, {
          ...base,
          compaction: { ...follow, thresholdRatio },
        }),
      ).toThrow()
  })

  it('keeps the sub-conversation models when a revision leaves them out, and rejects ones the agent could not pick', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const base = { displayName: '小奈', persona: '', model: { provider: 'deepseek', model: 'v4' } }
    const first = core.createAgent(base)
    expect(first.revision.subConversationModels).toEqual({ candidates: [] })
    // Offering none is what every earlier revision meant, so it is no change.
    expect(
      core.reviseAgent(first.definition.id, first.revision.id, { ...base, subConversationModels: { candidates: [] } })
        .revision.id,
    ).toBe(first.revision.id)

    const subConversationModels = {
      candidates: [{ name: '快速', model: { provider: 'deepseek', model: 'flash' }, guidance: '适合翻记录。' }],
      default: '快速',
    }
    const custom = core.reviseAgent(first.definition.id, first.revision.id, { ...base, subConversationModels })
    expect(custom.revision.subConversationModels).toEqual(subConversationModels)
    expect(diffAgentRevisions(first.revision, custom.revision)).toEqual(['subConversationModels'])
    const renamed = core.reviseAgent(first.definition.id, custom.revision.id, { ...base, displayName: '小奈二号' })
    expect(renamed.revision.subConversationModels).toEqual(subConversationModels)

    const candidate = (name: string) => ({ name, model: { provider: 'deepseek', model: 'flash' }, guidance: '' })
    for (const invalid of [
      { candidates: [candidate('快速'), candidate('快速')] },
      { candidates: [candidate('主模型')] },
      { candidates: [candidate('快速，便宜')] },
      { candidates: [candidate('快速')], default: '深度' },
    ]) {
      expect(() =>
        core.reviseAgent(first.definition.id, renamed.revision.id, { ...base, subConversationModels: invalid }),
      ).toThrow()
    }
  })

  it('keeps fallback models when a revision leaves them out, and refuses the main model among them', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const base = { displayName: '小奈', persona: '', model: { provider: 'deepseek', model: 'v4' } }
    const first = core.createAgent(base)
    expect(first.revision.fallbackModels).toEqual([])
    expect(core.reviseAgent(first.definition.id, first.revision.id, { ...base, fallbackModels: [] }).revision.id).toBe(
      first.revision.id,
    )
    const fallbackModels = [{ provider: 'deepseek', model: 'flash', reasoningEffort: 'off' }]
    const custom = core.reviseAgent(first.definition.id, first.revision.id, { ...base, fallbackModels })
    expect(custom.revision.fallbackModels).toEqual(fallbackModels)
    expect(diffAgentRevisions(first.revision, custom.revision)).toEqual(['fallbackModels'])
    const renamed = core.reviseAgent(first.definition.id, custom.revision.id, { ...base, displayName: '小奈二号' })
    expect(renamed.revision.fallbackModels).toEqual(fallbackModels)
    expect(() =>
      core.reviseAgent(first.definition.id, renamed.revision.id, {
        ...base,
        fallbackModels: [{ provider: 'deepseek', model: 'v4' }],
      }),
    ).toThrow('备用模型不能和主模型相同')
    expect(() =>
      core.reviseAgent(first.definition.id, renamed.revision.id, {
        ...base,
        fallbackModels: [fallbackModels[0]!, fallbackModels[0]!],
      }),
    ).toThrow()
  })

  it('uses canonical content digests independent of object key order', () => {
    const first = digestRevision({
      displayName: '小奈',
      persona: '',
      model: { provider: 'deepseek', model: 'v4' },
      capabilities: deniedCapabilities,
      imagePolicy: DEFAULT_IMAGE_UNDERSTANDING_POLICY,
    })
    const second = digestRevision({
      persona: '',
      displayName: '小奈',
      model: { model: 'v4', provider: 'deepseek' },
      capabilities: { ...deniedCapabilities },
      imagePolicy: DEFAULT_IMAGE_UNDERSTANDING_POLICY,
    })
    expect(first).toBe(second)
    expect(first).toMatch(/^v5:sha256:[a-f0-9]{64}$/u)
    expect(
      digestRevision({
        displayName: '小奈',
        persona: '',
        model: { provider: 'deepseek', model: 'v4' },
        capabilities: deniedCapabilities,
        imagePolicy: DEFAULT_IMAGE_UNDERSTANDING_POLICY,
        dynamicClientApprovalPolicy: 'automatic',
      }),
    ).not.toBe(first)
  })

  it('normalizes and validates immutable image understanding policy', () => {
    expect(parseImageUnderstandingPolicy(undefined)).toEqual(DEFAULT_IMAGE_UNDERSTANDING_POLICY)
    expect(
      parseImageUnderstandingPolicy({
        history: {
          mode: 'persistent-distinct',
          detail: 'high',
          restoreAfterCompaction: { recentMessages: 100, maxImages: 50 },
        },
        textModel: {
          mode: 'auxiliary',
          model: { provider: 'vision', model: 'multi-image' },
          maxTokens: 8192,
        },
      }),
    ).toMatchObject({ history: { detail: 'high' }, textModel: { mode: 'auxiliary', maxTokens: 8192 } })
    expect(() =>
      parseImageUnderstandingPolicy({
        history: {
          mode: 'persistent-distinct',
          detail: 'auto',
          restoreAfterCompaction: { recentMessages: 101, maxImages: 20 },
        },
        textModel: { mode: 'disabled' },
      }),
    ).toThrow()
  })

  it('accepts only the current strict capability object', () => {
    const current = { ...deniedCapabilities, subagents: true, webSearch: true }
    // Revisions stored before `scheduledTasks`, `codeRun`, `commandNetwork`, `commandAccounts` and `communityDocs`
    // existed read them as on, off, on, none and on.
    expect(parseStoredAgentCapabilityGrants(current)).toEqual({
      ...current,
      scheduledTasks: true,
      codeRun: false,
      commandNetwork: true,
      commandAccounts: [],
      communityFeedbackAuto: false,
      voiceTranscription: false,
      communityDocs: true,
      extensionAutonomy: 'manual',
      extensionRequesters: 'everyone',
      extensionConfigRequesters: 'admins',
    })
    expect(() => parseStoredAgentCapabilityGrants({ version: 2, grants: current })).toThrow()
    expect(() => parseStoredAgentCapabilityGrants({ ...current, fullFileAccess: false })).toThrow()
  })

  it('omits default feedback permission from stored capabilities and preserves older revision digests', () => {
    const base = {
      displayName: '反馈样例',
      persona: '',
      model: { provider: 'fixture', model: 'fixture' },
      capabilities: deniedCapabilities,
    }
    const disabled = parseAgentCapabilityGrants({ ...deniedCapabilities, communityFeedbackAuto: false })
    expect(storedAgentCapabilityGrants(disabled)).not.toHaveProperty('communityFeedbackAuto')
    expect(digestRevision(base)).toBe(digestRevision({ ...base, capabilities: disabled }))
    const enabled = { ...disabled, communityFeedbackAuto: true }
    expect(storedAgentCapabilityGrants(enabled).communityFeedbackAuto).toBe(true)
    expect(digestRevision({ ...base, capabilities: enabled })).not.toBe(digestRevision(base))
  })

  it('keeps the digest without command accounts and treats a grant, or its usage hint, as new content', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const content = { displayName: '小奈', persona: '', model: { provider: 'deepseek', model: 'v4' } }
    const first = core.createAgent({ ...content, capabilities: deniedCapabilities })
    const explicitNone = core.reviseAgent(first.definition.id, first.revision.id, {
      ...content,
      capabilities: { ...deniedCapabilities, commandAccounts: [] },
    })
    expect(explicitNone.revision.id).toBe(first.revision.id)
    const granted = core.reviseAgent(first.definition.id, first.revision.id, {
      ...content,
      capabilities: {
        ...deniedCapabilities,
        commandAccounts: [{ service: 'github', accountId: 'acct-a', usage: [] }],
      },
    })
    expect(granted.revision.contentDigest).not.toBe(first.revision.contentDigest)
    const hinted = core.reviseAgent(first.definition.id, granted.revision.id, {
      ...content,
      capabilities: {
        ...deniedCapabilities,
        commandAccounts: [{ service: 'github', accountId: 'acct-a', usage: ['issues'] }],
      },
    })
    expect(hinted.revision.contentDigest).not.toBe(granted.revision.contentDigest)
    // The order of usage hints is not content.
    const reordered = core.reviseAgent(first.definition.id, hinted.revision.id, {
      ...content,
      capabilities: {
        ...deniedCapabilities,
        commandAccounts: [{ service: 'github', accountId: 'acct-a', usage: ['push', 'issues'] }],
      },
    })
    const sorted = core.reviseAgent(first.definition.id, reordered.revision.id, {
      ...content,
      capabilities: {
        ...deniedCapabilities,
        commandAccounts: [{ service: 'github', accountId: 'acct-a', usage: ['issues', 'push'] }],
      },
    })
    expect(sorted.revision.id).toBe(reordered.revision.id)
  })

  it('allows one account per service', () => {
    expect(() =>
      parseAgentCapabilityGrants({
        commandAccounts: [
          { service: 'github', accountId: 'a' },
          { service: 'github', accountId: 'b' },
        ],
      }),
    ).toThrow('每个平台只能授权一个账号')
    expect(
      parseAgentCapabilityGrants({ commandAccounts: [{ service: 'github', accountId: 'a' }] }).commandAccounts,
    ).toEqual([{ service: 'github', accountId: 'a', usage: [] }])
  })

  it('keeps the digest of Revisions without scheduledTasks and treats turning it off as new content', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const content = { displayName: '小奈', persona: '', model: { provider: 'deepseek', model: 'v4' } }
    const first = core.createAgent({ ...content, capabilities: deniedCapabilities })
    const explicit = core.reviseAgent(first.definition.id, first.revision.id, {
      ...content,
      capabilities: { ...deniedCapabilities, scheduledTasks: true },
    })
    expect(explicit.revision.id).toBe(first.revision.id)
    const off = core.reviseAgent(first.definition.id, first.revision.id, {
      ...content,
      capabilities: { ...deniedCapabilities, scheduledTasks: false },
    })
    expect(off.revision.id).not.toBe(first.revision.id)
    expect(off.revision.contentDigest).not.toBe(first.revision.contentDigest)
  })

  it('keeps the digest of Revisions without codeRun and treats turning it on as new content', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const content = { displayName: '小奈', persona: '', model: { provider: 'deepseek', model: 'v4' } }
    const first = core.createAgent({ ...content, capabilities: deniedCapabilities })
    const explicit = core.reviseAgent(first.definition.id, first.revision.id, {
      ...content,
      capabilities: { ...deniedCapabilities, codeRun: false },
    })
    expect(explicit.revision.id).toBe(first.revision.id)
    const on = core.reviseAgent(first.definition.id, first.revision.id, {
      ...content,
      capabilities: { ...deniedCapabilities, codeRun: true },
    })
    expect(on.revision.contentDigest).not.toBe(first.revision.contentDigest)
  })

  it('keeps the digest of Revisions without commandNetwork and treats turning it off as new content', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const content = { displayName: '小奈', persona: '', model: { provider: 'deepseek', model: 'v4' } }
    const first = core.createAgent({ ...content, capabilities: deniedCapabilities })
    const explicit = core.reviseAgent(first.definition.id, first.revision.id, {
      ...content,
      capabilities: { ...deniedCapabilities, commandNetwork: true },
    })
    expect(explicit.revision.id).toBe(first.revision.id)
    const off = core.reviseAgent(first.definition.id, first.revision.id, {
      ...content,
      capabilities: { ...deniedCapabilities, commandNetwork: false },
    })
    expect(off.revision.contentDigest).not.toBe(first.revision.contentDigest)
  })

  it('reuses a semantically equivalent historical Revision even when it has a legacy digest', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const first = core.createAgent({
      displayName: '小奈',
      persona: '第一版',
      model: { provider: 'deepseek', model: 'v4' },
    })
    repository.revisions.set(first.revision.id, { ...first.revision, contentDigest: 'legacy-v1-digest' })
    const second = core.reviseAgent(first.definition.id, first.revision.id, {
      displayName: '小奈',
      persona: '第二版',
      model: { provider: 'deepseek', model: 'v4' },
    })
    const restored = core.reviseAgent(first.definition.id, second.revision.id, {
      displayName: '小奈',
      persona: '第一版',
      model: { provider: 'deepseek', model: 'v4' },
    })
    expect(restored.revision.id).toBe(first.revision.id)
    expect(repository.revisions).toHaveLength(2)
  })

  it('commits connection/channel/binding and idempotent inbound facts', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const agent = core.createAgent({
      displayName: '小奈',
      persona: '',
      model: { provider: 'deepseek', model: 'v4' },
    })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {}, credentialRefs: {} })
    const channel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'local-main',
      kind: 'internal',
      displayName: '默认频道',
    })
    expect(
      core.createBinding({ channelId: channel.id, agentId: agent.definition.id, triggerPolicy: 'always' }),
    ).toMatchObject({ triggerPolicy: 'always' })

    const event: AdapterChannelInboundEvent = {
      connectionId: connection.id,
      channelId: channel.id,
      adapterKey: 'fixture-alpha',
      platformEventId: 'web-event-1',
      kind: 'message-created',
      parts: [{ type: 'text', text: '你好' }],
      platformTimestamp: 101,
      receivedAt: 102,
      dedupeKey: 'event:web-event-1',
    }
    expect(core.appendInbound(event).inserted).toBe(true)
    const replay = core.appendInbound(event)
    expect(replay.inserted).toBe(false)
    expect(repository.events).toHaveLength(1)
  })

  it('normalizes Connection aliases on create, update, and clear', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })

    const created = core.createConnection({
      adapterKey: 'qq-openclaw',
      accountKey: '  platform-account-1  ',
      config: {},
      alias: '  工作群账号  ',
    })
    expect(created.alias).toBe('工作群账号')
    expect(created.accountKey).toBe('platform-account-1')
    expect(core.getConnection(created.id)?.alias).toBe('工作群账号')

    const updated = core.updateConnectionAlias(created.id, '  备用账号  ')
    expect(updated.alias).toBe('备用账号')
    expect(core.getConnection(created.id)?.alias).toBe('备用账号')

    expect(core.updateConnectionAlias(created.id, '   ')).not.toHaveProperty('alias')
    expect(core.getConnection(created.id)?.accountKey).toBe('platform-account-1')
    expect(core.getConnection(created.id)).not.toHaveProperty('alias')
    expect(() => core.createConnection({ adapterKey: 'qq-openclaw', config: {}, alias: 'a'.repeat(81) })).toThrow()
    expect(() => core.updateConnectionAlias(created.id, 'a'.repeat(81))).toThrow()
  })

  it('updates Connection config without changing the durable identity', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `CFG${++id}` })
    const created = core.createConnection({
      adapterKey: 'fixture-alpha',
      config: { enableInboundMedia: true },
    })
    const updated = core.updateConnectionConfig(created.id, { enableInboundMedia: false, maxTextLength: 4000 })
    expect(updated).toMatchObject({
      id: created.id,
      adapterKey: 'fixture-alpha',
      config: { enableInboundMedia: false, maxTextLength: 4000 },
    })
    expect(core.getConnection(created.id)?.config).toEqual({ enableInboundMedia: false, maxTextLength: 4000 })
  })

  it('replaces provisioning config and credential references without changing Connection identity', () => {
    const repository = new MemoryRepository()
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => 'REAUTHCONFIG' })
    const created = core.createConnection({
      adapterKey: 'fixture-alpha',
      accountKey: 'platform-account-1',
      config: { accountId: 'platform-account-1', enabled: true },
      credentialRefs: { token: 'credential:old' },
    })

    const updated = core.updateConnectionProvisioning(created.id, {
      config: { accountId: 'platform-account-1', enabled: false },
      credentialRefs: { token: 'credential:new' },
    })

    expect(updated).toMatchObject({
      id: created.id,
      adapterKey: 'fixture-alpha',
      accountKey: 'platform-account-1',
      config: { accountId: 'platform-account-1', enabled: false },
      credentialRefs: { token: 'credential:new' },
    })
  })

  it('stores Connection activity defaults and archives or restores the same durable identity', () => {
    let now = 100
    const repository = new MemoryRepository()
    const core = new CoreService(repository, { now: () => now, nextUlid: () => 'CONNECTIONSETTINGS' })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {}, alias: '可恢复连接' })
    expect(connection.activityTriggerDefaults).toEqual([])

    expect(core.updateConnectionActivityTriggerDefaults(connection.id, ['member-changed'])).toMatchObject({
      activityTriggerDefaults: ['member-changed'],
    })
    expect(() =>
      core.updateConnectionActivityTriggerDefaults(connection.id, ['member-changed', 'member-changed']),
    ).toThrow('must be unique')

    now = 200
    expect(core.archiveConnection(connection.id)).toMatchObject({ id: connection.id, archivedAt: 200 })
    expect(core.getConnection(connection.id)).toBeUndefined()
    expect(core.listArchivedConnections()).toHaveLength(1)
    expect(core.restoreConnection(connection.id)).toMatchObject({
      id: connection.id,
      alias: '可恢复连接',
      activityTriggerDefaults: ['member-changed'],
    })
    expect(core.listArchivedConnections()).toEqual([])

    const activeConnection = core.createConnection({ adapterKey: 'fixture-beta', config: {} })
    expect(() => core.purgeConnection(activeConnection.id)).not.toThrow()
    expect(core.getConnection(activeConnection.id)).toBeUndefined()

    const missing = ConnectionIdSchema.parse('con_MISSINGCONNECTION')
    expect(() => core.updateConnectionActivityTriggerDefaults(missing, [])).toThrow('Unknown connection')
    expect(() => core.archiveConnection(missing)).toThrow('Unknown connection')
    expect(() => core.restoreConnection(missing)).toThrow('Unknown archived connection')
    expect(() => core.purgeConnection(missing)).toThrow('Unknown connection')
  })

  it('allows one agent to bind multiple channels while each channel keeps one agent', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const agent = core.createAgent({
      displayName: '小奈',
      persona: '',
      model: { provider: 'deepseek', model: 'v4' },
    })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const first = core.createChannel({ connectionId: connection.id, platformChannelId: 'first', kind: 'internal' })
    const second = core.createChannel({ connectionId: connection.id, platformChannelId: 'second', kind: 'internal' })
    core.createBinding({ channelId: first.id, agentId: agent.definition.id, triggerPolicy: 'always' })
    core.createBinding({ channelId: second.id, agentId: agent.definition.id, triggerPolicy: 'command' })
    expect(core.listBindings(first.id)).toEqual([
      expect.objectContaining({ agentId: agent.definition.id, triggerPolicy: 'always' }),
    ])
    expect(core.listBindings(second.id)).toEqual([
      expect.objectContaining({ agentId: agent.definition.id, triggerPolicy: 'command' }),
    ])

    const replacement = core.createAgent({
      displayName: '小新',
      persona: '',
      model: { provider: 'deepseek', model: 'v4' },
    })
    core.replaceBinding({ channelId: first.id, agentId: replacement.definition.id, triggerPolicy: 'observe-only' })
    expect(core.listBindings(first.id)).toEqual([
      expect.objectContaining({ agentId: replacement.definition.id, triggerPolicy: 'observe-only' }),
    ])
    expect(core.listBindings(second.id)).toEqual([
      expect.objectContaining({ agentId: agent.definition.id, triggerPolicy: 'command' }),
    ])

    core.clearBinding(first.id)
    expect(core.listBindings(first.id)).toEqual([])
    expect(core.listBindings(second.id)).toHaveLength(1)
  })

  it('scopes platform identities to a Connection and keeps stable Channel members', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const firstConnection = core.createConnection({ adapterKey: 'qq-openclaw', config: {} })
    const secondConnection = core.createConnection({ adapterKey: 'qq-openclaw', config: {} })
    const firstChannel = core.ensureChannel({
      connectionId: firstConnection.id,
      platformChannelId: 'group:shared-openid',
      kind: 'group',
      displayName: '旧群名',
      observedAt: 101,
    })
    const sameChannel = core.ensureChannel({
      connectionId: firstConnection.id,
      platformChannelId: 'group:shared-openid',
      kind: 'group',
      displayName: '新群名',
      observedAt: 102,
    })
    expect(sameChannel).toMatchObject({ id: firstChannel.id, displayName: '新群名' })

    const first = core.observeChannelMember({
      connectionId: firstConnection.id,
      channelId: firstChannel.id,
      platformUserId: 'member-openid',
      displayName: '成员甲',
      observedAt: 103,
    })
    const repeated = core.observeChannelMember({
      connectionId: firstConnection.id,
      channelId: firstChannel.id,
      platformUserId: 'member-openid',
      displayName: '成员乙',
      observedAt: 104,
    })
    expect(repeated.identity).toMatchObject({
      id: first.identity.id,
      displayName: '成员乙',
    })
    expect(repeated.member).toMatchObject({
      id: first.member.id,
      displayName: '成员乙',
    })
    expect(core.resolveChannelMemberIdentity(firstConnection.id, firstChannel.id, repeated.member.id)).toMatchObject({
      platformUserId: 'member-openid',
    })
    expect(core.resolveChannelMemberIdentity(secondConnection.id, firstChannel.id, repeated.member.id)).toBeUndefined()
  })

  it('gives every channel one member for its own account and recognises other local accounts', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `SELF${++id}` })
    const alpha = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const beta = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const other = core.createConnection({ adapterKey: 'fixture-beta', config: {} })
    const alphaGroup = core.ensureChannel({
      connectionId: alpha.id,
      platformChannelId: 'group-1',
      kind: 'group',
      observedAt: 100,
    })
    const betaGroup = core.ensureChannel({
      connectionId: beta.id,
      platformChannelId: 'group-1',
      kind: 'group',
      observedAt: 100,
    })
    const otherGroup = core.ensureChannel({
      connectionId: other.id,
      platformChannelId: 'group-1',
      kind: 'group',
      observedAt: 100,
    })

    // Without any report the account is a placeholder that never reaches an Adapter as a platform id.
    const placeholder = core.ensureSelfChannelMember(alphaGroup.id)
    expect(core.ensureSelfChannelMember(alphaGroup.id).id).toBe(placeholder.id)
    expect(core.resolveChannelMemberIdentity(alpha.id, alphaGroup.id, placeholder.id)).toMatchObject({
      platformUserId: SELF_PLACEHOLDER_PLATFORM_USER_ID,
      self: 'member',
    })
    expect(core.describeChannelMember(alphaGroup.id, placeholder.id)).toEqual({ kind: 'self' })
    expect(core.connectionAccountPlatformUserId(alpha.id)).toBeUndefined()
    expect(() =>
      core.ensurePlatformIdentity({
        connectionId: alpha.id,
        platformUserId: SELF_PLACEHOLDER_PLATFORM_USER_ID,
        observedAt: 100,
      }),
    ).toThrow('reserved')

    // A reported account takes over as the channel's own member; the placeholder keeps reading as self.
    core.reportConnectionAccount({
      connectionId: alpha.id,
      platformUserId: '10001',
      displayName: '小助手',
      observedAt: 100,
    })
    const account = core.ensureSelfChannelMember(alphaGroup.id)
    expect(account.id).not.toBe(placeholder.id)
    expect(account.displayName).toBe('小助手')
    expect(core.connectionAccountPlatformUserId(alpha.id)).toBe('10001')
    expect(core.describeChannelMember(alphaGroup.id, placeholder.id)).toEqual({ kind: 'self' })

    // A member the Adapter marks as itself reads as self; a plain later observation does not clear it.
    core.reportConnectionAccount({ connectionId: beta.id, platformUserId: '20002', observedAt: 100 })
    const marked = core.observeChannelMember({
      connectionId: beta.id,
      channelId: betaGroup.id,
      platformUserId: '20002',
      observedAt: 100,
      self: true,
    })
    core.observeChannelMember({
      connectionId: beta.id,
      channelId: betaGroup.id,
      platformUserId: '20002',
      observedAt: 101,
    })
    expect(core.describeChannelMember(betaGroup.id, marked.member.id)).toEqual({ kind: 'self' })
    expect(core.ensureSelfChannelMember(betaGroup.id).id).toBe(marked.member.id)

    // Beta's account seen in alpha's copy of the same group is a local account, linked to beta's channel.
    const betaInAlpha = core.observeChannelMember({
      connectionId: alpha.id,
      channelId: alphaGroup.id,
      platformUserId: '20002',
      observedAt: 100,
    })
    expect(core.describeChannelMember(alphaGroup.id, betaInAlpha.member.id)).toEqual({
      kind: 'local-account',
      connectionId: beta.id,
      channelId: betaGroup.id,
    })
    // The same id under another Adapter is unrelated, and an ordinary member stays a member.
    const lookalike = core.observeChannelMember({
      connectionId: other.id,
      channelId: otherGroup.id,
      platformUserId: '20002',
      observedAt: 100,
    })
    expect(core.describeChannelMember(otherGroup.id, lookalike.member.id)).toEqual({ kind: 'member' })

    // Switching accounts demotes the old account to a plain self member instead of keeping two accounts.
    core.reportConnectionAccount({ connectionId: alpha.id, platformUserId: '10003', observedAt: 200 })
    expect(core.connectionAccountPlatformUserId(alpha.id)).toBe('10003')
    expect(core.resolveChannelMemberIdentity(alpha.id, alphaGroup.id, account.id)).toMatchObject({ self: 'member' })
  })

  it('keeps Connection events owned, idempotent, paginated, and outside Channels', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `CONNECTION${++id}` })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const otherConnection = core.createConnection({ adapterKey: 'fixture-beta', config: {} })
    const actor = core.ensurePlatformIdentity({
      connectionId: connection.id,
      platformUserId: 'actor-alpha',
      displayName: '参与者甲',
      observedAt: 100,
    })
    const subject = core.ensurePlatformIdentity({
      connectionId: connection.id,
      platformUserId: 'subject-alpha',
      displayName: '参与者乙',
      observedAt: 100,
    })
    const foreignIdentity = core.ensurePlatformIdentity({
      connectionId: otherConnection.id,
      platformUserId: 'foreign',
      observedAt: 100,
    })
    const event: AdapterConnectionInboundEvent = {
      connectionId: connection.id,
      adapterKey: 'fixture-alpha',
      activityKey: 'account-signal',
      summary: '账号收到一条连接级活动。',
      actorIdentityId: actor.id,
      subjectIdentityId: subject.id,
      sourceTimestamp: 200,
      receivedAt: 300,
      dedupeKey: 'connection-event-1',
      facts: { count: 1 },
    }

    const first = core.appendConnectionInbound(event)
    expect(first).toMatchObject({ inserted: true, event: { summary: event.summary } })
    expect(core.appendConnectionInbound({ ...event, summary: '重复载荷不覆盖原事实。' })).toEqual({
      event: first.event,
      inserted: false,
    })
    core.appendConnectionInbound({
      ...event,
      actorIdentityId: undefined,
      subjectIdentityId: undefined,
      receivedAt: 300,
      dedupeKey: 'connection-event-2',
    })
    core.appendConnectionInbound({
      ...event,
      actorIdentityId: undefined,
      subjectIdentityId: undefined,
      receivedAt: 200,
      dedupeKey: 'connection-event-3',
    })

    const firstPage = core.listConnectionEvents(connection.id, { limit: 2 })
    expect(firstPage).toHaveLength(2)
    expect(firstPage[0]!.receivedAt).toBe(300)
    expect(firstPage[1]!.receivedAt).toBe(300)
    const secondPage = core.listConnectionEvents(connection.id, {
      limit: 2,
      before: { receivedAt: firstPage[1]!.receivedAt, id: firstPage[1]!.id },
    })
    expect(secondPage.map(({ dedupeKey }) => dedupeKey)).toEqual(['connection-event-3'])
    expect(core.listChannelsByConnection(connection.id)).toEqual([])
    expect(core.listConnectionEvents(otherConnection.id)).toEqual([])

    expect(() =>
      core.appendConnectionInbound({ ...event, adapterKey: 'fixture-beta', dedupeKey: 'wrong-owner' }),
    ).toThrow('does not own connection')
    expect(() =>
      core.appendConnectionInbound({ ...event, actorIdentityId: foreignIdentity.id, dedupeKey: 'wrong-identity' }),
    ).toThrow('does not belong to connection')
    expect(() => core.listConnectionEvents(ConnectionIdSchema.parse('con_missing'))).toThrow('Unknown connection')
  })

  it('creates an agent with a default internal Channel and lists only existing matching connections', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const otherConnection = core.createConnection({ adapterKey: 'qq-openclaw', config: { account: 'two' } })

    expect(core.listConnections()).toEqual([connection, otherConnection])
    expect(core.listConnectionsByAdapter('fixture-alpha')).toEqual([connection])

    const commit = core.createAgentWithChannel(
      { displayName: '小奈', persona: '', model: { provider: 'deepseek', model: 'v4' } },
      { connectionId: connection.id, kind: 'internal', triggerPolicy: 'always' },
    )

    expect(commit.channel).toMatchObject({
      connectionId: connection.id,
      platformChannelId: `internal-${commit.definition.id}`,
      kind: 'internal',
      autoCreatedForAgentId: commit.definition.id,
    })
    expect(core.getChannel(commit.channel.id)).toEqual(commit.channel)
    expect(core.getChannelByPlatformId(connection.id, commit.channel.platformChannelId)).toEqual(commit.channel)
    expect(core.listChannelsByConnection(connection.id)).toEqual([commit.channel])
    expect(core.listBindings(commit.channel.id)).toEqual([commit.binding])
  })

  it('removes a channel from active state while preserving its durable facts', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `DEL${++id}` })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const agent = core.createAgent({
      displayName: '测试智能体',
      persona: '',
      model: { provider: 'test', model: 'model' },
    })
    const channel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'delete-channel',
      kind: 'internal',
    })
    core.createBinding({ channelId: channel.id, agentId: agent.definition.id, triggerPolicy: 'always' })
    const event = core.appendInbound({
      connectionId: connection.id,
      channelId: channel.id,
      adapterKey: 'fixture-alpha',
      kind: 'message-created',
      parts: [{ type: 'text', text: '保留事实' }],
      platformTimestamp: 100,
      receivedAt: 100,
      dedupeKey: 'delete-channel-event',
    }).event

    core.deleteChannel(channel.id)

    expect(repository.getChannel(channel.id)).toBeUndefined()
    expect(repository.getBinding(channel.id)).toBeUndefined()
    expect(repository.getChannelEvent(event.id)).toEqual(event)
  })

  it('rejects invalid inputs and unknown domain references before committing', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })

    expect(() =>
      core.createAgent({ displayName: ' ', persona: '', model: { provider: 'deepseek', model: 'v4' } }),
    ).toThrow()
    expect(() => core.createConnection({ adapterKey: 'Not valid', config: {} })).toThrow()
    expect(() =>
      core.createConnection({ adapterKey: 'fixture-alpha', config: {}, credentialRefs: { token: ' ' } }),
    ).toThrow()
    expect(() =>
      core.createAgentWithChannel(
        { displayName: '小奈', persona: '', model: { provider: 'deepseek', model: 'v4' } },
        { connectionId: ConnectionIdSchema.parse('con_missing'), kind: 'internal', triggerPolicy: 'always' },
      ),
    ).toThrow('Unknown connection')
    expect(() =>
      core.createChannel({
        connectionId: ConnectionIdSchema.parse('con_missing'),
        platformChannelId: 'main',
        kind: 'group',
      }),
    ).toThrow('Unknown connection')
    expect(() =>
      core.ensureChannel({
        connectionId: ConnectionIdSchema.parse('con_missing'),
        platformChannelId: 'main',
        kind: 'group',
        observedAt: 100,
      }),
    ).toThrow('Unknown connection')
    expect(() => core.updateChannelDisplayName(ChannelIdSchema.parse('chn_missing'), '新名称')).toThrow(
      'Unknown channel',
    )
    expect(() => core.updateChannelDisplayName(ChannelIdSchema.parse('chn_missing'), ' ')).toThrow()

    const agent = core.createAgent({ displayName: '小奈', persona: '', model: { provider: 'deepseek', model: 'v4' } })
    expect(() => core.reviseAgent(AgentIdSchema.parse('agt_missing'), agent.revision.id, agent.revision)).toThrow(
      'Unknown agent',
    )
    expect(() =>
      core.createBinding({
        channelId: ChannelIdSchema.parse('chn_missing'),
        agentId: agent.definition.id,
        triggerPolicy: 'always',
      }),
    ).toThrow('Unknown channel')
    expect(() =>
      core.replaceBinding({
        channelId: ChannelIdSchema.parse('chn_missing'),
        agentId: agent.definition.id,
        triggerPolicy: 'always',
      }),
    ).toThrow('Unknown channel')
    expect(() =>
      core.createBinding({
        channelId: ChannelIdSchema.parse('chn_missing'),
        agentId: AgentIdSchema.parse('agt_missing'),
        triggerPolicy: 'always',
      }),
    ).toThrow('Unknown channel')
  })

  it('validates binding replacement, member ownership, and inbound asset occurrences', () => {
    const repository = new MemoryRepository()
    let id = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `ID${++id}` })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const otherConnection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const channel = core.createChannel({ connectionId: connection.id, platformChannelId: 'main', kind: 'group' })
    const otherChannel = core.createChannel({
      connectionId: otherConnection.id,
      platformChannelId: 'other',
      kind: 'group',
    })
    const agent = core.createAgent({ displayName: '小奈', persona: '', model: { provider: 'deepseek', model: 'v4' } })
    const replacement = core.createAgent({
      displayName: '小新',
      persona: '',
      model: { provider: 'deepseek', model: 'v4' },
    })
    const member = core.observeChannelMember({
      connectionId: connection.id,
      channelId: channel.id,
      platformUserId: 'member-1',
      displayName: '成员',
      observedAt: 100,
    })

    core.createBinding({ channelId: channel.id, agentId: agent.definition.id, triggerPolicy: 'always' })
    expect(() =>
      core.createBinding({ channelId: channel.id, agentId: replacement.definition.id, triggerPolicy: 'always' }),
    ).toThrow('already bound')
    expect(() =>
      core.replaceBinding({
        channelId: otherChannel.id,
        agentId: AgentIdSchema.parse('agt_missing'),
        triggerPolicy: 'always',
      }),
    ).toThrow('Unknown agent')
    expect(
      core.replaceBinding({ channelId: channel.id, agentId: replacement.definition.id, triggerPolicy: 'command' }),
    ).toMatchObject({
      agentId: replacement.definition.id,
      triggerPolicy: 'command',
    })
    expect(core.resolveChannelMemberIdentity(connection.id, otherChannel.id, member.member.id)).toBeUndefined()
    expect(
      core.resolveChannelMemberIdentity(connection.id, channel.id, ChannelMemberIdSchema.parse('mbr_missing')),
    ).toBeUndefined()

    const assetId = AssetIdSchema.parse('ast_image1')
    const event: AdapterChannelInboundEvent = {
      connectionId: connection.id,
      channelId: channel.id,
      adapterKey: 'fixture-alpha',
      platformMessageId: 'platform-asset',
      kind: 'message-created',
      senderMemberId: member.member.id,
      parts: [
        { type: 'text', text: '图片' },
        { type: 'image', assetId },
      ],
      platformTimestamp: 100,
      receivedAt: 101,
      dedupeKey: 'asset-event',
      assetOccurrences: [{ partIndex: 1, assetId }],
    }
    expect(core.appendInbound(event)).toMatchObject({ inserted: true })
    const previewId = AssetIdSchema.parse('ast_preview1')
    expect(
      core.appendInbound({
        connectionId: connection.id,
        channelId: channel.id,
        adapterKey: 'fixture-alpha',
        kind: 'message-created',
        senderMemberId: member.member.id,
        parts: [
          {
            type: 'rich',
            adapterKey: 'fixture-alpha',
            kind: 'card',
            summary: '分享摘要',
            title: '分享标题',
            previewAssetId: previewId,
          },
        ],
        platformTimestamp: 100,
        receivedAt: 102,
        dedupeKey: 'rich-event',
        assetOccurrences: [{ partIndex: 0, assetId: previewId }],
      }),
    ).toMatchObject({ inserted: true })
    expect([...repository.events.values()].at(-1)).toMatchObject({
      searchText: '分享摘要\n分享标题',
    })
    expect(core.resolvePlatformMessage(connection.id, channel.id, 'platform-asset')).toMatchObject({
      authoredByAgent: false,
    })
    expect(
      core.resolveLogicalMessagePlatformId(
        connection.id,
        channel.id,
        [...repository.events.values()][0]!.logicalMessageId,
      ),
    ).toBe('platform-asset')
    expect(() =>
      core.appendInbound({ ...event, dedupeKey: 'bad-occurrence', assetOccurrences: [{ partIndex: 0, assetId }] }),
    ).toThrow('does not match message part')
    expect(() =>
      core.appendInbound({
        ...event,
        dedupeKey: 'wrong-sender',
        senderMemberId: ChannelMemberIdSchema.parse('mbr_other'),
      }),
    ).toThrow('does not belong to channel')
    expect(() => core.appendInbound({ ...event, dedupeKey: 'wrong-adapter', adapterKey: 'qq-openclaw' })).toThrow(
      'does not own connection',
    )
    expect(() => core.appendInbound({ ...event, dedupeKey: 'wrong-channel', channelId: otherChannel.id })).toThrow(
      'does not belong to connection',
    )
  })

  it('covers canonical JSON arrays and validates clock and capability boundaries', () => {
    expect(canonicalJson({ z: [true, null, 2], a: 'x' })).toBe('{"a":"x","z":[true,null,2]}')
    expect(parseAgentCapabilityGrants({ subagents: true })).toEqual({
      ...deniedCapabilities,
      subagents: true,
      scheduledTasks: true,
      codeRun: false,
      commandNetwork: true,
      commandAccounts: [],
      communityFeedbackAuto: false,
      voiceTranscription: false,
      communityDocs: true,
      extensionAutonomy: 'manual',
      extensionRequesters: 'everyone',
      extensionConfigRequesters: 'admins',
    })

    const repository = new MemoryRepository()
    const invalidClock = new CoreService(repository, { now: () => -1, nextUlid: () => 'ID' })
    expect(() =>
      invalidClock.createAgent({ displayName: '小奈', persona: '', model: { provider: 'p', model: 'm' } }),
    ).toThrow('Clock must return')
    const invalidId = new CoreService(repository, { now: () => 100, nextUlid: () => '' })
    expect(() =>
      invalidId.createAgent({ displayName: '小奈', persona: '', model: { provider: 'p', model: 'm' } }),
    ).toThrow()
  })
})

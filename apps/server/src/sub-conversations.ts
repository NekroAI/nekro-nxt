import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CONTEXT_WINDOW_EXCEEDED_CODE, ReasoningEffortId, type LlmFailure } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { SubagentRunEndInfo } from '@deepseek-ai/dsh-subagent'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import {
  SubConversationIdSchema,
  type AgentId,
  type AuthoringTaskId,
  type ChannelId,
  type EpisodeId,
  type SubConversation,
  type SubConversationId,
  type SubConversationRetention,
} from '@nekro-nxt/contracts'
import type { SubConversationRecord } from '@nekro-nxt/storage-sqlite'
import { readdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { monotonicFactory } from 'ulid'
import {
  CONVERSATION_SCRIPT_PROVIDER,
  type ConversationScript,
  type ConversationScriptModel,
} from './sub-conversation-script.js'

export interface SubConversationStore {
  insertSubConversation(record: SubConversationRecord): void
  getSubConversation(id: SubConversationId): SubConversationRecord | undefined
  getSubConversationBySession(dshSessionId: string): SubConversationRecord | undefined
  listSubConversations(filter: {
    readonly channelId?: ChannelId
    readonly episodeId?: EpisodeId
    readonly status?: SubConversation['status']
  }): readonly SubConversationRecord[]
  listSubConversationsClosedBefore(before: number): readonly SubConversationRecord[]
  closeSubConversation(input: {
    readonly id: SubConversationId
    readonly closeReason: NonNullable<SubConversation['closeReason']>
    readonly summary?: string
    readonly closedAt: number
  }): SubConversationRecord | undefined
  touchSubConversation(input: { readonly id: SubConversationId; readonly at: number }): void
  deleteSubConversation(id: SubConversationId): void
}

/** The channel conversation a parent session belongs to. */
export interface SubConversationOwner {
  readonly channelId: ChannelId
  readonly episodeId: EpisodeId
  readonly agentId: AgentId
}

export interface SubConversationManagerOptions {
  readonly context: Context
  readonly scripts: ConversationScriptModel
  readonly store: SubConversationStore
  /** Where DSH keeps session logs; ended sub-conversations are removed from it. */
  readonly sessionsRoot: string
  readonly removeAcpLog?: (id: SubConversationId) => void
  /** The channel conversation of a live root session; undefined for anything else. */
  readonly ownerOf: (parentSessionId: string) => SubConversationOwner | undefined
  readonly retention: () => SubConversationRetention
  readonly changed: () => void
  readonly now?: () => number
}

const RETENTION_MS: Readonly<Record<SubConversationRetention, number | undefined>> = {
  '1d': 86_400_000,
  '3d': 3 * 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
  never: undefined,
}

const SUMMARY_MAX = 4000
/** Activity is written at most this often per sub-conversation; the list only tells minutes apart. */
const ACTIVITY_WRITE_MS = 60_000
/** DSH session ids of sub-conversations, see `#record`. */
const SESSION_PREFIX = 'nxt-cnv_'

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text)

/**
 * The conclusion of a model-driven sub-conversation that stopped on its own: why, and its last reply as how far it
 * got.
 */
const failureConclusion = (
  stopReason: 'error' | 'aborted',
  failure: LlmFailure | undefined,
  lastReply: string | undefined,
): string => {
  const reason =
    stopReason === 'aborted'
      ? '子对话被中断，没有做完。'
      : failure?.code === CONTEXT_WINDOW_EXCEEDED_CODE
        ? '子对话的上下文超出了模型上限，没能继续。'
        : `子对话出错停止了${failure === undefined ? '。' : `：${clip(failure.message.trim(), 300)}`}`
  return lastReply === undefined
    ? `${reason}\n它还没有回复过。`
    : `${reason}\n停止前最后的回复：${clip(lastReply, 1000)}`
}

const replyText = (blocks: SubagentRunEndInfo['lastAssistantMessage']): string | undefined => {
  const text = (blocks ?? [])
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim()
  return text === '' ? undefined : text
}

export class SubConversationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SubConversationError'
  }
}

/**
 * Sub-conversations: conversations of their own under a channel's conversation (docs/NekroNxt界面交互模型.md §5.6).
 * Each is a direct DSH child session of the channel's root session, so DSH owns running, messaging and releasing
 * it; this records what it is for, who opened it and how it ended, and removes ended ones after the retention time.
 */
const agentOptionsOf = (model: NonNullable<SubConversationRecord['model']>) => ({
  provider: model.provider,
  model: model.model,
  ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(model.reasoningEffort) }),
})

export class SubConversationManager {
  readonly #options: SubConversationManagerOptions
  readonly #nextId = monotonicFactory()
  /** Model-driven ones whose agent ended them; released once their own turn is over. */
  readonly #releasing = new Set<string>()
  /** When activity was last written, by DSH session id. */
  readonly #activityWritten = new Map<string, number>()
  /** The failure that ended a sub-conversation's latest turn, by DSH session id, until a later turn ends otherwise. */
  readonly #turnFailures = new Map<string, LlmFailure>()
  readonly #stopObserving: () => void
  #disposed = false

  constructor(options: SubConversationManagerOptions) {
    this.#options = options
    const stopEvents = options.context.on('session/event', (session, event) => {
      this.#observeEvent(String(session.id), event)
    })
    const stopEnds = options.context.on('subagent/end', (info) => {
      this.#observeEnd(info)
    })
    this.#stopObserving = () => {
      stopEvents()
      stopEnds()
    }
  }

  /**
   * Stops following sub-conversations before the host shuts down. Shutdown stops running ones too, and those stay
   * open so DSH resumes them after the restart.
   */
  dispose(): void {
    this.#disposed = true
    this.#stopObserving()
  }

  #observeEvent(dshSessionId: string, event: SessionEvent): void {
    if (this.#disposed || !dshSessionId.startsWith(SESSION_PREFIX)) return
    try {
      if (event.type === 'turn/end') {
        if (event.data.reason.kind === 'error') this.#turnFailures.set(dshSessionId, event.data.reason.error)
        else this.#turnFailures.delete(dshSessionId)
      }
      const now = this.#now()
      const written = this.#activityWritten.get(dshSessionId)
      if (written !== undefined && now - written < ACTIVITY_WRITE_MS) return
      const record = this.#options.store.getSubConversationBySession(dshSessionId)
      if (record?.status !== 'open') return
      this.#activityWritten.set(dshSessionId, now)
      this.#options.store.touchSubConversation({ id: record.id, at: now })
      this.#options.changed()
    } catch (error) {
      console.error(`[nekro-nxt] 记录子对话 ${dshSessionId} 的活动失败：`, error)
    }
  }

  /**
   * A model-driven sub-conversation that failed or was interrupted ends there with what it got to, instead of
   * staying open with nobody driving it. One that finished its turn stays open for the channel conversation to follow
   * up. Ones the agent, an administrator or the channel conversation ended are already closed when DSH stops them.
   */
  #observeEnd(info: SubagentRunEndInfo): void {
    const dshSessionId = String(info.id)
    const failure = this.#turnFailures.get(dshSessionId)
    this.#turnFailures.delete(dshSessionId)
    if (this.#disposed || (info.stopReason !== 'error' && info.stopReason !== 'aborted')) return
    try {
      const record = this.#options.store.getSubConversationBySession(dshSessionId)
      if (record?.driver !== 'model' || record.status !== 'open') return
      this.#close(record, 'failed', failureConclusion(info.stopReason, failure, replyText(info.lastAssistantMessage)))
    } catch (error) {
      console.error(`[nekro-nxt] 结束失败的子对话 ${dshSessionId} 失败：`, error)
    }
  }

  #now(): number {
    return (this.#options.now ?? Date.now)()
  }

  #owner(parent: Agent): SubConversationOwner {
    const owner = this.#options.ownerOf(parent.id)
    if (owner === undefined) throw new SubConversationError('只有频道对话可以开子对话。')
    return owner
  }

  #record(input: {
    readonly parent: Agent
    readonly title: string
    readonly openedBy: SubConversation['openedBy']
    readonly driver: SubConversation['driver']
    readonly authoringTaskId?: AuthoringTaskId
    readonly model?: NonNullable<SubConversationRecord['model']>
  }): SubConversationRecord {
    const owner = this.#owner(input.parent)
    const id = SubConversationIdSchema.parse(`cnv_${this.#nextId()}`)
    const record: SubConversationRecord = {
      id,
      ...owner,
      dshSessionId: `nxt-${id}`,
      parentDshSessionId: input.parent.id,
      title: input.title.trim().slice(0, 200) || '子对话',
      openedBy: input.openedBy,
      driver: input.driver,
      status: 'open',
      ...(input.authoringTaskId === undefined ? {} : { authoringTaskId: input.authoringTaskId }),
      ...(input.model === undefined ? {} : { model: input.model }),
      createdAt: this.#now(),
    }
    this.#options.store.insertSubConversation(record)
    this.#options.changed()
    return record
  }

  #close(
    record: SubConversationRecord,
    closeReason: NonNullable<SubConversation['closeReason']>,
    summary?: string,
  ): SubConversationRecord {
    const closed = this.#options.store.closeSubConversation({
      id: record.id,
      closeReason,
      ...(summary === undefined || summary.trim() === '' ? {} : { summary: summary.trim().slice(0, SUMMARY_MAX) }),
      closedAt: this.#now(),
    })
    this.#activityWritten.delete(record.dshSessionId)
    if (closed !== undefined) this.#options.changed()
    return closed ?? this.#options.store.getSubConversation(record.id) ?? record
  }

  /**
   * Opens a sub-conversation a model talks in; what it replies is delivered to `parent`. Without `model` it inherits
   * the parent's route, and `inheritedModel` is only what the record shows for it.
   */
  async open(input: {
    readonly parent: Agent
    readonly title: string
    readonly task: string
    readonly model?: NonNullable<SubConversationRecord['model']>
    readonly inheritedModel?: NonNullable<SubConversationRecord['model']>
  }): Promise<SubConversationRecord> {
    const shown = input.model ?? input.inheritedModel
    const record = this.#record({
      parent: input.parent,
      title: input.title,
      openedBy: 'agent',
      driver: 'model',
      ...(shown === undefined ? {} : { model: shown }),
    })
    try {
      await this.#options.context.subagents.startActivation({
        provider: 'spawn',
        label: record.title,
        childId: SessionId(record.dshSessionId),
        request: {
          prompt: [{ type: 'text', text: input.task }],
          // The tools it may use and its output limit come from the Host's child composition (agentPresets).
          parent: input.parent,
          // DSH keeps the chosen route in the child's log, so a cold resume talks in the same model.
          ...(input.model === undefined ? {} : { agentOptions: agentOptionsOf(input.model) }),
        },
        signal: new AbortController().signal,
        delivery: 'parent',
      })
    } catch (error) {
      this.#close(record, 'failed', error instanceof Error ? error.message : String(error))
      throw error
    }
    return record
  }

  /**
   * Runs `calls` in a sub-conversation of `parent` played by the conversation script model, and returns each call's
   * outcome by call id. The calls go through the normal tool pipeline inside turns of the sub-conversation's log.
   */
  async runScript(input: {
    readonly parent: Agent
    readonly title: string
    readonly calls: ConversationScript['calls']
    readonly closing: string
    readonly authoringTaskId?: AuthoringTaskId
  }): Promise<{
    readonly conversation: SubConversationRecord
    readonly results: ReadonlyMap<string, Readonly<ToolExecutionResult>>
  }> {
    const record = this.#record({
      parent: input.parent,
      title: input.title,
      openedBy: 'host',
      driver: 'script',
      ...(input.authoringTaskId === undefined ? {} : { authoringTaskId: input.authoringTaskId }),
    })
    const results = new Map<string, Readonly<ToolExecutionResult>>()
    const stopObserving = this.#options.context.on('tools/result', (execution, result) => {
      if (execution.agent?.id === record.dshSessionId) results.set(String(execution.callId), result)
    })
    const unload = this.#options.scripts.load(record.dshSessionId, { calls: input.calls, closing: input.closing })
    try {
      const activation = await this.#options.context.subagents.startActivation({
        provider: 'spawn',
        label: record.title,
        childId: SessionId(record.dshSessionId),
        request: {
          prompt: [{ type: 'text', text: input.title }],
          parent: input.parent,
          agentOptions: { provider: CONVERSATION_SCRIPT_PROVIDER, model: record.dshSessionId },
        },
        signal: new AbortController().signal,
        delivery: 'caller',
      })
      await activation.result
      // Only the scripted calls count: a run_code call also reports each tool call made inside it.
      const outcomes = input.calls.map((call) => results.get(call.id))
      const failed = outcomes.find((result) => result?.isError === true)
      const conversation = this.#close(
        record,
        outcomes.every((result) => result?.isError === false) ? 'completed' : 'failed',
        failed?.isError === true ? failed.error.message : input.closing,
      )
      return { conversation, results }
    } catch (error) {
      this.#close(record, 'failed', error instanceof Error ? error.message : String(error))
      throw error
    } finally {
      stopObserving()
      unload()
    }
  }

  /** Delivers `text` between a channel conversation and one of its own sub-conversations, either way. */
  async send(input: {
    readonly sender: Agent
    readonly conversationId: SubConversationId
    readonly text: string
  }): Promise<void> {
    const record = this.#options.store.getSubConversation(input.conversationId)
    const parentToChild = record?.parentDshSessionId === input.sender.id
    const childToParent = record?.dshSessionId === input.sender.id
    if (!record || (!parentToChild && !childToParent)) throw new SubConversationError('没有找到这个子对话。')
    if (record.status !== 'open') throw new SubConversationError('这个子对话已经结束，不能再发消息。')
    if (record.driver !== 'model') throw new SubConversationError('这个子对话由 NekroNXT 按固定步骤进行，不接收消息。')
    await this.#options.context.subagents.sendMessage(
      input.sender,
      SessionId(parentToChild ? record.dshSessionId : record.parentDshSessionId),
      [{ type: 'text', text: input.text }],
      { signal: new AbortController().signal },
    )
  }

  /**
   * The agent ends a sub-conversation: the channel conversation ends one of its own, or a sub-conversation ends
   * itself. A sub-conversation that ends itself is released after its current turn.
   */
  async closeByAgent(input: {
    readonly caller: Agent
    readonly conversationId?: SubConversationId
    readonly summary?: string
  }): Promise<SubConversationRecord> {
    const record =
      input.conversationId === undefined
        ? this.#options.store.getSubConversationBySession(input.caller.id)
        : this.#options.store.getSubConversation(input.conversationId)
    const isParent = record?.parentDshSessionId === input.caller.id
    const isSelf = record?.dshSessionId === input.caller.id
    if (!record || (!isParent && !isSelf)) throw new SubConversationError('没有找到这个子对话。')
    if (record.status !== 'open') return record
    const closed = this.#close(record, 'closed-by-agent', input.summary)
    if (isParent) await this.#release(record)
    else this.#releaseAfterTurn(input.caller, record)
    return closed
  }

  /** An administrator ends a sub-conversation from its page. */
  async closeByAdmin(id: SubConversationId): Promise<SubConversationRecord> {
    const record = this.#options.store.getSubConversation(id)
    if (!record) throw new SubConversationError('没有找到这个子对话。')
    if (record.status !== 'open') return record
    if (record.parentDshSessionId.startsWith('acp-'))
      throw new SubConversationError('Antigravity 暂不支持单独结束子对话。')
    const closed = this.#close(record, 'closed-by-admin')
    await this.#release(record)
    return closed
  }

  /** The channel conversation ended (cleared, rolled over, stopped); its sub-conversations end with it. */
  closeForEpisode(episodeId: EpisodeId): void {
    for (const record of this.#options.store.listSubConversations({ episodeId, status: 'open' })) {
      this.#close(record, 'conversation-ended')
    }
  }

  /**
   * Scripted ones still marked open after a restart were cut off mid-run; nothing can resume them. Native Antigravity children are scoped to the old peer.
   * DSH model-driven ones stay open: DSH resumes them when a message arrives.
   */
  closeInterrupted(): void {
    for (const record of this.#options.store.listSubConversations({ status: 'open' })) {
      if (record.parentDshSessionId.startsWith('acp-')) this.#close(record, 'conversation-ended')
      else if (record.driver === 'script') this.#close(record, 'failed', 'NekroNXT 重启时这个子对话还没有完成。')
    }
  }

  /**
   * Removes an ended sub-conversation and its log. The agent may remove the ones it opened; an administrator any.
   */
  async delete(id: SubConversationId, by: { readonly agent: Agent } | 'admin'): Promise<void> {
    const record = this.#options.store.getSubConversation(id)
    if (!record) throw new SubConversationError('没有找到这个子对话。')
    if (by !== 'admin' && (record.parentDshSessionId !== by.agent.id || record.openedBy !== 'agent')) {
      throw new SubConversationError('只能销毁自己开的子对话。')
    }
    if (record.status !== 'closed') throw new SubConversationError('子对话结束后才能销毁。')
    await this.#removeLog(record)
    this.#options.store.deleteSubConversation(id)
    this.#options.changed()
  }

  /** Removes ended sub-conversations older than the retention setting. */
  async sweep(): Promise<number> {
    const keepMs = RETENTION_MS[this.#options.retention()]
    if (keepMs === undefined) return 0
    let removed = 0
    for (const record of this.#options.store.listSubConversationsClosedBefore(this.#now() - keepMs)) {
      try {
        await this.#removeLog(record)
        this.#options.store.deleteSubConversation(record.id)
        removed += 1
      } catch (error) {
        console.error(`[nekro-nxt] 清理子对话 ${record.id} 失败：`, error)
      }
    }
    if (removed > 0) this.#options.changed()
    return removed
  }

  async #release(record: SubConversationRecord): Promise<void> {
    const parent = this.#options.context.agents.get(SessionId(record.parentDshSessionId))
    if (parent === undefined) return
    await this.#options.context.subagents.drainChildren(parent, [SessionId(record.dshSessionId)])
  }

  #releaseAfterTurn(child: Agent, record: SubConversationRecord): void {
    if (this.#releasing.has(record.dshSessionId)) return
    this.#releasing.add(record.dshSessionId)
    void child
      .whenIdle()
      .then(() => this.#release(record))
      .catch((error: unknown) => console.error(`[nekro-nxt] 释放子对话 ${record.id} 失败：`, error))
      .finally(() => this.#releasing.delete(record.dshSessionId))
  }

  /** DSH has no delete; the session directory of an ended, unloaded sub-conversation is removed directly. */
  async #removeLog(record: SubConversationRecord): Promise<void> {
    if (record.parentDshSessionId.startsWith('acp-')) return this.#options.removeAcpLog?.(record.id)
    if (this.#options.context.agents.get(SessionId(record.dshSessionId)) !== undefined) {
      throw new SubConversationError('这个子对话还在运行，稍后再销毁。')
    }
    let projects: string[]
    try {
      projects = await readdir(this.#options.sessionsRoot)
    } catch {
      return
    }
    for (const project of projects) {
      const directory = path.join(this.#options.sessionsRoot, project, record.dshSessionId)
      await rm(directory, { recursive: true, force: true })
    }
  }
}

/** Keeps sub-conversations in memory, for hosts started without the product database (tests, tools). */
export const memorySubConversationStore = (): SubConversationStore => {
  const records = new Map<string, SubConversationRecord>()
  const newestFirst = (a: SubConversationRecord, b: SubConversationRecord) => b.createdAt - a.createdAt
  return {
    insertSubConversation: (record) => {
      records.set(record.id, record)
    },
    getSubConversation: (id) => records.get(id),
    getSubConversationBySession: (dshSessionId) =>
      [...records.values()].find((record) => record.dshSessionId === dshSessionId),
    listSubConversations: (filter) =>
      [...records.values()]
        .filter(
          (record) =>
            (filter.channelId === undefined || record.channelId === filter.channelId) &&
            (filter.episodeId === undefined || record.episodeId === filter.episodeId) &&
            (filter.status === undefined || record.status === filter.status),
        )
        .sort(newestFirst),
    listSubConversationsClosedBefore: (before) =>
      [...records.values()]
        .filter((record) => record.status === 'closed' && (record.closedAt ?? Infinity) < before)
        .sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0)),
    closeSubConversation: (input) => {
      const record = records.get(input.id)
      if (record?.status !== 'open') return undefined
      const closed: SubConversationRecord = {
        ...record,
        status: 'closed',
        closeReason: input.closeReason,
        closedAt: input.closedAt,
        ...(input.summary === undefined ? {} : { summary: input.summary }),
      }
      records.set(input.id, closed)
      return closed
    },
    touchSubConversation: (input) => {
      const record = records.get(input.id)
      if (record?.status === 'open') records.set(input.id, { ...record, lastActivityAt: input.at })
    },
    deleteSubConversation: (id) => {
      records.delete(id)
    },
  }
}

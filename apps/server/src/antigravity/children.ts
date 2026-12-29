import { randomUUID } from 'node:crypto'
import type { SessionUpdate } from '@agentclientprotocol/sdk'
import type { AgentSessionDriver } from '@nekro-nxt/channel-runtime'
import {
  ANTIGRAVITY_ENGINE,
  SubConversationIdSchema,
  type AntigravityChildActivity,
  type SubConversationId,
} from '@nekro-nxt/contracts'
import type { AcpJournal, SqliteCoreRepository } from '@nekro-nxt/storage-sqlite'
import { z } from 'zod'
import type { ChildHook } from './child-hooks.js'
import type { AcpPort } from './tools.js'

type Owner = Parameters<AgentSessionDriver['createSession']>[0]
type Child = { id: SubConversationId; activity: AntigravityChildActivity; recorded: Set<string> }
const spec = z.object({ Role: z.string().optional(), Prompt: z.string().optional() })
const delegation = z.union([
  z.object({ Subagents: z.array(spec).min(1) }).transform((v) => v.Subagents),
  spec.transform((v) => [v]),
])
type Spec = z.output<typeof spec>
function specs(raw: unknown) {
  return delegation.safeParse(raw).data ?? []
}

// ACP reports completion of invoke_subagent when it has dispatched the work.
// Only the native child's own Stop can confirm that the work itself has ended.
export class AcpChildren {
  private readonly calls = new Map<string, Spec[]>()
  private readonly active = new Map<string, Child>()
  private readonly starts = new Map<string, string>()
  private readonly seen = new Set<string>()
  private readonly enabled: boolean
  private readonly webSearch: boolean
  private closed = false
  constructor(
    private readonly owner: Owner,
    private readonly remote: string,
    private readonly repo: SqliteCoreRepository,
    private readonly journal: AcpJournal,
    private readonly port: AcpPort,
  ) {
    const capabilities = repo.getAgentRevision(owner.agentRevisionId)?.capabilities
    this.enabled = !!capabilities?.subagents
    this.webSearch = !!capabilities?.webSearch
  }
  private safe(value: string, limit = 4000) {
    return (this.port.secrets?.redact(value) ?? value).trim().slice(0, limit)
  }
  observe(update: SessionUpdate) {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    if (update.name !== 'invoke_subagent') return
    if (update.status === 'failed') this.calls.delete(update.toolCallId)
    else if (this.enabled && update.status !== 'completed' && this.calls.size < 32) {
      const requests = specs(update.rawInput)
      if (requests.length) this.calls.set(update.toolCallId, requests)
    }
    return this.safe(
      specs(update.rawInput)
        .map((s) => s.Role)
        .filter(Boolean)
        .join('、'),
      200,
    )
  }
  private register(event: ChildHook) {
    const call = event.toolCall
    if (!call) return
    const tasks = this.calls.get(call.id) ?? specs(call.args)
    this.calls.delete(call.id)
    if (event.error || typeof event.result !== 'string') return
    // agy 1.6.5 returns prose containing JSON objects. Never follow its log or workspace paths.
    const ids = [...event.result.matchAll(/"conversationId"\s*:\s*"([a-zA-Z0-9_-]{1,160})"/g)]
    for (const [index, match] of ids.entries()) {
      const remote = match[1]
      if (!remote || remote === this.remote || this.seen.has(remote) || index >= tasks.length) continue
      if (this.seen.size >= 512) this.seen.delete(this.seen.values().next().value!)
      if (this.active.has(remote)) continue
      const task = tasks[index]!
      const id = SubConversationIdSchema.parse('cnv_' + randomUUID().replaceAll('-', ''))
      const { channelId, agentId, episodeId } = this.owner
      const model = this.starts.get(remote)
      const child: Child = {
        id,
        recorded: new Set(),
        activity: { task: this.safe(task.Prompt ?? ''), events: [], ...(model ? { model } : {}) },
      }
      this.repo.insertSubConversation({
        id,
        channelId,
        agentId,
        episodeId,
        dshSessionId: 'acp-' + id,
        parentDshSessionId: 'acp-' + episodeId,
        title: this.safe(task.Role ?? '', 200) || 'Antigravity 子对话',
        openedBy: 'agent',
        driver: 'model',
        status: 'open',
        ...(model ? { model: { provider: ANTIGRAVITY_ENGINE, model } } : {}),
        createdAt: Date.now(),
      })
      this.active.set(remote, child)
      this.seen.add(remote)
      this.starts.delete(remote)
      this.save(child)
    }
  }
  private save(child: Child) {
    this.journal.saveChild(child.id, this.owner.episodeId, child.activity)
    this.port.childrenChanged?.()
  }
  private log(child: Child, kind: AntigravityChildActivity['events'][number]['kind'], value: string) {
    const at = Date.now()
    child.activity.events.push({ kind, text: this.safe(value), at })
    if (child.activity.events.length > 40) child.activity.events.shift()
    this.repo.touchSubConversation({ id: child.id, at })
    this.save(child)
  }
  hook(event: ChildHook) {
    if (this.closed || event.rootConversationId !== this.remote) return false
    if (event.hookEventName === 'PreToolUse' && !event.toolCall) return false
    const { conversationId: id, hookEventName: kind, toolCall: call } = event
    const args = call?.args
    if (id === this.remote) {
      if (kind === 'PreToolUse' && call?.name === 'search_web') return this.webSearch
      if (call?.name === 'invoke_subagent') {
        if (!this.enabled) return false
        if (kind === 'PostToolUse') this.register(event)
      }
      if (call?.name === 'define_subagent') return false
      if (call?.name === 'send_message') {
        const target = args?.['Recipient']
        const child = typeof target === 'string' ? this.active.get(target) : undefined
        if (!child) return false
        if (kind === 'PostToolUse' && !event.error && typeof args?.['Message'] === 'string')
          this.log(child, 'instruction', args['Message'])
      }
      return true
    }
    if (!this.enabled) return false
    const child = this.active.get(id)
    if (kind === 'SessionStart' && event.modelName) {
      const model = this.safe(event.modelName, 160)
      if (child) {
        child.activity.model = model
        this.repo.touchSubConversation({ id: child.id, at: Date.now(), model: { provider: ANTIGRAVITY_ENGINE, model } })
        this.save(child)
      } else if (this.starts.size < 32) this.starts.set(id, model)
      return true
    }
    if (!child) return false
    // No inherited channel sends, shell, nested delegation, or MCP writes in an analysis worker.
    const toParent = call?.name === 'send_message' && args?.['Recipient'] === this.remote
    if (kind === 'PreToolUse') return toParent
    if (kind === 'PostToolUse' && call) {
      if (child.recorded.has(call.id)) return true
      child.recorded.add(call.id)
      if (toParent && !event.error && typeof args?.['Message'] === 'string') this.log(child, 'report', args['Message'])
      else this.log(child, event.error ? 'failed' : 'tool', call.name)
    }
    if (
      kind === 'Stop' &&
      (event.fullyIdle === true ||
        event.error ||
        event.terminationReason === 'USER_CANCELED' ||
        event.terminationReason === 'ERROR')
    ) {
      const report = child.activity.events.findLast((e) => e.kind === 'report')?.text
      const cancelled = event.terminationReason === 'USER_CANCELED'
      const failed =
        !!event.error ||
        !['NO_TOOL_CALL', 'TERMINAL_STEP_TYPE', 'USER_CANCELED'].includes(event.terminationReason ?? '')
      this.repo.closeSubConversation({
        id: child.id,
        closedAt: Date.now(),
        closeReason: cancelled ? 'closed-by-agent' : failed ? 'failed' : report ? 'completed' : 'closed-by-agent',
        ...(report ? { summary: report } : {}),
      })
      this.active.delete(id)
      this.port.childrenChanged?.()
    }
    return true
  }
  get busy() {
    return this.active.size > 0
  }
  close() {
    this.closed = true
    for (const child of this.active.values()) {
      this.repo.closeSubConversation({ id: child.id, closedAt: Date.now(), closeReason: 'conversation-ended' })
    }
    if (this.active.size) this.port.childrenChanged?.()
    this.active.clear()
  }
}

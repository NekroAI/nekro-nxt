import type { ClientContext, NewSessionRequest, SessionNotification, StopReason } from '@agentclientprotocol/sdk'
import type { AgentSessionDriver, ChannelRuntime, SendMessageResult } from '@nekro-nxt/channel-runtime'
import type { AdmissionId, ChannelId, MessagePart } from '@nekro-nxt/contracts'
import { openBridge } from './bridge.js'
import type { TrialJournal } from './journal.js'
import { TrialProjection } from './projection.js'

type Admission = Parameters<AgentSessionDriver['admit']>[0]
type Opening = Parameters<AgentSessionDriver['createSession']>[0]
type Response = SendMessageResult['status'] | 'finished' | 'none'
export class TrialReplyError extends Error {}

type PromptResult = { stop: StopReason } | { error: Error }
type ActiveTurn = {
  id: AdmissionId
  result?: Promise<Response>
  abort: AbortController
  failed: Set<string>
  steering?: { id: AdmissionId; request: Promise<PromptResult> }
  accepting: boolean
  replyRequired: boolean
}
type Session = {
  owner: Opening
  remote: string
  bridge: Awaited<ReturnType<typeof openBridge>>
  pending: Admission[]
  notes: string[]
  projection: TrialProjection
  active?: ActiveTurn
  draining?: Promise<void>
  failed?: Error
  closed: boolean
}
export type Observation = (channelId: ChannelId, signal: AbortSignal) => Promise<string>
const plain = (parts: readonly MessagePart[]) => parts.map((p) => (p.type === 'text' ? p.text : '[非文本]')).join('')
export const persona =
  '你是观星社的记录员小星。成员只看得到你通过 nekro_nxt 服务发到频道的文字。每轮只发一条。调用 send_channel_message 时，把消息正文放在字符串参数 text 里。决定保持沉默时，调用不带参数的 finish_channel_turn。无需读取工具说明文件，也无需使用终端或网络。'

/** Only the synthetic harness owns this driver. The product Host never loads it. */
export class TrialDriver implements AgentSessionDriver {
  readonly sessions = new Map<string, Session>()
  readonly turns: {
    episodeId: Opening['episodeId']
    stop: StopReason
    response: Response
    elapsedMs: number
    failedTools: number
  }[] = []
  readonly updates = new Map<string, number>()
  readonly options = new Set<string>()
  readonly responses: { episodeId: Opening['episodeId']; request: 'initial' | 'steer'; stop: StopReason | 'error' }[] =
    []
  denied = 0
  constructor(
    private readonly ctx: ClientContext,
    private readonly host: '127.0.0.1' | 'host.docker.internal',
    private readonly send: ChannelRuntime['sendMessage'],
    private readonly journal: TrialJournal,
    private readonly resumeSupported: boolean,
    private readonly observation?: Observation,
    private readonly shouldSteer?: (channel: ChannelId) => boolean,
  ) {}

  observe({ sessionId, update }: SessionNotification) {
    const session = [...this.sessions.values()].find((s) => s.remote === sessionId && !s.closed)
    if (!session) return
    const kind = update.sessionUpdate
    this.updates.set(kind, (this.updates.get(kind) ?? 0) + 1)
    if (!session.active) return
    session.projection.observe(update)
    if ((kind === 'tool_call' || kind === 'tool_call_update') && update.status === 'failed')
      session.active.failed.add(update.toolCallId)
  }

  private async connect(config: NewSessionRequest, previous?: string) {
    if (previous === undefined) return this.ctx.request('session/new', config)
    const resumed = await this.ctx.request('session/resume', { ...config, sessionId: previous })
    return { ...resumed, sessionId: previous }
  }

  async createSession(input: Opening) {
    if (input.handoff) throw new Error('试验不支持交接。')
    const id = 'lab-' + input.episodeId
    const { previous, prompt } = this.journal.resolve(input)
    if (this.sessions.has(id)) return id
    if (previous && !this.resumeSupported) throw new Error('当前引擎无法恢复会话。')
    const observation = this.observation
    const bridge = await openBridge(
      this.host,
      (text) => this.respond(id, text),
      observation
        ? () => {
            const turn = this.require(id).active
            if (!turn || turn.abort.signal.aborted) throw new Error('当前没有观测任务。')
            return observation(input.channelId, turn.abort.signal)
          }
        : undefined,
    )
    let remote: string | undefined
    try {
      const config = {
        cwd: '/tmp',
        mcpServers: [bridge.config],
        _meta: { antigravity: { systemPrompt: { append: prompt } } },
      }
      const session = await this.connect(config, previous)
      remote = session.sessionId
      if ([...this.sessions.values()].some((s) => s.remote === remote)) {
        remote = undefined
        throw new Error('引擎返回了另一个频道正在使用的会话。')
      }
      for (const option of session.configOptions ?? []) this.options.add(option.id)
      const mode = session.configOptions?.find((o) => o.id === 'mode')
      if (mode && mode.currentValue !== 'default') {
        const configured = await this.ctx.request('session/set_config_option', {
          sessionId: remote,
          configId: 'mode',
          value: 'default',
        })
        if (!configured.configOptions.some((o) => o.id === 'mode' && o.currentValue === 'default'))
          throw new Error('无法确认试验执行模式。')
      }
      if (!previous) this.journal.bind(input, remote)
      this.sessions.set(id, {
        owner: input,
        remote,
        bridge,
        pending: this.journal.pending(input, id),
        notes: [],
        projection: new TrialProjection(input),
        closed: false,
      })
      return id
    } catch (error) {
      await bridge.close()
      if (remote) await this.ctx.request('session/close', { sessionId: remote })
      throw error
    }
  }

  private async respond(id: string, text?: string) {
    const session = this.require(id)
    const turn = session.active
    if (!turn || turn.abort.signal.aborted || turn.result) throw new Error('本轮已结束。')
    session.projection.startCommunication(text !== undefined)
    turn.result =
      text === undefined
        ? Promise.resolve('finished' as const)
        : this.send({
            episodeId: session.owner.episodeId,
            sourceTurnId: turn.id,
            clientRequestId: 'trial-' + turn.id,
            parts: [{ type: 'text', text }],
            signal: turn.abort.signal,
          }).then((result) => result.status)
    try {
      const response = await turn.result
      session.projection.finishCommunication(response === 'finished' || response === 'none' ? undefined : response)
      return response
    } catch (error) {
      session.projection.finishCommunication('failed')
      throw error
    }
  }

  private require(id: string) {
    const s = this.sessions.get(id)
    if (!s || s.closed) throw new Error('试验会话已关闭。')
    return s
  }

  snapshot(id: string) {
    const s = this.require(id)
    return s.projection.snapshot(!!s.draining, s.pending.length)
  }

  private async prompt(s: Session, input: Admission, request: 'initial' | 'steer'): Promise<PromptResult> {
    const text = [...s.notes.splice(0), ...input.events.map((e) => '频道成员说：' + plain(e.parts))].join('\n')
    try {
      const { stopReason } = await this.ctx.request('session/prompt', {
        sessionId: s.remote,
        prompt: [{ type: 'text', text }],
      })
      this.responses.push({ episodeId: s.owner.episodeId, request, stop: stopReason })
      return { stop: stopReason }
    } catch (error) {
      this.responses.push({ episodeId: s.owner.episodeId, request, stop: 'error' })
      return { error: error instanceof Error ? error : new Error('ACP 请求失败。') }
    }
  }

  private async runTurn(s: Session, input: Admission) {
    const turn: ActiveTurn = {
      id: input.admissionId,
      abort: new AbortController(),
      failed: new Set(),
      accepting: true,
      replyRequired: input.replyRequired,
    }
    this.journal.mark(turn.id, 'submitted')
    s.active = turn
    s.projection.begin(input)
    const started = performance.now()
    let reason: 'completed' | 'interrupted' | 'error' = 'error'
    let response: Response = 'none'
    try {
      // agy can settle the initial RPC during steering while the MCP tool is still running.
      const first = await this.prompt(s, input, 'initial')
      turn.accepting = false
      const last = turn.steering ? await turn.steering.request : first
      if ('error' in first) throw first.error
      if ('error' in last) throw last.error
      if (turn.steering && first.stop !== 'end_turn' && !turn.abort.signal.aborted) throw new Error('原请求意外终止。')
      const stop = last.stop
      response = (await turn.result) ?? 'none'
      this.turns.push({
        episodeId: s.owner.episodeId,
        stop,
        response,
        elapsedMs: Math.round(performance.now() - started),
        failedTools: turn.failed.size,
      })
      if (turn.abort.signal.aborted) {
        if (stop !== 'cancelled') throw new Error('没有收到取消确认。')
        reason = 'interrupted'
        return false
      }
      if (stop !== 'end_turn') throw new Error('试验轮次未正常结束。')
      reason = 'completed'
      if (turn.replyRequired && !['sent', 'partially-sent', 'unknown', 'finished'].includes(response))
        throw new TrialReplyError('缺少通信工具回执。')
      return true
    } finally {
      turn.abort.abort()
      delete s.active
      // A transport failure can race a committed send. The receipt remains authoritative.
      if (turn.result) response = await turn.result.catch(() => 'none' as const)
      const produced = response === 'sent' || response === 'partially-sent'
      s.projection.end(
        reason,
        produced || response === 'unknown'
          ? 'sent'
          : response === 'finished'
            ? 'finished'
            : reason !== 'completed'
              ? 'interrupted'
              : turn.replyRequired
                ? 'protocol-failed'
                : 'not-required',
        produced,
      )
      const state = reason === 'completed' ? 'completed' : reason === 'interrupted' ? 'cancelled' : 'uncertain'
      this.journal.mark(turn.id, state)
      if (turn.steering) this.journal.mark(turn.steering.id, state)
    }
  }

  private async drain(s: Session) {
    try {
      while (s.pending.length && !s.closed) {
        if (!(await this.runTurn(s, s.pending.shift()!))) return
      }
    } catch (error) {
      s.failed = error instanceof Error ? error : new Error('ACP 请求失败。')
    } finally {
      delete s.draining
    }
  }
  admit(input: Admission) {
    const s = this.require(input.dshSessionId)
    if (s.failed && !(s.failed instanceof TrialReplyError)) throw s.failed
    if (!input.events.length || input.events.some((e) => e.channelId !== s.owner.channelId))
      throw new Error('输入与频道不匹配。')
    if (this.journal.accept(s.owner.episodeId, input)) {
      delete s.failed
      const turn = s.active
      if (
        input.mode === 'inject' &&
        this.shouldSteer?.(s.owner.channelId) &&
        turn?.accepting &&
        !turn.result &&
        !turn.steering &&
        !turn.abort.signal.aborted &&
        !s.pending.length
      ) {
        this.journal.mark(input.admissionId, 'submitted')
        turn.replyRequired ||= input.replyRequired
        s.projection.append(input, turn.replyRequired)
        turn.steering = { id: input.admissionId, request: this.prompt(s, input, 'steer') }
      } else {
        s.pending.push(input)
        // Acknowledge durable receipt immediately; a stopped inbox waits for the next arrival.
        s.draining ??= this.drain(s)
      }
    }
    return Promise.resolve({ dshMessageId: 'lab-' + input.admissionId })
  }
  sessionStatus(id: string): 'running' | 'idle' {
    return this.require(id).draining ? 'running' : 'idle'
  }
  async whenIdle(id: string) {
    const s = this.require(id)
    await s.draining
    if (s.failed) throw s.failed
  }
  uncertainCount(id: string) {
    return this.journal.uncertainCount(this.require(id).owner.episodeId)
  }
  findAdmissionMessage(id: string, key: AdmissionId) {
    return this.journal.state(this.require(id).owner.episodeId, key) ? 'lab-' + key : undefined
  }
  listPendingAdmissions(id: string) {
    return this.require(id).pending.map((item) => ({
      admissionId: item.admissionId,
      target: 'next-turn' as const,
      channelEventIds: item.events.map((e) => e.id),
    }))
  }
  notifyConsoleOutbound(input: Parameters<AgentSessionDriver['notifyConsoleOutbound']>[0]) {
    const s = this.require(input.dshSessionId)
    if (s.owner.channelId !== input.channelId) throw new Error('管理员消息与频道不匹配。')
    s.notes.push('管理员已发出：' + plain(input.parts))
    return Promise.resolve()
  }
  async interruptTurn(id: string) {
    const s = this.require(id)
    const active = s.active
    if (active) {
      active.abort.abort()
      await this.ctx.notify('session/cancel', { sessionId: s.remote })
      await this.whenIdle(id)
    }
    return { interrupted: !!active, retainedPending: s.pending.length }
  }
  async cancelSession(id: string) {
    const s = this.sessions.get(id)
    if (!s) return
    try {
      if (s.active) await this.interruptTurn(id)
      await s.draining
    } finally {
      s.closed = true
      this.sessions.delete(id)
      await s.bridge.close()
      await this.ctx.request('session/close', { sessionId: s.remote })
    }
  }
  applyCompatibleRevision() {
    return Promise.reject(new Error('试验使用固定版本。'))
  }
  createHandoffSummary() {
    return Promise.reject(new Error('试验不生成摘要。'))
  }
}

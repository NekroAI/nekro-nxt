import type { SessionUpdate } from '@agentclientprotocol/sdk'
import type { AgentSessionDriver } from '@nekro-nxt/channel-runtime'
import type { ChannelDeliveryState, ChannelResponseState } from '../channel-reply-guard.js'
import {
  findToolCallDetail,
  projectSessionOccupancy,
  projectChannelRuntime,
  type RuntimeProjectionEvent,
} from '../channel-runtime-projection.js'

type Opening = Parameters<AgentSessionDriver['createSession']>[0]
type Admission = Parameters<AgentSessionDriver['admit']>[0]

/** One display group per prompt. Only the NXT receipt establishes a delivery. Retain redacted NXT inputs and tool details, never ACP reasoning. */
export class AcpProjection {
  private readonly events: (RuntimeProjectionEvent & { clipped?: boolean })[] = []
  private turn = 0
  private occupancy: ReturnType<typeof projectSessionOccupancy>
  private readonly calls = new Map<string, { id: string; done: boolean; wrapper: boolean }>()
  constructor(
    private readonly owner: Opening,
    private readonly redact: (text: string) => string = (text) => text,
  ) {}
  begin(input: Admission) {
    const turn = ++this.turn
    if (turn > 40) {
      const start = this.events.findIndex((e) => e.type === 'turn/start' && e.turn === turn - 39)
      if (start > 0) this.events.splice(0, start)
    }
    this.calls.clear()
    this.events.push({ type: 'turn/start', turn, at: Date.now() })
    this.append(input)
  }
  append(input: Admission, required = input.replyRequired) {
    const turn = this.turn
    this.events.push(
      {
        type: 'turn/input',
        turn,
        source: 'nekro-nxt-channel',
        messageId: 'acp-' + input.admissionId,
        eventCount: input.events.length,
      },
      {
        type: 'channel/response-state',
        turn,
        responseState: required ? 'pending' : 'not-required',
        producedReply: false,
      },
    )
  }
  inputText(messageId: string, text: string) {
    const index = this.events.findLastIndex((e) => e.type === 'turn/input' && e.messageId === messageId)
    const e = this.events[index]
    if (e?.type === 'turn/input') this.events[index] = { ...e, text: text.slice(0, 16001) }
  }
  input(messageId: string) {
    const e = this.events.find((e) => e.type === 'turn/input' && e.messageId === messageId)
    if (e?.type !== 'turn/input' || !e.text) return
    return {
      messageId,
      available: true,
      source: e.source,
      text: e.text.slice(0, 16000),
      truncated: e.text.length > 16000,
    }
  }
  detail(callId: string) {
    const detail = findToolCallDetail(this.events, callId)
    if (!detail) return
    for (const event of this.events) {
      if (!event.clipped || !('callId' in event) || event.callId !== callId) continue
      if (event.type === 'tool/call') detail.inputTruncated = true
      if (event.type === 'tool/result') detail.resultTruncated = true
    }
    return detail
  }
  startTool(id: string, name: string, args: string) {
    // Retain unpaired ACP tools, but once the real MCP call arrives show it just once.
    const wrapper = [...this.calls.values()].find((call) => call.wrapper && !call.done)
    if (wrapper) {
      wrapper.done = true
      const at = this.events.findLastIndex((event) => event.type === 'tool/call' && event.callId === wrapper.id)
      if (at >= 0) this.events.splice(at, 1)
    }
    this.events.push({
      type: 'tool/call',
      turn: this.turn,
      step: 1,
      callId: id,
      name,
      arguments: args.slice(0, 4096),
      clipped: args.length > 4096,
      at: Date.now(),
    })
  }
  finishTool(id: string, failed: boolean, deliveryState?: ChannelDeliveryState, resultPreview?: string) {
    this.events.push({
      type: 'tool/result',
      turn: this.turn,
      step: 1,
      callId: id,
      at: Date.now(),
      failed: failed || deliveryState === 'failed',
      ...(resultPreview ? { resultPreview: resultPreview.slice(0, 4096), clipped: resultPreview.length > 4096 } : {}),
      ...(deliveryState ? { deliveryState } : {}),
    })
  }
  observe(update: SessionUpdate, delegation?: string) {
    if (
      update.sessionUpdate === 'usage_update' &&
      Number.isSafeInteger(update.used) &&
      update.used >= 0 &&
      Number.isSafeInteger(update.size) &&
      update.size > 0
    ) {
      this.occupancy = projectSessionOccupancy({ projectedTokens: update.used, contextWindow: update.size })
      return
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    let call = this.calls.get(update.toolCallId)
    if (!call) {
      call = { id: `acp-${this.turn}-${this.calls.size + 1}`, done: false, wrapper: update.name === 'call_mcp_tool' }
      this.calls.set(update.toolCallId, call)
      const name =
        delegation !== undefined
          ? 'invoke_subagent'
          : update.name === 'manage_subagents'
            ? 'manage_subagents'
            : update.name === 'read_file' || update.name === 'search_web' || call.wrapper
              ? (update.name ?? 'call_mcp_tool')
              : 'acp_tool'
      // Native tool payloads may contain private paths and model context. Keep only the search terms.
      const raw = update.rawInput
      const query =
        name === 'search_web' && raw && typeof raw === 'object' && 'query' in raw && typeof raw.query === 'string'
          ? this.redact(raw.query)
          : undefined
      this.events.push({
        type: 'tool/call',
        turn: this.turn,
        step: 1,
        callId: call.id,
        name,
        arguments: delegation
          ? JSON.stringify({ role: delegation })
          : query
            ? JSON.stringify({ query: query.slice(0, 1024) })
            : '{}',
        clipped: !!query && query.length > 1024,
        at: Date.now(),
      })
    }
    if (!call.done && (update.status === 'completed' || update.status === 'failed')) {
      call.done = true
      this.events.push({
        type: 'tool/result',
        turn: this.turn,
        step: 1,
        callId: call.id,
        failed: update.status === 'failed',
        at: Date.now(),
      })
    }
  }
  end(reasonKind: 'completed' | 'interrupted' | 'error', responseState: ChannelResponseState, producedReply: boolean) {
    for (const call of this.calls.values()) {
      if (!call.done)
        this.events.push({
          type: 'tool/result',
          turn: this.turn,
          step: 1,
          callId: call.id,
          failed: true,
          at: Date.now(),
        })
    }
    this.events.push(
      {
        type: 'turn/end',
        turn: this.turn,
        reasonKind,
        at: Date.now(),
        ...(reasonKind === 'error'
          ? { errorMessage: 'Antigravity 请求中断，请检查连接和账号额度。执行结果未确认的操作不会自动重发。' }
          : {}),
      },
      { type: 'channel/response-state', turn: this.turn, responseState, producedReply },
    )
  }
  snapshot(running: boolean, pending: number) {
    const { agentId, episodeId, channelId } = this.owner
    return projectChannelRuntime({
      agentId,
      episodeId,
      channelId,
      events: this.events,
      ...(this.occupancy ? { occupancy: this.occupancy } : {}),
      sessionStatus: running ? 'running' : 'idle',
      pendingInjectCount: pending,
    })
  }
}

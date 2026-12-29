import type { SessionUpdate } from '@agentclientprotocol/sdk'
import type { AgentSessionDriver } from '@nekro-nxt/channel-runtime'
import type { ChannelDeliveryState, ChannelResponseState } from '../channel-reply-guard.js'
import {
  projectSessionOccupancy,
  projectChannelRuntime,
  type RuntimeProjectionEvent,
} from '../channel-runtime-projection.js'

type Opening = Parameters<AgentSessionDriver['createSession']>[0]
type Admission = Parameters<AgentSessionDriver['admit']>[0]

/** One display group per prompt. Only the NXT receipt establishes a delivery. No raw ACP text or inputs. */
export class AcpProjection {
  private readonly events: RuntimeProjectionEvent[] = []
  private turn = 0
  private occupancy: ReturnType<typeof projectSessionOccupancy>
  private readonly calls = new Map<string, { id: string; done: boolean }>()
  constructor(private readonly owner: Opening) {}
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
  // The outer ACP call_mcp_tool can succeed even when a platform rejects delivery.
  startTool(id: string, name: string) {
    this.events.push({
      type: 'tool/call',
      turn: this.turn,
      step: 1,
      callId: id,
      name,
      arguments: '{}',
      at: Date.now(),
    })
  }
  finishTool(id: string, failed: boolean, deliveryState?: ChannelDeliveryState) {
    this.events.push({
      type: 'tool/result',
      turn: this.turn,
      step: 1,
      callId: id,
      at: Date.now(),
      failed: failed || deliveryState === 'failed',
      ...(deliveryState ? { deliveryState } : {}),
    })
  }
  observe(update: SessionUpdate) {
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
      call = { id: `acp-${this.turn}-${this.calls.size + 1}`, done: false }
      this.calls.set(update.toolCallId, call)
      const name = update.name === 'read_file' || update.name === 'call_mcp_tool' ? update.name : 'acp_tool'
      this.events.push({
        type: 'tool/call',
        turn: this.turn,
        step: 1,
        callId: call.id,
        name,
        arguments: '{}',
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
      { type: 'turn/end', turn: this.turn, reasonKind, at: Date.now() },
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

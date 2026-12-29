import { randomInt } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentApp, Stream } from '@agentclientprotocol/sdk'
import type { ChannelId } from '@nekro-nxt/contracts'
import { withLab, withTrialFiles } from './lab.js'

type Run = (operation: (target: AgentApp | Stream) => Promise<void>) => Promise<void>
function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { release, promise }
}

export class ScenarioError extends Error {}
function verify(ok: boolean, message: string) {
  if (!ok) throw new ScenarioError(message)
}

// Only the first channel opts in to steering. The second must retain its queued admission across a stop.
export async function checkScenario(run: Run, report: (facts: Record<string, unknown>) => void) {
  const number = '星轨-' + randomInt(10000, 100000)
  const other = '月影-' + randomInt(10000, 100000)
  let steeredChannel: ChannelId | undefined
  const entered = gate()
  const release = gate()
  const cancelling = gate()
  const active = new Set<ChannelId>()
  const ids = new Map<ChannelId, string>()
  const observation = async (channel: ChannelId, signal: AbortSignal) => {
    if (channel !== steeredChannel) signal.addEventListener('abort', cancelling.release, { once: true })
    active.add(channel)
    if (active.size === 2) entered.release()
    try {
      await release.promise
      return signal.aborted ? '观测已取消。' : number
    } finally {
      active.delete(channel)
    }
  }
  await withTrialFiles(async (directory) => {
    await run((target) =>
      withLab(
        target,
        async ({ driver, receive, adapter, first, second, runtime, repository }) => {
          steeredChannel = first
          const request =
            '请先调用一次 nekro_nxt 的 read_observation（无参数）查本频道的观测编号。拿到结果后，只回复编号本身。'
          try {
            const [a, b] = await Promise.all([receive(first, request), receive(second, request)])
            for (const [id, s] of driver.sessions) ids.set(s.owner.channelId, id)
            verify(a !== b && ids.size === 2, '两个频道未分别建立会话。')
            const timer = new AbortController()
            try {
              await Promise.race([
                entered.promise,
                driver.whenIdle(a),
                driver.whenIdle(b),
                delay(45_000, undefined, { signal: timer.signal }),
              ])
            } finally {
              timer.abort()
            }
            verify(active.size === 2, '两个会话未同时进入观测工具。')
            const phases = [driver.snapshot(a).phase, driver.snapshot(b).phase]
            report({ parallel: true, phases })
            verify(
              phases.every((phase) => phase === 'using-tool'),
              '观测工具与频道运行状态不一致。',
            )
            await receive(second, `不用继续观测了。这个频道的代号改成「${other}」，请只回复新代号。`)
            verify(driver.listPendingAdmissions(b).length === 1, '运行中到达的消息未进入收件箱。')
            await receive(first, '更正一下，刚才查到的观测编号前加上“蓝-”，只回复加了前缀的编号。')
            verify(driver.listPendingAdmissions(a).length === 0, '第一频道未提交追加输入。')
            await delay(800)
            const early = driver.responses.map((r) => [r.request, r.stop])
            report({ early })
            verify(
              driver.sessionStatus(a) === 'running' && driver.snapshot(a).turns.at(-1)?.inputs?.length === 2,
              '追加输入尚未处理完，频道已提前结束。',
            )
            const stopped = runtime.stopCurrentTurn(second)
            const cancelledBeforeRelease = await Promise.race([
              cancelling.promise.then(() => true),
              stopped.then(() => false),
              delay(2000, false, { ref: false }),
            ])
            release.release()
            const [stop, firstTurn] = await Promise.allSettled([stopped, driver.whenIdle(a)])
            report({
              responses: driver.responses.map((r) => [r.request, r.stop]),
              stopped: stop.status,
              firstTurn: firstTurn.status,
            })
            if (stop.status === 'rejected' || firstTurn.status === 'rejected')
              throw new ScenarioError('停止或追加请求未正常结束。')
            const ack = driver.responses.find((r) => r.request === 'steer')?.stop
            const reply = adapter.deliveries[0]
            const steered = reply?.parts.some((p) => p.type === 'text' && p.text === '蓝-' + number) === true
            report({
              cancelledBeforeRelease,
              ack,
              steered,
              stop: stop.value.result,
              pending: stop.value.retainedPending,
              deliveries: adapter.deliveries.length,
              turns: driver.turns.map((t) => [t.stop, t.response, t.failedTools, t.elapsedMs]),
              denied: driver.denied,
            })
            verify(
              cancelledBeforeRelease &&
                stop.value.result === 'stopped' &&
                driver.snapshot(b).turns.at(-1)?.state === 'interrupted' &&
                driver.snapshot(a).turns.at(-1)?.producedReply === true &&
                stop.value.retainedPending === 1 &&
                adapter.deliveries.length === 1 &&
                reply?.channelId === first &&
                repository.getChannelHistoryEntryByLogicalMessageId(first, reply.logicalMessageId)?.source ===
                  'outbound-intent',
              '停止、收件箱或投递隔离验证失败。',
            )
            verify(steered && ack === 'end_turn', '原生追加输入未按预期生效。')
          } finally {
            release.release()
          }
        },
        { directory, observation, steer: (channel) => channel === steeredChannel },
      ),
    )

    // The two processes share only the isolated profile and trial databases, not live handles or MCP credentials.
    await run((target) =>
      withLab(
        target,
        async ({ driver, first, second, session, adapter, receive, repository }) => {
          const a = session(first),
            b = session(second)
          verify(ids.get(first) === a && ids.get(second) === b && driver.sessions.size === 2, '恢复的会话身份不匹配。')
          verify(
            driver.uncertainCount(a) === 0 &&
              driver.uncertainCount(b) === 0 &&
              driver.listPendingAdmissions(b).length === 1 &&
              driver.sessionStatus(b) === 'idle' &&
              !adapter.deliveries.length,
            '恢复时重复执行或丢失了消息。',
          )
          await receive(second, '小星，咱们频道刚才改成什么代号了？只说代号就好。')
          await driver.whenIdle(b)
          const isolated =
            driver.turns.length === 2 &&
            driver.turns.every((t) => t.response === 'sent') &&
            adapter.deliveries.length === 2 &&
            adapter.deliveries.every(
              (d) =>
                d.channelId === second &&
                d.parts.some((p) => p.type === 'text' && p.text === other) &&
                repository.getChannelHistoryEntryByLogicalMessageId(second, d.logicalMessageId)?.source ===
                  'outbound-intent',
            )
          report({
            resumed: driver.sessions.size,
            isolated,
            pending: driver.listPendingAdmissions(b).length,
            deliveries: adapter.deliveries.length,
            turns: driver.turns.map((t) => [t.stop, t.response, t.failedTools, t.elapsedMs]),
            denied: driver.denied,
          })
          verify(isolated && driver.listPendingAdmissions(b).length === 0, '恢复后的消息、记忆或回执不匹配。')
        },
        { directory, observation },
      ),
    )
  })
}

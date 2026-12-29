import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monotonicFactory } from 'ulid'
import { client, type AgentApp, type Stream } from '@agentclientprotocol/sdk'
import { ChannelRuntime } from '@nekro-nxt/channel-runtime'
import type { ChannelId } from '@nekro-nxt/contracts'
import { CoreService } from '@nekro-nxt/core'
import { openMigratedCoreDatabase, SqliteCoreRepository } from '@nekro-nxt/storage-sqlite'
import { FakeAdapterConnection } from '@nekro-nxt/test-harness'
import { z } from 'zod'
import { TrialJournal } from './journal.js'
import { TrialDriver, persona, type Observation } from './driver.js'

// Only this helper allocates disk paths; no product data root or account directory is accepted by the CLI.
export async function withTrialFiles(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'nxt-acp-trial-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function withLab(
  target: Stream | AgentApp,
  exercise: (lab: Awaited<ReturnType<typeof setup>>) => Promise<void>,
  options: { directory?: string; observation?: Observation; steer?: (channel: ChannelId) => boolean } = {},
) {
  let driver: TrialDriver | undefined
  const app = client()
    .onNotification('session/update', ({ params }) => driver?.observe(params))
    .onRequest('session/request_permission', () => {
      if (driver) driver.denied++
      return { outcome: { outcome: 'cancelled' } }
    })
  await app.connectWith(target, async (ctx) => {
    const init = await ctx.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    if (
      init.protocolVersion !== 1 ||
      !init.agentCapabilities?.mcpCapabilities?.http ||
      !init.agentCapabilities.sessionCapabilities?.close ||
      !z
        .object({ antigravity: z.object({ systemPrompt: z.object({ append: z.literal(true) }) }) })
        .safeParse(init.agentCapabilities._meta).success
    )
      throw new Error('试验需要 ACP v1、HTTP MCP、关闭会话和追加系统提示词。')
    const path = (name: string) => (options.directory ? join(options.directory, name) : ':memory:')
    const database = await openMigratedCoreDatabase(path('core.sqlite'))
    try {
      const repository = new SqliteCoreRepository(database)
      const journal = new TrialJournal(path('trial.sqlite'), repository)
      try {
        const lab = await setup(
          repository,
          (send) =>
            new TrialDriver(
              ctx,
              'readable' in target ? 'host.docker.internal' : '127.0.0.1',
              send,
              journal,
              !!init.agentCapabilities?.sessionCapabilities?.resume,
              options.observation,
              options.steer,
            ),
        )
        driver = lab.driver
        try {
          await lab.runtime.recover()
          await exercise(lab)
        } finally {
          try {
            await closeSessions(lab.driver)
          } finally {
            await lab.runtime.dispose()
            await lab.adapter.stop()
          }
        }
      } finally {
        journal.close()
      }
    } finally {
      database.close()
    }
  })
}

async function setup(
  repository: SqliteCoreRepository,
  makeDriver: (send: ChannelRuntime['sendMessage']) => TrialDriver,
) {
  const clock = { now: Date.now, nextUlid: monotonicFactory() }
  const core = new CoreService(repository, clock)
  // The current Core schema requires a model. No provider lookup or DSH loop runs in this fixture.
  const agent =
    core.listAgents()[0] ??
    core.createAgent({ displayName: '小星', persona, model: { provider: 'fixture', model: 'unused' } })
  const connection =
    core.listConnectionsByAdapter('fake')[0] ?? core.createConnection({ adapterKey: 'fake', config: {} })
  const channel = (key: string) => {
    const existing = core.listChannelsByConnection(connection.id).find((c) => c.platformChannelId === key)
    if (existing) return existing.id
    const record = core.createChannel({ connectionId: connection.id, platformChannelId: key, kind: 'internal' })
    core.createBinding({ channelId: record.id, agentId: agent.definition.id, triggerPolicy: 'always' })
    return record.id
  }
  const first = channel('stars')
  const second = channel('moon')
  const adapter = new FakeAdapterConnection({
    connectionId: connection.id,
    now: clock.now,
    acceptChannelInbound: () => Promise.reject(new Error('试验只接收合成输入。')),
  })
  await adapter.start()
  const driver = makeDriver((input) => runtime.sendMessage(input))
  const runtime: ChannelRuntime = new ChannelRuntime(core, repository, repository, driver, {
    ...clock,
    resolveAdapter: (id) => (id === connection.id ? adapter : undefined),
  })
  const session = (channelId: ChannelId) => {
    const id = repository.getActiveEpisode(channelId, agent.definition.id)?.dshSessionId
    if (!id) throw new Error('试验会话未建立。')
    return id
  }
  const receive = async (channelId: ChannelId, text: string) => {
    const receivedAt = Date.now()
    await runtime.acceptChannelInbound({
      connectionId: connection.id,
      channelId,
      adapterKey: 'fake',
      receivedAt,
      platformTimestamp: receivedAt,
      kind: 'message-created',
      dedupeKey: clock.nextUlid(),
      parts: [{ type: 'text', text }],
    })
    return session(channelId)
  }
  return { first, second, driver, adapter, repository, receive, runtime, session }
}

/** Same two inputs and real delivery assertions for the deterministic and live runs. */
export async function checkConversation({
  driver,
  first,
  receive,
  adapter,
  repository,
}: Awaited<ReturnType<typeof setup>>) {
  const key = '星图-' + Math.floor(10000 + Math.random() * 90000)

  for (const prompt of [
    `今天观星社的口令是「${key}」。请记住，向频道只回复口令本身。`,
    '还记得刚才的口令吗？请向频道只回复口令本身。',
  ]) {
    const id = await receive(first, prompt)
    await driver.whenIdle(id)
    const last = adapter.deliveries.at(-1)
    if (
      adapter.deliveries.length !== driver.turns.length ||
      last?.channelId !== first ||
      !last.parts.some((p) => p.type === 'text' && p.text === key) ||
      repository.getChannelHistoryEntryByLogicalMessageId(first, last.logicalMessageId)?.source !== 'outbound-intent'
    )
      throw new Error('未收到预期的频道回执。')
  }

  if (driver.sessions.size !== 1 || driver.turns.length !== 2 || driver.turns.some((t) => t.response !== 'sent'))
    throw new Error('需要同一会话的两次成功回执。')
}

async function closeSessions(driver: TrialDriver) {
  const closes = await Promise.allSettled([...driver.sessions.keys()].map((id) => driver.cancelSession(id)))
  const rejected = closes.find((r) => r.status === 'rejected')
  if (rejected) throw new Error('试验会话关闭失败。', { cause: rejected.reason })
}

import { randomInt } from 'node:crypto'
import { createChannelAssetFromBytes } from '../../src/index.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monotonicFactory } from 'ulid'
import { client, type AgentApp, type Stream } from '@agentclientprotocol/sdk'
import { ChannelRuntime, type InboundHookGate } from '@nekro-nxt/channel-runtime'
import type { ChannelId, MessagePart, ChannelMemberId } from '@nekro-nxt/contracts'
import { CoreService, AssetService, type AgentModelSelection } from '@nekro-nxt/core'
import { openMigratedCoreDatabase, SqliteCoreRepository } from '@nekro-nxt/storage-sqlite'
import { FakeAdapterConnection } from '@nekro-nxt/test-harness'
import { z } from 'zod'
import type { AdapterConnectionInteractions } from '@nekro-nxt/adapter-sdk'
import { channelMemberRelations } from '../../src/channel-member-relations.js'
import { AcpChannel } from '../../src/antigravity/channel.js'
import type { AcpPort } from '../../src/antigravity/tools.js'
import { trialSchedule } from './schedule.js'
import { defaultModel } from '../../src/antigravity/model.js'
import { AcpJournal } from '@nekro-nxt/storage-sqlite'
export const persona = '你是观星社的记录员小星。'
import { AcpDriver, type Observation } from '../../src/antigravity/driver.js'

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
  options: {
    selection?: AgentModelSelection
    inboundHooks?: InboundHookGate
    taskClock?: () => number
    corrections?: boolean
    directory?: string
    observation?: Observation
    steer?: (channel: ChannelId) => boolean
  } = {},
) {
  let driver: AcpDriver | undefined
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
    const root = options.directory ?? (await mkdtemp(join(tmpdir(), 'nxt-trial-assets-')))
    try {
      const repository = new SqliteCoreRepository(database)
      const journal = new AcpJournal(path('trial.sqlite'), repository)
      try {
        const lab = await setup(
          repository,
          new AssetService(repository, join(root, 'assets')),
          init.agentCapabilities.promptCapabilities ?? {},
          options.selection ?? defaultModel,
          'readable' in target ? undefined : options.taskClock,
          options.inboundHooks,
          (port, channel) =>
            new AcpDriver(
              ctx,
              'readable' in target ? 'host.docker.internal' : '127.0.0.1',
              port,
              channel,
              options.corrections ?? !('readable' in target),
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
            await lab.schedule?.scheduler.dispose()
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
      if (!options.directory) await rm(root, { recursive: true, force: true })
    }
  })
}

class TrialAdapter extends FakeAdapterConnection {
  readonly nudges: string[] = []
  readonly retractions: string[] = []
  readonly interactions: AdapterConnectionInteractions = {
    retractOwnMessage: ({ platformMessageId }) => {
      this.retractions.push(platformMessageId)
      return Promise.resolve({ status: 'succeeded' })
    },
    nudgeMember: ({ memberId }) => {
      this.nudges.push(memberId)
      return Promise.resolve({ status: 'succeeded' })
    },
  }
}

async function setup(
  repository: SqliteCoreRepository,
  assets: AssetService,
  capabilities: ConstructorParameters<typeof AcpChannel>[3],
  model: AgentModelSelection,
  taskClock: (() => number) | undefined,
  inboundHooks: InboundHookGate | undefined,
  makeDriver: (port: AcpPort, channel: AcpChannel) => AcpDriver,
) {
  const clock = { now: Date.now, nextUlid: monotonicFactory() }
  const core = new CoreService(repository, clock)
  // The current Core schema requires a model. No provider lookup or DSH loop runs in this fixture.
  const agent = core.listAgents()[0] ?? core.createAgent({ displayName: '小星', persona, model })
  const connection =
    core.listConnectionsByAdapter('fake')[0] ?? core.createConnection({ adapterKey: 'fake', config: {} })
  const channel = (key: string) => {
    const existing = core.listChannelsByConnection(connection.id).find((c) => c.platformChannelId === key)
    if (existing) return existing.id
    const record = core.createChannel({ connectionId: connection.id, platformChannelId: key, kind: 'group' })
    core.createBinding({ channelId: record.id, agentId: agent.definition.id, triggerPolicy: 'always' })
    return record.id
  }
  const first = channel('stars')
  const second = channel('moon')
  const adapter = new TrialAdapter({
    connectionId: connection.id,
    now: clock.now,
    acceptChannelInbound: () => Promise.reject(new Error('试验只接收合成输入。')),
  })
  await adapter.start()
  const context = new AcpChannel(repository, channelMemberRelations(core, repository), assets, capabilities)
  const schedule = taskClock
    ? trialSchedule(repository, taskClock, clock.nextUlid, (job) => runtime.fireExtensionJob(job))
    : undefined
  const driver = makeDriver(
    {
      ...(schedule ? { schedule } : {}),
      sendMessage: (input) => runtime.sendMessage(input),
      retractChannelMessage: (input) => runtime.retractChannelMessage(input),
      nudgeChannelMember: (input) => runtime.nudgeChannelMember(input),
    },
    context,
  )
  const runtime: ChannelRuntime = new ChannelRuntime(core, repository, repository, driver, {
    ...clock,
    ...(inboundHooks ? { inboundHooks } : {}),
    resolveAdapter: (id) => (id === connection.id ? adapter : undefined),
  })
  const session = (channelId: ChannelId) => {
    const id = repository.getActiveEpisode(channelId, agent.definition.id)?.dshSessionId
    if (!id) throw new Error('试验会话未建立。')
    return id
  }
  const member = (channelId: ChannelId, name: string) =>
    core.observeChannelMember({
      channelId,
      connectionId: connection.id,
      platformUserId: 'fictional-' + name,
      displayName: name,
      observedAt: clock.now(),
    }).member.id
  const receive = async (
    channelId: ChannelId,
    message: string | MessagePart[],
    senderMemberId?: ChannelMemberId,
    mentionedBot = false,
  ) => {
    const receivedAt = Date.now()
    await runtime.acceptChannelInbound({
      connectionId: connection.id,
      channelId,
      adapterKey: 'fake',
      receivedAt,
      platformTimestamp: receivedAt,
      kind: 'message-created',
      dedupeKey: clock.nextUlid(),
      ...(mentionedBot ? { facts: { mentionedBot: true } } : {}),
      parts: typeof message === 'string' ? [{ type: 'text', text: message }] : message,
      ...(senderMemberId ? { senderMemberId } : {}),
    })
    return session(channelId)
  }
  return {
    first,
    second,
    driver,
    adapter,
    repository,
    receive,
    runtime,
    session,
    member,
    core,
    context,
    assets,
    schedule,
  }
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

// The code is present only in the granted text asset, never in the user's message.
export async function checkGroup({
  member,
  first,
  receive,
  repository,
  driver,
  adapter,
  assets,
}: Awaited<ReturnType<typeof setup>>) {
  const sender = member(first, '小夏')
  const code = '晨星-' + randomInt(10000, 100000)
  const file = await createChannelAssetFromBytes({
    channelId: first,
    assets: repository,
    assetService: assets,
    bytes: Buffer.from(code),
  })
  const id = await receive(
    first,
    [
      { type: 'file', assetId: file.assetId, name: '观测.txt' },
      {
        type: 'text',
        text: '请用 nekro_nxt 的 asset_read_text 读取附件，传入 assetId。用 send_channel_message 引用回复这条消息（replyTo 填消息编号），先 @ 我再写文件中的代号。parts 填两个对象，第一个 type 为 mention 并填 memberId，第二个 type 为 text 并填 text。',
      },
    ],
    sender,
  )
  await driver.whenIdle(id)
  const delivery = adapter.deliveries[0]
  const inbound = repository.listChannelHistory(first).find((e) => e.source === 'channel-event')
  const result = {
    replied: !!inbound && delivery?.channelId === first && delivery.replyTo === inbound.logicalMessageId,
    mentioned: delivery?.parts[0]?.type === 'mention' && delivery.parts[0].memberId === sender,
    read: delivery?.parts[1]?.type === 'text' && delivery.parts[1].text.trim() === code,
    delivered:
      adapter.deliveries.length === 1 &&
      delivery?.parts.length === 2 &&
      driver.turns[0]?.response === 'sent' &&
      repository.getChannelHistoryEntryByLogicalMessageId(first, delivery.logicalMessageId)?.source ===
        'outbound-intent',
  }
  if (!Object.values(result).every(Boolean)) throw new Error('附件或结构化回复不符合预期。')
  return result
}

async function closeSessions(driver: AcpDriver) {
  const closes = await Promise.allSettled([...driver.sessions.keys()].map((id) => driver.cancelSession(id)))
  const rejected = closes.find((r) => r.status === 'rejected')
  if (rejected) throw new Error('试验会话关闭失败。', { cause: rejected.reason })
}

import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { ChannelRuntimeProjectionSchema } from '@nekro-nxt/contracts'
import { agent, RequestError, type McpServerHttp } from '@agentclientprotocol/sdk'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { expect, it, vi } from 'vitest'
import { checkScenario } from './scenario.js'
import { withLab, checkConversation, withTrialFiles } from './lab.js'
import { dockerArgs, trialSettings, usageStatus } from './container.js'
import { persona } from './driver.js'

async function invoke(endpoint: McpServerHttp, name: string, args: Record<string, string>) {
  const client = new Client({ name: 'fictional', version: '1.0.0' })
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint.url), {
        requestInit: { headers: Object.fromEntries(endpoint.headers.map((h) => [h.name, h.value])) },
      }),
    )
    const tools = await client.listTools()
    expect(tools.tools.map((t) => t.name)).toContain(name)
    return await client.callTool({ name, arguments: args })
  } finally {
    await client.close()
  }
}

function checkpoint() {
  let resolve!: () => void
  const promise = new Promise<void>((release) => {
    resolve = release
  })
  return { promise, resolve }
}

function fixture() {
  const endpoints = new Map<string, McpServerHttp>()
  const prompts: string[] = []
  const keys = new Map<string, string>()
  const started = checkpoint()
  const unblock = checkpoint()
  const initialDone = checkpoint()
  const steered = new Set<string>()
  const cancelled = new Set<string>()
  const remote = agent()
    .onRequest('initialize', () => ({
      protocolVersion: 1,
      agentCapabilities: {
        mcpCapabilities: { http: true },
        sessionCapabilities: { close: {}, resume: {} },
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
    }))
    .onRequest('session/new', ({ params }) => {
      const mcp = params.mcpServers[0]
      if (!mcp || !('type' in mcp) || mcp.type !== 'http') throw new Error('Expected HTTP MCP')
      expect(params._meta).toEqual({ antigravity: { systemPrompt: { append: persona } } })
      const sessionId = 'test-' + endpoints.size
      endpoints.set(sessionId, mcp)
      return { sessionId }
    })
    .onRequest('session/resume', ({ params }) => {
      const next = params.mcpServers?.[0]
      if (!next || !('type' in next) || next.type !== 'http') throw new Error('Expected fresh HTTP MCP')
      const original = endpoints.get(params.sessionId)
      if (!original) throw RequestError.resourceNotFound(params.sessionId)
      if (original.headers[0]?.value === next.headers[0]?.value) throw new Error('Expected credential rotation')
      endpoints.set(params.sessionId, next)
      return {}
    })
    .onRequest('session/prompt', async ({ params, client }) => {
      const sessionId = params.sessionId
      const endpoint = endpoints.get(sessionId)!
      const first = params.prompt[0]
      if (first?.type !== 'text') throw new Error('Expected text')
      const text = first.text
      prompts.push(text)
      await client.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '内部轨迹' } },
      })
      if (text.endsWith('等补充')) {
        started.resolve()
        await initialDone.promise
        return { stopReason: 'end_turn' }
      }
      if (text.endsWith('新条件')) {
        initialDone.resolve()
        await unblock.promise
        await invoke(endpoint, 'send_channel_message', { text: '已采纳' })
        return { stopReason: 'end_turn' }
      }
      if (text.includes('更正一下')) {
        steered.add(sessionId)
        return { stopReason: 'end_turn' }
      }
      if (text.includes('read_observation')) {
        await client.notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'lookup',
            title: '观测',
            name: 'call_mcp_tool',
            status: 'in_progress',
          },
        })
        const data = await invoke(endpoint, 'read_observation', {})
        if (cancelled.delete(sessionId)) return { stopReason: 'cancelled' }
        const key = /星轨-\d+/u.exec(JSON.stringify(data.content))?.[0]
        if (!key || !steered.has(sessionId)) throw new Error('Missing observation or steering')
        await client.notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'lookup', status: 'completed' },
        })
        await invoke(endpoint, 'send_channel_message', { text: '蓝-' + key })
        return { stopReason: 'end_turn' }
      }
      if (text.endsWith('发完待机')) {
        await invoke(endpoint, 'send_channel_message', { text: '已发送' })
        started.resolve()
        await unblock.promise
        return { stopReason: 'end_turn' }
      }
      if (text.endsWith('阻塞')) {
        started.resolve()
        await unblock.promise
        expect((await invoke(endpoint, 'send_channel_message', { text: '取消后迟到的消息' })).isError).toBe(true)
        return { stopReason: 'cancelled' }
      }
      if (text.endsWith('无工具')) return { stopReason: 'end_turn' }
      if (text.endsWith('静默')) {
        const answer = await client.request('session/request_permission', {
          sessionId,
          toolCall: { toolCallId: 'shell' },
          options: [{ kind: 'allow_once', optionId: 'yes', name: '允许' }],
        })
        expect(answer.outcome.outcome).toBe('cancelled')
        await invoke(endpoint, 'finish_channel_turn', {})
      } else {
        if (text.endsWith('修正参数')) {
          // agy may discover the tool but fail to read its schema under the file deny rule.
          const invalid = await invoke(endpoint, 'send_channel_message', {})
          expect(invalid.isError).toBe(true)
          expect(invalid.content).toHaveProperty('0.text', expect.stringContaining('text:'))
          for (const id of ['read', 'send', 'send']) {
            await client.notify('session/update', {
              sessionId,
              update: { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed' },
            })
          }
        }
        const key = /「((?:星图|月影)-\d+)」/u.exec(text)?.[1]
        if (key) keys.set(sessionId, key)
        const result = await invoke(endpoint, 'send_channel_message', { text: keys.get(sessionId) ?? text })
        expect(result.isError).not.toBe(true)
        if (text.endsWith('已发未返回')) {
          started.resolve()
          await unblock.promise
          return { stopReason: 'cancelled' }
        }
        expect((await invoke(endpoint, 'send_channel_message', { text: '重复' })).isError).toBe(true)
      }
      return { stopReason: 'end_turn' }
    })
    .onNotification('session/cancel', ({ params }) => {
      cancelled.add(params.sessionId)
      unblock.resolve()
    })
    .onRequest('session/close', () => ({}))
  return { remote, endpoints, prompts, started, unblock }
}

it('runs the exact live conversation against a scripted ACP peer and a real MCP client', async () => {
  const { remote, prompts } = fixture()
  await withLab(remote, checkConversation)
  expect(prompts).toHaveLength(2)
  expect(prompts[1]).not.toContain('星图-')
})

it('allows a corrected MCP call after missing text, counts distinct failures and delivers once', async () => {
  const { remote } = fixture()
  await withLab(remote, async ({ driver, first, receive, adapter }) => {
    const id = await receive(first, '修正参数')
    await driver.whenIdle(id)
    expect(adapter.deliveries).toHaveLength(1)
    await receive(first, '下一轮')
    await driver.whenIdle(id)
    expect(driver.turns.map((t) => [t.response, t.failedTools])).toEqual([
      ['sent', 2],
      ['sent', 0],
    ])
    expect(adapter.deliveries).toHaveLength(2)
  })
})

it('uses the real channel outbox with distinct, revocable MCP capabilities per Episode', async () => {
  const { remote, endpoints } = fixture()
  await withLab(remote, async ({ receive, first, second, driver, adapter, repository, runtime }) => {
    const a = await receive(first, '北星')
    const b = await receive(second, '南星')
    await Promise.all([driver.whenIdle(a), driver.whenIdle(b)])
    expect(a).not.toEqual(b)
    expect(adapter.deliveries).toHaveLength(2)
    for (const [channelId, text] of [
      [first, '北星'],
      [second, '南星'],
    ] as const) {
      const delivery = adapter.deliveries.find((d) => d.channelId === channelId)!
      expect(delivery.parts).toEqual([{ type: 'text', text: '频道成员说：' + text }])
      expect(repository.getChannelHistoryEntryByLogicalMessageId(channelId, delivery.logicalMessageId)?.source).toEqual(
        'outbound-intent',
      )
    }
    expect(driver.updates.get('agent_message_chunk')).toBe(2)
    const [one, two] = [...endpoints.values()]
    const wrong = await fetch(one!.url, { method: 'POST', headers: { authorization: two!.headers[0]!.value } })
    expect(wrong.status).toBe(403)
    await runtime.clearBinding(first)
    await expect(fetch(one!.url)).rejects.toThrow()
    expect(driver.sessionStatus(b)).toBe('idle')
  })
})
it('does not forward text, silently grant permissions or treat finish as a delivery', async () => {
  const { remote } = fixture()
  await withLab(remote, async ({ receive, first, driver, adapter }) => {
    const id = await receive(first, '静默')
    await driver.whenIdle(id)
    expect(driver.denied).toBe(1)
    expect(driver.turns[0]?.response).toBe('finished')
    await receive(first, '无工具')
    await expect(driver.whenIdle(id)).rejects.toThrow('缺少通信工具回执')
    expect(adapter.deliveries).toHaveLength(0)
    expect(driver.snapshot(id).turns.at(-1)).toMatchObject({
      responseState: 'protocol-failed',
      producedReply: false,
      state: 'unreplied',
    })
    await receive(first, '新一轮')
    await driver.whenIdle(id)
    expect(adapter.deliveries).toHaveLength(1)
  })
})
it('queues arrivals without blocking the lane and holds them across an explicit stop', async () => {
  const { remote, prompts, started } = fixture()
  await withLab(remote, async ({ receive, first, driver, adapter, runtime }) => {
    const id = await receive(first, '阻塞')
    await started.promise
    await receive(first, '排队')
    const pending = driver.listPendingAdmissions(id)
    expect(pending).toHaveLength(1)
    expect(driver.findAdmissionMessage(id, pending[0]!.admissionId)).toBeDefined()
    expect(prompts).toHaveLength(1)
    expect(await runtime.stopCurrentTurn(first)).toMatchObject({ retainedPending: 1 })
    expect(driver.sessionStatus(id)).toBe('idle')
    expect(adapter.deliveries).toHaveLength(0)
    expect(await receive(first, '继续')).toBe(id)
    await driver.whenIdle(id)
    expect(prompts).toEqual(['频道成员说：阻塞', '频道成员说：排队', '频道成员说：继续'])
    expect(adapter.deliveries).toHaveLength(2)
  })
})
it('recognizes a regional eligibility rejection separately from verification and timeouts', () => {
  const message =
    'Error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.'
  expect(usageStatus(1, message)).toBe('region-unavailable')
  expect(usageStatus(1, 'Your current account is not eligible for Antigravity.')).toBe('ineligible')
  expect(usageStatus(null, '', 'ETIMEDOUT')).toBe('timeout')
})

it('distinguishes account verification from missing login without returning account details', () => {
  expect(
    usageStatus(1, 'Eligibility check failed. Verify your account to continue. https://example.invalid/verify'),
  ).toBe('verification-required')
  expect(usageStatus(1, 'not signed in')).toBe('login-required')
  expect(usageStatus(1, 'SUBSCRIPTION_REQUIRED')).toBe('license-required')
  expect(usageStatus(null, '')).toBe('unconfirmed')
  expect(usageStatus(0, '{}')).toBe('available')
  expect(dockerArgs('check').slice(-2)).toEqual(['usage', '--json'])
})

it('never mounts the host HOME, project or local agy and runs the empty probe offline', () => {
  expect(trialSettings.permissions.allow).toEqual([
    'mcp(nekro_nxt/send_channel_message)',
    'mcp(nekro_nxt/finish_channel_turn)',
  ])
  expect(trialSettings.permissions.deny).toContain('command(*)')
  for (const mode of ['probe', 'live', 'login', 'check'] as const) {
    const args = dockerArgs(mode)
    expect(args).not.toContain('-v')
    expect(args.filter((a) => a.startsWith('type='))).toEqual(
      mode === 'probe' ? [] : ['type=volume,src=nxt-agy-lab-profile,dst=/profile'],
    )
    expect(args.filter((arg) => arg.startsWith('--env'))).toEqual(['--env=HOME=/profile'])
    expect(args).not.toContain('--dangerously-skip-permissions')
    if (mode === 'probe') expect(args).toContain('none')
  }
})

it('keeps steering and cancellation scoped and reconnects both channels with fresh MCP credentials', async () => {
  const { remote } = fixture()
  const reports: Record<string, unknown>[] = []
  await checkScenario(
    (run) => run(remote),
    (report) => reports.push(report),
  )
  expect(reports).toMatchObject([
    { parallel: true, phases: ['using-tool', 'using-tool'] },
    { early: [['steer', 'end_turn']] },
    { firstTurn: 'fulfilled' },
    { cancelledBeforeRelease: true, steered: true, stop: 'stopped', pending: 1, deliveries: 1 },
    { resumed: 2, isolated: true, pending: 0, deliveries: 2 },
  ])
})
it('keeps the previous MCP endpoint retired after recovery without sending already delivered messages', async () => {
  const { remote, endpoints, prompts } = fixture()
  await withTrialFiles(async (directory) => {
    let old: McpServerHttp
    await withLab(
      remote,
      async ({ driver, first, receive }) => {
        const id = await receive(first, '观测')
        await driver.whenIdle(id)
        old = [...endpoints.values()][0]!
        expect(driver.snapshot(id).turns[0]).toMatchObject({ producedReply: true, responseState: 'sent' })
      },
      { directory },
    )
    await withLab(
      remote,
      async ({ driver, adapter, first, session }) => {
        expect(driver.sessionStatus(session(first))).toBe('idle')
        expect(adapter.deliveries).toHaveLength(0)
        expect(prompts).toHaveLength(1)
        const current = [...endpoints.values()][0]!
        const stale = await fetch(current.url, { method: 'POST', headers: { authorization: old.headers[0]!.value } })
        expect(stale.status).toBe(403)
        if (current.url !== old.url) await expect(fetch(old.url)).rejects.toThrow()
      },
      { directory },
    )
  })
})

it('does not go idle when agy completes the original request before its steering request', async () => {
  const { remote, started, unblock } = fixture()
  await withLab(
    remote,
    async ({ driver, first, receive, adapter }) => {
      const id = await receive(first, '等补充')
      await started.promise
      try {
        await receive(first, '新条件')
        await vi.waitFor(() => expect(driver.responses[0]).toMatchObject({ request: 'initial', stop: 'end_turn' }))
        expect(driver.sessionStatus(id)).toBe('running')
        expect(driver.snapshot(id).turns[0]?.inputs).toHaveLength(2)
        expect(adapter.deliveries).toHaveLength(0)
      } finally {
        unblock.resolve()
      }
      await driver.whenIdle(id)
      expect(adapter.deliveries).toHaveLength(1)
      expect(driver.turns).toHaveLength(1)
      expect(driver.snapshot(id).turns[0]).toMatchObject({ responseState: 'sent', producedReply: true })
    },
    { steer: () => true },
  )
})

it('keeps a confirmed delivery across a crash snapshot and never resubmits the uncertain prompt', async () => {
  const { remote, started, prompts } = fixture()
  await withTrialFiles(async (directory) => {
    const recovered = join(directory, 'recovered')
    await mkdir(recovered)
    await withLab(
      remote,
      async ({ driver, first, receive, adapter, runtime }) => {
        const id = await receive(first, '已发未返回')
        await started.promise
        expect(adapter.deliveries).toHaveLength(1)
        await receive(first, '尚未提交')
        expect(driver.listPendingAdmissions(id)).toHaveLength(1)
        // Copy both committed databases at the same checkpoint, before either side can see cancellation.
        for (const file of ['core.sqlite', 'trial.sqlite']) {
          const db = new DatabaseSync(join(directory, file))
          try {
            db.prepare('VACUUM INTO ?').run(join(recovered, file))
          } finally {
            db.close()
          }
        }
        await runtime.stopCurrentTurn(first)
      },
      { directory },
    )
    await withLab(
      remote,
      async ({ driver, first, session, receive, repository, adapter }) => {
        const id = session(first)
        expect(driver.uncertainCount(id)).toBe(1)
        expect(driver.listPendingAdmissions(id)).toHaveLength(1)
        expect(adapter.deliveries).toHaveLength(0)
        expect(repository.listChannelHistory(first).filter((e) => e.source === 'outbound-intent')).toHaveLength(1)
        await receive(first, '恢复')
        await driver.whenIdle(id)
        expect(prompts).toEqual(['频道成员说：已发未返回', '频道成员说：尚未提交', '频道成员说：恢复'])
        expect(adapter.deliveries).toHaveLength(2)
      },
      { directory: recovered },
    )
  })
})

it('shows delivery unknown without claiming a successful reply or retrying', async () => {
  const { remote } = fixture()
  await withLab(remote, async ({ driver, first, receive, adapter }) => {
    adapter.queueReceipt({ status: 'unknown', message: '未收到平台回执' })
    const id = await receive(first, '一次发送')
    await driver.whenIdle(id)
    const projection = ChannelRuntimeProjectionSchema.parse(driver.snapshot(id))
    expect(projection.turns[0]).toMatchObject({ responseState: 'sent', producedReply: false })
    expect(projection.turns[0]?.steps[0]?.tools[0]).toMatchObject({ deliveryState: 'unknown', wroteToChannel: false })
    expect(adapter.deliveries).toHaveLength(1)
    expect(JSON.stringify(projection)).not.toContain('内部轨迹')
  })
})

it('clears an Episode without restoring its agent memory into a fresh one', async () => {
  const { remote } = fixture()
  await withLab(remote, async ({ driver, first, receive, runtime, adapter }) => {
    const id = await receive(first, '「星图-54632」')
    await driver.whenIdle(id)
    await runtime.resetEpisode(driver.turns[0]!.episodeId, 'clear')
    const next = await receive(first, '重新开始')
    await driver.whenIdle(next)
    expect(id).not.toBe(next)
    expect(adapter.deliveries.at(-1)?.parts).toEqual([{ type: 'text', text: '频道成员说：重新开始' }])
  })
})

it('keeps a later required admission separate once the first reply has been sent', async () => {
  const { remote, started, unblock, prompts } = fixture()
  await withLab(
    remote,
    async ({ driver, first, receive, adapter }) => {
      const id = await receive(first, '发完待机')
      await started.promise
      try {
        await receive(first, '新的提问')
        expect(driver.snapshot(id).pendingInjectCount).toBe(1)
        expect(prompts).toHaveLength(1)
      } finally {
        unblock.resolve()
      }
      await driver.whenIdle(id)
      expect(driver.turns.map((t) => t.response)).toEqual(['sent', 'sent'])
      expect(adapter.deliveries).toHaveLength(2)
    },
    { steer: () => true },
  )
})

it('rejects unavailable remote sessions without silently replacing them or replaying input', async () => {
  const { remote, prompts, endpoints } = fixture()
  await withTrialFiles(async (directory) => {
    await withLab(
      remote,
      async ({ driver, receive, first }) => {
        await driver.whenIdle(await receive(first, '一次发送'))
      },
      { directory },
    )
    endpoints.clear()
    await expect(
      withLab(remote, () => Promise.reject(new Error('unexpected recovery')), { directory }),
    ).rejects.toMatchObject({ code: -32002 })
    expect(endpoints.size).toBe(0)
    expect(prompts).toHaveLength(1)
  })
})

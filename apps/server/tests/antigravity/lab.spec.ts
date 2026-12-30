import { AdapterOutboundPlanError } from '@nekro-nxt/adapter-sdk'
import { createChannelAssetFromBytes } from '../../src/index.js'
import sharp from 'sharp'
import { encodeSpeechWav } from '../../src/speech-audio.js'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { mkdir, rm } from 'node:fs/promises'
import { ChannelRuntimeProjectionSchema } from '@nekro-nxt/contracts'
import { agent, RequestError, type ContentBlock, type McpServerHttp } from '@agentclientprotocol/sdk'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { expect, it, vi } from 'vitest'
import { checkScenario } from './scenario.js'
import { withLab, checkConversation, checkGroup, withTrialFiles } from './lab.js'
import { dockerArgs, trialSettings, usageStatus } from './container.js'
import { persona } from './lab.js'
import { communicationPolicy } from '../../src/antigravity/channel.js'

async function invoke(endpoint: McpServerHttp, name: string, args: Record<string, unknown>) {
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

type Script = (endpoint: McpServerHttp, text: string, blocks: ContentBlock[]) => Promise<void>
function fixture(script?: Script) {
  const endpoints = new Map<string, McpServerHttp>()
  const prompts: string[] = []
  const keys = new Map<string, string>()
  const started = checkpoint()
  const unblock = checkpoint()
  const initialDone = checkpoint()
  const steered = new Set<string>()
  const cancelled = new Set<string>()
  let sessionSequence = 0
  const remote = agent()
    .onRequest('initialize', () => ({
      protocolVersion: 1,
      agentCapabilities: {
        mcpCapabilities: { http: true },
        promptCapabilities: { image: true, audio: true },
        sessionCapabilities: { close: {}, resume: {} },
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
    }))
    .onRequest('session/new', ({ params }) => {
      const mcp = params.mcpServers[0]
      if (!mcp || !('type' in mcp) || mcp.type !== 'http') throw new Error('Expected HTTP MCP')
      if (!script)
        expect(params._meta).toEqual({
          antigravity: {
            systemPrompt: {
              append: communicationPolicy + '\n网页搜索已关闭。\n此智能体未开启子对话，请自行处理任务。\n' + persona,
            },
          },
        })
      const sessionId = 'test-' + sessionSequence++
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
      if (script) {
        await client.notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'usage_update', size: 8000, used: 420 },
        })
        await script(endpoint, first.text, params.prompt)
        return { stopReason: 'end_turn' }
      }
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
      if (text.split('\n')[0]?.endsWith('阻塞')) {
        started.resolve()
        await unblock.promise
        expect((await invoke(endpoint, 'send_channel_message', { text: '取消后迟到的消息' })).isError).toBe(true)
        return { stopReason: 'cancelled' }
      }
      if (text.endsWith('无工具') || text.startsWith('刚才没有收到频道通信回执')) return { stopReason: 'end_turn' }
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
        expect((await invoke(endpoint, 'send_channel_message', { text: keys.get(sessionId) ?? text })).isError).toBe(
          true,
        )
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
      expect(delivery.parts[0]).toHaveProperty('text', expect.stringContaining('：' + text))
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
    expect(driver.responses.filter((r) => r.request === 'correction')).toHaveLength(2)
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
    expect(prompts.map((p) => p.split('：').at(-1))).toEqual(['阻塞', '排队', '继续'])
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
  expect(trialSettings.permissions.allow).toHaveLength(11)
  expect(trialSettings.permissions.allow).toEqual(
    expect.arrayContaining(['mcp(nekro_nxt/send_channel_message)', 'mcp(nekro_nxt/finish_channel_turn)']),
  )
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
        expect(prompts.map((p) => p.split('：').at(-1))).toEqual(['已发未返回', '尚未提交', '恢复'])
        expect(adapter.deliveries).toHaveLength(2)
      },
      { directory: recovered },
    )
  })
})

it('allows correction after a rejected plan and keeps the adapter diagnostic private', async () => {
  const { remote } = fixture(async (endpoint) => {
    const failed = await invoke(endpoint, 'send_channel_message', { text: '引用示例' })
    expect(failed.isError).toBe(true)
    expect(JSON.stringify(failed.content)).toContain('去掉 replyTo')
    expect(JSON.stringify(failed.content)).not.toContain('private-fixture')
    expect((await invoke(endpoint, 'send_channel_message', { text: '改为文字' })).isError).not.toBe(true)
  })
  await withLab(remote, async ({ adapter, first, receive, driver }) => {
    const plan = vi
      .fn()
      .mockRejectedValueOnce(new AdapterOutboundPlanError('quote', 'private-fixture'))
      .mockResolvedValueOnce([{ parts: [{ type: 'text', text: '改为文字' }] }])
    Object.defineProperty(adapter, 'planOutbound', { value: plan })
    const id = await receive(first, '请回复')
    await driver.whenIdle(id)
    expect(adapter.deliveries).toHaveLength(1)
    const tools = driver.snapshot(id).turns[0]?.steps[0]?.tools
    expect(tools?.map((tool) => tool.deliveryState)).toEqual(['failed', 'sent'])
    expect(JSON.stringify(tools)).not.toContain('private-fixture')
  })
})

it('prevents a second send after a committed delivery loses its receipt', async () => {
  const { remote } = fixture(async (endpoint) => {
    const result = await invoke(endpoint, 'send_channel_message', { text: '一次' })
    expect(JSON.stringify(result.content)).toContain('请勿重发')
    expect((await invoke(endpoint, 'send_channel_message', { text: '再次' })).isError).toBe(true)
  })
  await withLab(remote, async ({ repository, adapter, first, receive, driver }) => {
    vi.spyOn(repository, 'recordDeliveryReceipt').mockImplementationOnce(() => {
      throw new Error('private-storage-error')
    })
    const id = await receive(first, '问题')
    await driver.whenIdle(id)
    expect(driver.turns[0]?.response).toBe('unknown')
    expect(adapter.deliveries).toHaveLength(1)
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
    expect(adapter.deliveries.at(-1)?.parts[0]).toHaveProperty('text', expect.stringContaining('：重新开始'))
    expect(JSON.stringify(adapter.deliveries.at(-1)?.parts)).not.toContain('星图-54632')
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

it('replaces an explicitly missing remote without replaying input and records recovery', async () => {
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
    await withLab(
      remote,
      async ({ driver }) => {
        expect([...driver.sessions.values()].some((s) => s.recovered)).toBe(true)
        await Promise.resolve()
      },
      { directory },
    )
    expect(endpoints.size).toBe(1)
    expect(prompts).toHaveLength(1)
  })
})

it('reads a scoped text attachment and quotes and mentions the right member using the live group scenario', async () => {
  const { remote } = fixture(async (endpoint, text) => {
    const assetId = /ast_\w+/.exec(text)?.[0]
    const memberId = /mbr_\w+/.exec(text)?.[0]
    const replyTo = /msg_\w+/.exec(text)?.[0]
    const result = await invoke(endpoint, 'asset_read_text', { assetId })
    const code = /晨星-\d+/u.exec(JSON.stringify(result.content))?.[0]
    await invoke(endpoint, 'send_channel_message', { replyTo, parts: [{ type: 'mention', memberId }, { text: code }] })
  })
  await withLab(remote, async (lab) => {
    expect(await checkGroup(lab)).toEqual({ read: true, mentioned: true, replied: true, delivered: true })
    const projection = ChannelRuntimeProjectionSchema.parse(lab.driver.snapshot(lab.session(lab.first)))
    expect(projection.occupancy).toMatchObject({ projectedTokens: 420, contextWindow: 8000 })
  })
})

it('pages channel text without splitting Unicode and explains invalid direct tool arguments', async () => {
  let assetId = ''
  const body = '夜'.repeat(1499) + '🌠' + '星'.repeat(22000) + '尾'
  const { remote } = fixture(async (endpoint) => {
    const read = async (args: Record<string, unknown>) => {
      const result = await invoke(endpoint, 'asset_read_text', { assetId, ...args })
      expect(result.isError).not.toBe(true)
      const part = result.content[0]
      if (part?.type !== 'text') throw new Error('Missing text')
      return part.text
    }
    expect(await read({})).toMatch(/nextOffset=1500.*\n夜{1499}🌠$/u)
    expect(await read({ offset: 1500, limit: 2 })).toMatch(/nextOffset=1502.*\n星星$/u)
    expect(await read({ offset: 23500 })).toBe('〔已到文末〕\n尾')
    for (const args of [{ offset: -1 }, { limit: 0 }, { limit: 1501 }, { offset: 23502 }, { startLine: 1 }]) {
      const result = await invoke(endpoint, 'asset_read_text', { assetId, ...args })
      expect(result.isError).toBe(true)
    }
    for (const args of [{ before: 1, from: '星空' }, { beforeSourceId: 'solo' }]) {
      const bad = await invoke(endpoint, 'conversation_history_read', args)
      expect(bad.isError).toBe(true)
      expect(JSON.stringify(bad.content)).toContain('beforeOccurredAt')
    }
    await invoke(endpoint, 'finish_channel_turn', {})
    const late = await invoke(endpoint, 'asset_read_text', { assetId })
    expect(late.isError).toBe(true)
    expect(JSON.stringify(late.content)).toContain('本轮已结束')
  })
  await withLab(remote, async ({ first, receive, driver, assets, repository }) => {
    assetId = (
      await createChannelAssetFromBytes({
        channelId: first,
        assets: repository,
        assetService: assets,
        bytes: Buffer.from(body),
      })
    ).assetId
    await driver.whenIdle(await receive(first, '读附件'))
  })
})

it('serializes distinct sends, rejects duplicates, caps a turn, and closes it explicitly', async () => {
  const { remote } = fixture(async (endpoint) => {
    const send = (text: string) => invoke(endpoint, 'send_channel_message', { text })
    expect((await send('第一条')).isError).not.toBe(true)
    expect((await send('第一条')).isError).toBe(true)
    for (const text of ['二', '三', '四', '五']) expect((await send(text)).isError).not.toBe(true)
    expect((await send('六')).isError).toBe(true)
    await invoke(endpoint, 'finish_channel_turn', {})
    expect((await send('迟到')).isError).toBe(true)
  })
  await withLab(remote, async ({ driver, receive, first, adapter }) => {
    const id = await receive(first, '分开发')
    await driver.whenIdle(id)
    expect(adapter.deliveries.map((d) => d.parts[0])).toEqual(
      ['第一条', '二', '三', '四', '五'].map((text) => ({ type: 'text', text })),
    )
    expect(new Set(adapter.deliveries.map((d) => d.logicalMessageId)).size).toBe(5)
    expect(driver.snapshot(id).turns[0]).toMatchObject({ producedReply: true, responseState: 'sent' })
  })
})

it('rejects cross-channel targets, reads only own history and enforces the notes lock', async () => {
  let foreignMember = '',
    foreignMessage = '',
    foreignFile = ''
  const { remote } = fixture(async (endpoint, text) => {
    if (text.includes('远处')) {
      await invoke(endpoint, 'send_channel_message', { text: '远处的口令' })
      return
    }
    for (const args of [
      { replyTo: foreignMessage, text: '跨频道' },
      { parts: [{ type: 'mention', memberId: foreignMember }] },
      { parts: [{ type: 'quote', messageId: foreignMessage }] },
      { parts: [{ type: 'file', assetId: foreignFile }] },
      { text: '不能指定目标', channelId: 'other' },
    ])
      expect((await invoke(endpoint, 'send_channel_message', args)).isError).toBe(true)
    for (const [name, args] of [
      ['asset_read_text', { assetId: foreignFile }],
      ['notes_update', { text: '写入失败' }],
      ['notes_update', { text: '写入失败', about: foreignMember }],
      ['retract_channel_message', { logicalMessageId: foreignMessage }],
      ['nudge_channel_member', { memberId: foreignMember }],
    ] as const)
      expect((await invoke(endpoint, name, args)).isError).toBe(true)
    expect(JSON.stringify((await invoke(endpoint, 'conversation_history_read', { sender: '小夏' })).content)).toContain(
      '星盘',
    )
    expect(
      JSON.stringify((await invoke(endpoint, 'conversation_history_search', { query: '口令' })).content),
    ).not.toContain('远处')
    await invoke(endpoint, 'finish_channel_turn', {})
  })
  await withLab(remote, async ({ driver, receive, first, second, member, adapter, assets, repository, context }) => {
    const foreign = member(second, '小夏')
    foreignMember = foreign
    const { assetId } = await createChannelAssetFromBytes({
      channelId: second,
      assets: repository,
      assetService: assets,
      bytes: Buffer.from('附件'),
    })
    foreignFile = assetId
    await driver.whenIdle(await receive(second, '远处', foreign))
    foreignMessage = adapter.deliveries[0]!.logicalMessageId
    context.prompts.saveByAdmin({
      channelId: first,
      kind: 'notes',
      locked: true,
      document: { version: 1, segments: [{ type: 'text', text: '已锁定' }] },
      expectedRevision: 0,
    })
    await driver.whenIdle(await receive(first, '星盘', member(first, '小夏')))
    expect(adapter.deliveries).toHaveLength(1)
    expect(adapter.retractions).toHaveLength(0)
    expect(adapter.nudges).toHaveLength(0)
    expect(context.prompts.current(first, 'notes')?.revision).toBe(1)
  })
})

it('reuses the channel interaction policies and carries notes, quote content and administrator identity into the next input', async () => {
  let count = 0
  const { remote } = fixture(async (endpoint, text) => {
    if (++count === 1) {
      const memberId = /mbr_\w+/.exec(text)?.[0]
      expect((await invoke(endpoint, 'notes_update', { text: '周日观测' })).isError).not.toBe(true)
      expect((await invoke(endpoint, 'notes_update', { text: '喜爱星图', about: memberId })).isError).not.toBe(true)
      expect((await invoke(endpoint, 'nudge_channel_member', { memberId })).isError).not.toBe(true)
      const result = await invoke(endpoint, 'send_channel_message', { text: '临时消息' })
      const logicalMessageId = /msg_\w+/.exec(JSON.stringify(result.content))?.[0]
      expect((await invoke(endpoint, 'retract_channel_message', { logicalMessageId })).isError).not.toBe(true)
    } else {
      for (const expected of ['周日观测', '喜爱星图', '管理员用你的账号', '改在桥边', '引用', '临时消息', '小夏'])
        expect(text).toContain(expected)
      await invoke(endpoint, 'finish_channel_turn', {})
    }
  })
  await withLab(remote, async ({ first, member, receive, driver, runtime, adapter, core }) => {
    const sender = member(first, '小夏')
    const id = await receive(first, '今晚有空吗', sender)
    await driver.whenIdle(id)
    expect(adapter.nudges).toEqual([sender])
    expect(adapter.retractions).toHaveLength(1)
    await runtime.sendAdminConsoleMessage({ channelId: first, parts: [{ type: 'text', text: '改在桥边' }] })
    await receive(
      first,
      [
        { type: 'quote', messageId: adapter.deliveries[0]!.logicalMessageId },
        { type: 'mention', memberId: core.ensureSelfChannelMember(first).id },
        { type: 'text', text: '收到' },
      ],
      sender,
    )
    await driver.whenIdle(id)
    expect(count).toBe(2)
  })
})

it('embeds only authorized media once per input and keeps a text reference when the picture budget is zero', async () => {
  const seen: ContentBlock[][] = []
  let historyId = ''
  const inspected: boolean[] = []
  const { remote } = fixture(async (endpoint, _text, blocks) => {
    seen.push(blocks)
    const view = await invoke(endpoint, 'asset_inspect_image', { assetId: historyId })
    inspected.push(!view.isError && view.content.some((part) => part.type === 'image'))
    await invoke(endpoint, 'finish_channel_turn', {})
  })
  await withLab(remote, async ({ first, second, receive, driver, assets, repository }) => {
    const data = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#208070' } })
      .png()
      .toBuffer()
    const { assetId } = await createChannelAssetFromBytes({
      channelId: first,
      assets: repository,
      assetService: assets,
      bytes: data,
    })
    historyId = assetId
    const audioData = encodeSpeechWav(new Int16Array(1600))
    const audio = await createChannelAssetFromBytes({
      channelId: first,
      assets: repository,
      assetService: assets,
      bytes: audioData,
    })
    const image = { type: 'image' as const, assetId }
    await driver.whenIdle(await receive(first, [image, image, { type: 'audio', assetId: audio.assetId }]))
    expect(seen[0]?.filter((b) => b.type === 'audio')).toHaveLength(1)
    expect(seen[0]?.filter((b) => b.type === 'image')).toEqual([
      { type: 'image', data: data.toString('base64'), mimeType: 'image/png' },
    ])
    repository.saveChannelContextPolicy(
      first,
      { backlogImages: 0, backlogTextChars: 1000, idleReviewMinutes: 0 },
      Date.now(),
    )
    await driver.whenIdle(await receive(first, [image]))
    expect(seen[1]).toHaveLength(1)
    expect(seen[1]?.[0]).toHaveProperty('text', expect.stringContaining(assetId))
    expect(repository.canAccessAsset(assetId, second)).toBe(false)
    await driver.whenIdle(await receive(second, '查阅图片'))
    expect(inspected).toEqual([true, true, false])
    const lost = await createChannelAssetFromBytes({
      channelId: second,
      assets: repository,
      assetService: assets,
      bytes: data,
    })
    await rm(assets.blobPath(repository.getAssetById(lost.assetId)!))
    await driver.whenIdle(
      await receive(second, [
        { type: 'text', text: '保留正文' },
        { type: 'image', assetId: lost.assetId },
      ]),
    )
    expect(seen[3]?.[0]).toHaveProperty('text', expect.stringContaining('暂时无法读取'))
    expect(seen[3]?.[0]).toHaveProperty('text', expect.stringContaining('保留正文'))
    expect(JSON.stringify(driver.snapshot('acp-' + driver.turns[0]!.episodeId))).not.toContain(data.toString('base64'))
  })
})

it('keeps compatible revisions in place and hands only the prior channel transcript to a new persona', async () => {
  const seen: string[] = []
  const { remote, endpoints } = fixture(async (endpoint, text) => {
    seen.push(text)
    await invoke(endpoint, 'send_channel_message', { text: '确认收到' })
  })
  await withTrialFiles(async (directory) => {
    await withLab(
      remote,
      async ({ first, second, receive, driver, core, repository }) => {
        const current = core.listAgents()[0]!
        const id = await receive(first, '明天带望远镜')
        await driver.whenIdle(id)
        await driver.whenIdle(await receive(second, '无关频道的秘密'))
        const agentId = current.definition.id
        const renamed = core.reviseAgent(agentId, current.revision.id, {
          displayName: '小月',
          model: current.revision.model,
          persona: current.revision.persona,
        })
        expect(await receive(first, '还有星盘')).toBe(id)
        await driver.whenIdle(id)
        expect(driver.sessions.get(id)?.owner.agentRevisionId).toBe(renamed.revision.id)
        core.reviseAgent(agentId, renamed.revision.id, {
          displayName: '小月',
          model: current.revision.model,
          persona: '你是新记录员。',
        })
        const next = await receive(first, '之前要带什么')
        await driver.whenIdle(next)
        expect(next).not.toBe(id)
        expect(endpoints.size).toBe(3)
        expect(repository.getEpisodeHandoffTo(driver.turns.at(-1)!.episodeId)?.model).toBe('channel-excerpt')
        for (const phrase of ['明天带望远镜', '还有星盘', '确认收到', '之前要带什么'])
          expect(seen.at(-1)).toContain(phrase)
        expect(seen.at(-1)).not.toContain('无关频道的秘密')
        expect(seen.at(-1)).not.toContain('内部轨迹')
      },
      { directory },
    )
    await withLab(
      remote,
      async ({ driver, first, receive }) => {
        await driver.whenIdle(await receive(first, '再次提问'))
        expect(seen.at(-1)).not.toContain('上个会话')
      },
      { directory },
    )
  })
})

it('carries an unconsumed manual compaction to the first input after restart, once', async () => {
  const seen: string[] = []
  const { remote } = fixture(async (endpoint, text) => {
    seen.push(text)
    await invoke(endpoint, 'finish_channel_turn', {})
  })
  await withTrialFiles(async (directory) => {
    await withLab(
      remote,
      async ({ first, driver, receive, runtime }) => {
        await driver.whenIdle(await receive(first, '周末有流星雨'))
        await runtime.resetEpisode(driver.turns[0]!.episodeId, 'compact')
      },
      { directory },
    )
    await withLab(
      remote,
      async ({ first, driver, receive }) => {
        await driver.whenIdle(await receive(first, '上次说了什么'))
        await driver.whenIdle(await receive(first, '之后呢'))
        expect(seen[1]).toContain('周末有流星雨')
        expect(seen[2]).not.toContain('周末有流星雨')
      },
      { directory },
    )
  })
})

it('repairs a missing reply within one turn and never retries ambiguous delivery', async () => {
  let attempt = 0
  const { remote } = fixture(async (endpoint) => {
    if (++attempt === 1) return
    await invoke(endpoint, 'send_channel_message', { text: '补充回答' })
    expect((await invoke(endpoint, 'send_channel_message', { text: '不能重发' })).isError).toBe(true)
  })
  await withLab(remote, async ({ adapter, receive, driver, first }) => {
    adapter.queueReceipt({ status: 'unknown', message: '等待回执' })
    const id = await receive(first, '问题')
    await driver.whenIdle(id)
    expect(attempt).toBe(2)
    expect(driver.responses.map((r) => r.request)).toEqual(['initial', 'correction'])
    expect(driver.turns).toHaveLength(1)
    expect(driver.snapshot(id).turns[0]?.producedReply).toBe(false)
    expect(adapter.deliveries).toHaveLength(1)
  })
})

it('transfers a stopped queue to the successor episode once and keeps the queued text out of the excerpt', async () => {
  const { remote, started, prompts } = fixture()
  await withLab(remote, async ({ first, receive, runtime, driver, adapter, repository }) => {
    await receive(first, '阻塞')
    await started.promise
    await receive(first, '尚未回答')
    await runtime.stopCurrentTurn(first)
    const next = await runtime.rolloverEpisode(driver.turns[0]!.episodeId)
    expect(repository.getEpisodeHandoffTo(next.id)?.summary).not.toContain('尚未回答')
    expect(driver.listPendingAdmissions(next.dshSessionId!)).toHaveLength(1)
    await driver.whenIdle(await receive(first, '接着说'))
    expect(prompts.filter((p) => p.includes('尚未回答'))).toHaveLength(1)
    expect(adapter.deliveries).toHaveLength(2)
  })
})

it('applies revision model settings in dependency order and rejects unsupported levels before any inference', async () => {
  const changes: string[] = []
  let endpoint: McpServerHttp
  const configured = (model: string, level: string) => [
    {
      id: 'model',
      name: 'model',
      type: 'select' as const,
      currentValue: model,
      options: [{ group: 'family', name: 'family', options: ['one', 'two'].map((value) => ({ value, name: value })) }],
    },
    {
      id: 'thought_level',
      name: 'thought_level',
      type: 'select' as const,
      currentValue: level,
      options: (model === 'two' ? ['low', 'high'] : ['low']).map((value) => ({ name: value, value })),
    },
  ]
  const remote = agent()
    .onRequest('initialize', () => ({
      protocolVersion: 1,
      agentCapabilities: {
        mcpCapabilities: { http: true },
        sessionCapabilities: { close: {} },
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
    }))
    .onRequest('session/new', ({ params }) => {
      const first = params.mcpServers[0]
      if (!first || !('type' in first) || first.type !== 'http') throw new Error('Missing MCP')
      endpoint = first
      return { sessionId: 'fictional', configOptions: configured('one', 'low') }
    })
    .onRequest('session/prompt', async () => {
      await invoke(endpoint, 'finish_channel_turn', {})
      return { stopReason: 'end_turn' }
    })
    .onRequest('session/set_config_option', ({ params }) => {
      changes.push(params.configId)
      return { configOptions: configured('two', params.configId === 'model' ? 'low' : 'high') }
    })
    .onRequest('session/close', () => ({}))
  const selection = { provider: 'nxt:acp:antigravity', model: 'two', reasoningEffort: 'high' }
  await withLab(
    remote,
    async ({ receive, first, driver }) => {
      const id = await receive(first, '测试')
      expect(driver.sessions.get(id)?.settings.map((o) => o.current)).toEqual(['two', 'high'])
      await driver.whenIdle(id)
      expect(driver.turns[0]?.response).toBe('finished')
    },
    { selection },
  )
  expect(changes).toEqual(['model', 'thought_level'])
  await withLab(
    remote,
    async ({ receive, first, driver }) => {
      await expect(receive(first, '未提交')).rejects.toThrow('所选思考强度不可用')
      expect(driver.responses).toHaveLength(0)
      expect(driver.sessions.size).toBe(0)
    },
    { selection: { ...selection, reasoningEffort: 'unsupported' } },
  )
})

it('uses a controlled task clock to fire a scoped reminder once and enforces ownership', async () => {
  let now = Date.now()
  let taskId = ''
  const { remote } = fixture(async (endpoint, text) => {
    if (text.includes('定时任务到期')) {
      expect(text).toContain('观测北斗')
      await invoke(endpoint, 'send_channel_message', { text: '到时间了' })
      return
    }
    if (text.includes('设置提醒')) {
      const result = await invoke(endpoint, 'schedule_create', { label: '观测北斗', delayMinutes: 1 })
      taskId = /job_\w+/.exec(JSON.stringify(result.content))?.[0] ?? ''
      expect(taskId).not.toBe('')
      expect((await invoke(endpoint, 'schedule_pause', { taskId })).isError).not.toBe(true)
      expect((await invoke(endpoint, 'schedule_resume', { taskId })).isError).not.toBe(true)
    } else {
      expect((await invoke(endpoint, 'schedule_delete', { taskId })).isError).toBe(true)
      expect(JSON.stringify((await invoke(endpoint, 'schedule_list', {})).content)).not.toContain(taskId)
    }
    await invoke(endpoint, 'finish_channel_turn', {})
  })
  await withLab(
    remote,
    async ({ driver, receive, first, second, schedule, adapter }) => {
      const id = await receive(first, '设置提醒')
      await driver.whenIdle(id)
      await driver.whenIdle(await receive(second, '查别的频道'))
      expect(schedule!.tasks.list({ channelId: first })[0]?.state).toBe('scheduled')
      await schedule!.scheduler.tick()
      expect(adapter.deliveries).toHaveLength(0)
      now += 61_000
      await Promise.all([schedule!.scheduler.tick(), schedule!.scheduler.tick()])
      await driver.whenIdle(id)
      await schedule!.scheduler.tick()
      expect(adapter.deliveries).toHaveLength(1)
      expect(adapter.deliveries[0]?.channelId).toBe(first)
      expect(schedule!.tasks.list({ channelId: first })[0]?.state).toBe('finished')
    },
    { taskClock: () => now },
  )
})

it('leaves ordinary smart-channel traffic in history once the steering window closes, including after restart', async () => {
  const { remote, started, unblock, prompts } = fixture()
  await withTrialFiles(async (directory) => {
    await withLab(
      remote,
      async ({ first, core, repository, receive, driver, member, runtime }) => {
        const requester = member(first, '小夏')
        const other = member(first, '小林')
        core.replaceBinding({
          channelId: first,
          agentId: repository.getBinding(first)!.agentId,
          triggerPolicy: 'smart',
          responseTiming: { debounceSeconds: 0, attentionWake: false },
        })
        const id = await receive(first, '发完待机', requester, true)
        await started.promise
        try {
          for (let n = 0; n < 28; n++) await receive(first, '旁白' + n + '。', other)
          expect(driver.snapshot(id).pendingInjectCount).toBe(0)
          expect(runtime.listPendingContext(first).items).toEqual([])
        } finally {
          unblock.resolve()
        }
        await driver.whenIdle(id)
        expect(prompts).toHaveLength(1)
        expect(driver.turns).toHaveLength(1)
      },
      { directory, steer: () => true },
    )
    await withLab(
      remote,
      async ({ first, driver, member, receive }) => {
        expect(prompts).toHaveLength(1)
        const id = await receive(first, '请接着说', member(first, '小夏'), true)
        await driver.whenIdle(id)
        expect(prompts).toHaveLength(2)
        expect(prompts[1]).toContain('请接着说')
        expect(prompts[1]).toContain('旁白27。')
        expect(prompts[1]?.match(/旁白\d+。/gu)).toHaveLength(28)
        await driver.whenIdle(await receive(first, '小星今天好', member(first, '小林')))
        expect(prompts).toHaveLength(3)
        expect(prompts[2]).not.toContain('旁白')
      },
      { directory },
    )
  })
})

it('batches successive requests from the same sender and separates another sender', async () => {
  const { remote, started, unblock, prompts } = fixture()
  await withLab(
    remote,
    async ({ first, receive, driver, member, adapter }) => {
      const id = await receive(first, '发完待机')
      await started.promise
      const a = member(first, '小夏')
      const b = member(first, '小林')
      try {
        await receive(first, '甲一', a)
        await receive(first, '甲二', a)
        await receive(first, '乙一', b)
        await receive(first, '无署名一')
        await receive(first, '无署名二')
        expect(driver.snapshot(id).pendingInjectCount).toBe(5)
      } finally {
        unblock.resolve()
      }
      await driver.whenIdle(id)
      expect(prompts).toHaveLength(5)
      expect(prompts[1]).toMatch(/甲一[\s\S]*甲二/u)
      expect(prompts[1]).not.toContain('乙一')
      expect(prompts[2]).toContain('乙一')
      expect(prompts[3]).toContain('无署名一')
      expect(prompts[4]).toContain('无署名二')
      expect(driver.snapshot(id).turns[1]?.inputs?.[0]?.eventCount).toBe(2)
      expect(adapter.deliveries).toHaveLength(5)
    },
    { steer: () => true },
  )
})

it('keeps a burst in order while a single steering request is outstanding', async () => {
  const { remote, started, unblock, prompts } = fixture()
  await withLab(
    remote,
    async ({ driver, first, receive, adapter, member }) => {
      const id = await receive(first, '等补充')
      await started.promise
      const sender = member(first, '小夏')
      const burst = Array.from({ length: 10 }, (_, i) => '后续消息' + i)
      try {
        await receive(first, '新条件')
        await Promise.all(burst.map((text) => receive(first, text, sender)))
        const pending = driver.listPendingAdmissions(id)
        expect(pending.flatMap((a) => a.channelEventIds)).toHaveLength(10)
      } finally {
        unblock.resolve()
      }
      await driver.whenIdle(id)
      expect(
        prompts
          .slice(2)
          .flatMap((p) => p.split('\n'))
          .map((p) => p.split('：').at(-1)),
      ).toEqual(burst)
      expect(driver.responses.filter((r) => r.request === 'steer')).toHaveLength(1)
      expect(adapter.deliveries).toHaveLength(2)
      expect(driver.listPendingAdmissions(id)).toHaveLength(0)
    },
    { steer: () => true },
  )
})

it('drains later questions after two missed corrections and preserves the unanswered projection', async () => {
  const started = checkpoint()
  const done = checkpoint()
  const { remote } = fixture(async (endpoint, text) => {
    if (text.endsWith('首个问题')) {
      started.resolve()
      await done.promise
    } else if (text.endsWith('第二个问题')) {
      await invoke(endpoint, 'send_channel_message', { text: '第二条已回答' })
    }
  })
  await withLab(remote, async ({ receive, driver, first, adapter }) => {
    const id = await receive(first, '首个问题')
    await started.promise
    try {
      await receive(first, '第二个问题')
    } finally {
      done.resolve()
    }
    await driver.whenIdle(id)
    expect(driver.responses.map((r) => r.request)).toEqual(['initial', 'correction', 'correction', 'initial'])
    expect(driver.snapshot(id).turns.map((t) => t.responseState)).toEqual(['protocol-failed', 'sent'])
    expect(adapter.deliveries).toHaveLength(1)
  })
})

it('preserves host and extension annotations for a queued admission without rerunning hooks on recovery', async () => {
  const { remote, prompts, started } = fixture()
  const decided = new Set<string>()
  const note = {
    trigger: 'default' as const,
    hidden: false,
    annotation: '晴天',
    hostAnnotations: [{ label: '转写', text: '集合' }],
  }
  await withTrialFiles(async (directory) => {
    await withLab(
      remote,
      async ({ receive, first, runtime }) => {
        await receive(first, '阻塞')
        await started.promise
        await receive(first, '待处理')
        await runtime.stopCurrentTurn(first)
      },
      {
        directory,
        inboundHooks: {
          covers: () => true,
          decide: ({ event }) => {
            decided.add(event.id)
            return Promise.resolve(note)
          },
          stored: (id) => (decided.has(id) ? note : undefined),
        },
      },
    )
    await withLab(
      remote,
      async ({ first, driver, receive }) => {
        await driver.whenIdle(await receive(first, '再次唤醒'))
        expect(prompts[1]).toContain('待处理')
        expect(prompts[1]).toContain('[转写] 集合')
        expect(prompts[1]).toContain('[扩展标注] 晴天')
        expect(prompts[2]).not.toContain('[扩展标注]')
      },
      { directory },
    )
  })
})

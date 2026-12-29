import type { HookReceiver } from '../../src/antigravity/child-hooks.js'
import { parseArgs } from 'node:util'
import { configureSession, defaultModel, AcpConfigError } from '../../src/antigravity/model.js'
import { execFileSync } from 'node:child_process'
import { client, RequestError } from '@agentclientprotocol/sdk'
import { checkLabAccount, dockerArgs, requireLabProfile, withContainer } from './container.js'

const mode = process.argv[2]
const { values } = parseArgs({
  args: process.argv.slice(3),
  options: { model: { type: 'string' }, 'thought-level': { type: 'string' }, correct: { type: 'boolean' } },
})
if (
  mode !== 'children' &&
  mode !== 'live' &&
  mode !== 'group' &&
  (mode !== 'options' || values.correct) &&
  Object.keys(values).length
)
  throw new AcpConfigError('此试验不支持这些选项。')
const selection = {
  ...defaultModel,
  model: values.model ?? defaultModel.model,
  ...(values['thought-level'] ? { reasoningEffort: values['thought-level'] } : {}),
}
const accountMessages = {
  'region-unavailable':
    'Google 判定当前地区暂不支持 Antigravity。请核对试验账号关联的国家或地区。https://antigravity.google/docs/faq/#geographical-availability',
  ineligible: 'Google 判定试验账号暂不符合 Antigravity 使用条件。请检查账号资格。',
  timeout: '查询试验账号额度超时（20 秒）。',
  'verification-required': 'Google 要求验证试验账号，请在终端运行 acp:trial check 查看验证入口。',
  'login-required': '试验账号未登录，请先运行 acp:trial login。',
  'license-required': 'Google 未确认试验账号的使用许可，请检查账号和方案。',
  unconfirmed: '暂时无法查询试验账号额度。',
  available: '试验账号可以查询额度。',
}
if (mode === 'login') {
  requireLabProfile()
  execFileSync('docker', dockerArgs(mode), { stdio: 'inherit' })
} else if (mode === 'check') {
  const status = checkLabAccount(true)
  console.log(accountMessages[status])
  if (status !== 'available') process.exitCode = 1
} else if (mode === 'probe') {
  await withContainer(mode, (stream) =>
    client().connectWith(stream, async (ctx) => {
      const res = await ctx.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { auth: { terminal: true } },
      })
      console.log(
        JSON.stringify(
          {
            version: res.agentInfo?.version,
            protocol: res.protocolVersion,
            auth: res.authMethods?.map((m) => m.id),
            capabilities: res.agentCapabilities,
          },
          null,
          2,
        ),
      )
      try {
        await ctx.request('session/new', { cwd: '/tmp', mcpServers: [] })
      } catch (e) {
        if (e instanceof RequestError && e.code === -32000) {
          console.log('空白环境已拒绝建会话 (-32000)。')
          return
        }
        throw e
      }
      throw new Error('空白环境意外获得授权，停止试验。')
    }),
  )
} else if (mode === 'children' || mode === 'live' || mode === 'group' || mode === 'scenario' || mode === 'options') {
  try {
    const status = checkLabAccount(false)
    if (status !== 'available' && status !== 'unconfirmed' && status !== 'timeout') {
      console.error(accountMessages[status])
      process.exitCode = 1
    } else if (mode === 'options') {
      await withContainer('live', (stream) =>
        client().connectWith(stream, async (ctx) => {
          await ctx.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
          const opened = await ctx.request('session/new', { cwd: '/tmp', mcpServers: [] })
          try {
            console.log(
              JSON.stringify(
                await configureSession(ctx, opened.sessionId, opened.configOptions ?? [], selection),
                null,
                2,
              ),
            )
          } finally {
            await ctx.request('session/close', { sessionId: opened.sessionId })
          }
        }),
      )
    } else if (mode === 'scenario') {
      const { checkScenario, ScenarioError } = await import('./scenario.js')
      await checkScenario(
        (run) => withContainer(mode, run),
        (facts) => console.log(JSON.stringify(facts)),
      ).catch((error: unknown) => {
        if (error instanceof ScenarioError) console.error(error.message)
        throw error
      })
      console.log('并发、追加、停止和重启试验通过。')
    } else {
      let hook: HookReceiver | undefined
      const { checkConversation, checkGroup, withLab } = await import('./lab.js')
      await withContainer(
        'live',
        (stream) =>
          withLab(
            stream,
            async (lab) => {
              const { driver, adapter } = lab
              try {
                if (mode === 'children') {
                  hook = (event) => driver.hook(event)
                  const current = lab.core.listAgents()[0]!
                  lab.core.reviseAgent(current.definition.id, current.revision.id, {
                    displayName: current.revision.displayName,
                    persona: current.revision.persona,
                    model: selection,
                    capabilities: { subagents: true },
                  })
                  const id = await lab.receive(
                    lab.first,
                    '请使用 invoke_subagent 创建一个名为「验算」的 research 子对话，让它算 13+4，并用 send_message 只把数字汇报给你。等收到后，由你通过 send_channel_message 只发一次这个数字。',
                  )
                  await driver.whenIdle(id)
                  const rows = lab.repository.listSubConversations({ channelId: lab.first })
                  console.log(
                    JSON.stringify({
                      children: rows.length,
                      states: rows.map((r) => r.closeReason),
                      model: !!rows[0]?.model,
                    }),
                  )
                  if (
                    rows.length !== 1 ||
                    rows[0]?.closeReason !== 'completed' ||
                    !rows[0].summary?.includes('17') ||
                    adapter.deliveries.length !== 1 ||
                    !adapter.deliveries[0]?.parts.some((p) => p.type === 'text' && p.text.includes('17'))
                  )
                    throw new Error('子对话没有完成预期汇报。')
                  console.log('原生子对话委派、汇报与频道回执试验通过。')
                  return
                }
                if (mode === 'group') {
                  console.log(JSON.stringify(await checkGroup(lab)))
                  console.log('附件读取、提及和引用回复试验通过。')
                  return
                }
                await checkConversation(lab)
                console.log('两轮虚构口令测试通过。')
              } finally {
                console.log(
                  JSON.stringify({
                    turns: driver.turns.map((t) => [t.stop, t.response]),
                    elapsedMs: driver.turns.map((t) => t.elapsedMs),
                    failedTools: driver.turns.map((t) => t.failedTools),
                    updates: Object.fromEntries(driver.updates),
                    denied: driver.denied,
                    deliveries: adapter.deliveries.length,
                    tools: [...driver.sessions.keys()].flatMap((id) =>
                      driver
                        .snapshot(id)
                        .turns.flatMap((turn) => turn.steps.flatMap((step) => step.tools.map((tool) => tool.name))),
                    ),
                    options: [...driver.options],
                    selected: [...driver.sessions.values()].map((s) =>
                      Object.fromEntries(s.settings.map((o) => [o.id, o.current])),
                    ),
                    occupancy: [...driver.sessions.keys()].map((id) => driver.snapshot(id).occupancy),
                    requests: driver.responses.length,
                  }),
                )
              }
            },
            { selection, corrections: values.correct === true },
          ),
        mode === 'children' ? (event) => hook?.(event) ?? false : undefined,
      )
    }
  } catch (error) {
    console.error(
      error instanceof AcpConfigError
        ? error.message
        : error instanceof RequestError && error.code === -32000
          ? '试验账号未登录 (-32000)，请先运行 acp:trial login。'
          : error instanceof RequestError
            ? `ACP 请求失败 (${error.code})。`
            : '试验没有通过，请检查通信工具和试验环境。',
    )
    process.exitCode = 1
  }
} else throw new Error('请指定 probe、login、check、options、live、group、children 或 scenario。')

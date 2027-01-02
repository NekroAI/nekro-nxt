import { HostApiContracts } from '@nekro-nxt/contracts'
import { expect, test } from '@playwright/test'
import { createOneBotProtocolFixture } from '../../../packages/adapter-onebot-11/tests/protocol-fixture.js'
import { removeProvider, saveProvider } from './fixtures/provider-settings.js'

test('OneBot private channels pick up the peer nickname and keep local labels', async ({ page, request }, testInfo) => {
  const protocol = await createOneBotProtocolFixture()
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  let createdConnectionId: string | undefined
  try {
    const created = await request.post('/api/connections', {
      data: { adapterKey: 'onebot-11', configuration: { endpoint: protocol.endpoint }, credentials: {} },
    })
    expect(created.ok()).toBe(true)
    const { connectionId } = HostApiContracts.createConnection.response.parse(await created.json())
    createdConnectionId = connectionId
    const snapshot = async () =>
      HostApiContracts.snapshot.parseResponse(await (await request.get('/api/snapshot')).json())
    await expect
      .poll(async () => (await snapshot()).connections.find((item) => item.id === connectionId)?.status.state)
      .toBe('connected')
    const channels = async () => (await snapshot()).channels.filter((item) => item.connectionId === connectionId)
    protocol.emitPrivate('peer-a', ' 星河 ')
    await expect.poll(channels).toMatchObject([{ kind: 'direct', displayName: '星河', platformDisplayName: '星河' }])
    const first = (await channels())[0]!
    await page.goto(`/channels/${first.id}`)
    const title = page.getByRole('button', { name: '修改频道名称' })
    await expect(title).toContainText('星河')
    await title.click()
    const input = page.getByRole('textbox', { name: '频道名称', exact: true })
    await input.fill('项目伙伴')
    await input.press('Enter')
    await expect(title).toContainText('项目伙伴')
    protocol.emitPrivate('peer-a', '远山')
    await expect(page.getByText(/^平台名称：远山/u)).toBeVisible()
    await expect(title).toContainText('项目伙伴')
    await page.getByRole('button', { name: '改用平台名称', exact: true }).click()
    await expect(title).toContainText('远山')

    protocol.emitPrivate('peer-b')
    await expect.poll(channels).toHaveLength(2)
    const second = (await channels()).find((item) => item.id !== first.id)!
    await page.goto(`/channels/${second.id}`)
    await expect(title).toContainText('未命名私聊')
    protocol.emitPrivate('peer-b', '青竹')
    await expect(title).toContainText('青竹')
    await page.reload()
    await expect(title).toContainText('青竹')
    await expect.poll(channels).toHaveLength(2)
    await page.screenshot({ path: testInfo.outputPath('private-name-restored.png'), animations: 'disabled' })
    expect(failures).toEqual([])
  } finally {
    await page.goto('about:blank')
    if (createdConnectionId)
      expect(
        (await request.delete(`/api/connections/${createdConnectionId}`, { data: { deleteChannelData: true } })).ok(),
      ).toBe(true)
    await protocol.stop()
  }
})

test('platform updates preserve local names and rebinding preserves the processing feedback choice', async ({
  page,
  request,
}, testInfo) => {
  const protocol = await createOneBotProtocolFixture()
  let createdConnectionId: string | undefined
  const createdAgents: string[] = []
  let providerConfigured = false
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  try {
    const created = await request.post('/api/connections', {
      data: { adapterKey: 'onebot-11', configuration: { endpoint: protocol.endpoint }, credentials: {} },
    })
    expect(created.ok()).toBe(true)
    const { connectionId } = HostApiContracts.createConnection.response.parse(await created.json())
    createdConnectionId = connectionId
    const snapshot = async () =>
      HostApiContracts.snapshot.parseResponse(await (await request.get('/api/snapshot')).json())
    await expect
      .poll(
        async () => (await snapshot()).connections.find((connection) => connection.id === connectionId)?.status.state,
      )
      .toBe('connected')
    const group = `synthetic-group-${Date.now()}`
    protocol.emit(group, '平台初始名称')
    await expect
      .poll(
        async () => (await snapshot()).channels.find((channel) => channel.connectionId === connectionId)?.displayName,
      )
      .toBe('平台初始名称')
    const channel = (await snapshot()).channels.find((candidate) => candidate.connectionId === connectionId)!
    await page.goto(`/channels/${channel.id}`)
    await page.getByRole('button', { name: '修改频道名称' }).click()
    await page.getByRole('textbox', { name: '频道名称', exact: true }).fill('我的频道备注')
    await page.getByRole('textbox', { name: '频道名称', exact: true }).press('Enter')
    await expect
      .poll(async () => (await snapshot()).channels.find((candidate) => candidate.id === channel.id)?.displayName)
      .toBe('我的频道备注')
    protocol.emit(group, '平台更新名称')
    await expect(page.getByText(/^平台名称：平台更新名称/u)).toBeVisible()
    await expect(page.getByRole('button', { name: '修改频道名称' })).toContainText('我的频道备注')
    await page.screenshot({ path: testInfo.outputPath('local-name-preserved.png'), animations: 'disabled' })
    await page.getByRole('button', { name: '改用平台名称', exact: true }).click()
    await expect(page.getByRole('button', { name: '修改频道名称' })).toContainText('平台更新名称')
    protocol.emit(group, '平台再次更新')
    await expect(page.getByRole('button', { name: '修改频道名称' })).toContainText('平台再次更新')
    // A configured synthetic catalog is enough for binding; observe-only never calls the fake model endpoint.
    const saved = await saveProvider(request, 'synthetic-fixture', {
      apiKey: 'synthetic-fixture-key',
      displayName: '虚构模型供应商',
      baseURL: 'https://models.example.test/v1',
      api: 'openai-completions',
      models: [{ id: 'unavailable-test-model', name: '虚构模型', contextWindow: 64_000, maxTokens: 8000 }],
    })
    expect(saved.ok()).toBe(true)
    providerConfigured = true
    const agents = []
    for (const displayName of ['虚构验收智能体甲', '虚构验收智能体乙']) {
      const response = await request.post('/api/agents', {
        data: { displayName, persona: '', model: { provider: 'synthetic-fixture', model: 'unavailable-test-model' } },
      })
      expect(response.ok()).toBe(true)
      agents.push(HostApiContracts.createAgent.response.parse(await response.json()).agentId)
      createdAgents.push(agents[agents.length - 1]!)
    }
    for (const [index, agentId] of agents.entries()) {
      const response = await request.post('/api/bindings', {
        data: {
          channelId: channel.id,
          agentId,
          triggerPolicy: 'observe-only',
          ...(index === 0 ? { processingFeedback: 'off' } : {}),
        },
      })
      expect(response.ok()).toBe(true)
      expect(HostApiContracts.createBinding.response.parse(await response.json()).processingFeedback).toBe('off')
    }
    await page.reload()
    await page.getByRole('button', { name: '展开回复细节' }).click()
    await expect(page.getByRole('switch', { name: '处理中反馈' })).not.toBeChecked()
    await page.screenshot({ path: testInfo.outputPath('rebound-feedback-off.png'), animations: 'disabled' })
    await page.route('**/api/snapshot', async (route) => {
      const response = await route.fetch()
      const body = HostApiContracts.snapshot.parseResponse(await response.json())
      await route.fulfill({
        json: {
          ...body,
          capabilityAvailability: {
            ...body.capabilityAvailability,
            webSearch: {
              ...body.capabilityAvailability.webSearch,
              available: false,
              unavailableReason: '检索状态暂时不可用，请稍后重试。',
            },
          },
        },
      })
    })
    await page.goto(`/agents/${agents[0]}`)
    await page.getByRole('button', { name: '能力', exact: true }).click()
    await expect(page.getByText('检索状态暂时不可用，请稍后重试。', { exact: true })).toBeVisible()
    await expect(page.getByText('搜索凭据', { exact: true })).toHaveCount(0)
    await page.getByText('检索状态暂时不可用，请稍后重试。', { exact: true }).scrollIntoViewIfNeeded()
    await expect(page.getByText('检索状态暂时不可用，请稍后重试。', { exact: true })).toBeInViewport()
    await page.screenshot({ path: testInfo.outputPath('auxiliary-error-local.png'), animations: 'disabled' })
    expect(failures).toEqual([])
  } finally {
    await page.unrouteAll({ behavior: 'wait' })
    await page.goto('about:blank')
    const current = HostApiContracts.snapshot.parseResponse(await (await request.get('/api/snapshot')).json())
    for (const id of createdAgents) {
      const agent = current.agents.find((item) => item.id === id)
      if (agent)
        expect(
          (
            await request.delete(`/api/agents/${id}`, {
              data: {
                expectedCurrentRevisionId: agent.currentRevisionId,
                confirmationName: agent.displayName,
                deleteAutoCreatedBuiltInChannels: true,
                deleteWorkspace: true,
              },
            })
          ).ok(),
        ).toBe(true)
    }
    if (createdConnectionId)
      expect(
        (await request.delete(`/api/connections/${createdConnectionId}`, { data: { deleteChannelData: true } })).ok(),
      ).toBe(true)
    if (providerConfigured) {
      expect((await removeProvider(request, 'synthetic-fixture')).ok()).toBe(true)
    }
    await protocol.stop()
  }
})

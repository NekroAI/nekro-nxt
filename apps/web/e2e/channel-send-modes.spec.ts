import { AxeBuilder } from '@axe-core/playwright'
import { ChannelIdSchema, HostApiContracts, type HostApiRequest, type HostApiResponse } from '@nekro-nxt/contracts'
import { expect, test, type Page } from '@playwright/test'
import { installSnapshotHealthRoutes } from './fixtures/host-release.js'
import {
  productSnapshot,
  externalConnectionId,
  externalChannelId,
  targetAgentId,
  targetChannelId,
} from './fixtures/product-quality.js'
import { installWorkspaceRoutes } from './fixtures/workspace.js'

const otherId = ChannelIdSchema.parse('chn_SecondContact')
const at = 1_725_000_020_000
const cursor = { epoch: 'fixture', sequence: 0 }

async function install(page: Page, proactiveSend: boolean) {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const group = productSnapshot.channels.find(({ id }) => id === externalChannelId)!
  const snapshot = HostApiContracts.snapshot.parseResponse({
    ...productSnapshot,
    channels: [
      ...productSnapshot.channels.filter(({ id }) => id !== externalChannelId),
      ...[externalChannelId, otherId].map((id) => ({
        ...group,
        id,
        platformChannelId: id === otherId ? 'fixture-contact' : group.platformChannelId,
        kind: id === otherId ? 'direct' : 'group',
        displayName: id === otherId ? '示例联系人' : '产品讨论群',
        boundAgentId: targetAgentId,
        bindings: [{ channelId: id, agentId: targetAgentId, triggerPolicy: 'mentioned-or-replied', boundAt: at }],
      })),
    ],
    connections: productSnapshot.connections.map((connection) =>
      connection.id === externalConnectionId
        ? {
            ...connection,
            alias: '示例连接'.repeat(12),
            status: { ...connection.status, proactiveSend },
          }
        : connection,
    ),
  })
  await installSnapshotHealthRoutes(page, snapshot)
  await installWorkspaceRoutes(page, () => snapshot)
  await page.route('**/api/snapshot', (route) => route.fulfill({ json: snapshot }))
  await page.route('**/api/events', (route) =>
    route.fulfill({ contentType: 'text/event-stream', body: 'retry: 10000\n\n' }),
  )
  await page.route('**/api/channels/*/runtime', (route) =>
    route.fulfill({
      json: {
        cursor,
        channelId: new URL(route.request().url()).pathname.split('/')[3],
        agentId: targetAgentId,
        phase: 'idle',
        summary: '智能体当前空闲。',
        pendingInjectCount: 0,
        turns: [],
      },
    }),
  )
  const requests: HostApiRequest<'sendChannelMessage'>[] = []
  const messages: HostApiResponse<'listChannelMessages'>['messages'] = []
  let rejectNext = false
  await page.route('**/api/channels/*/messages**', (route) => {
    const request = route.request()
    const channelId = new URL(request.url()).pathname.split('/')[3]
    if (request.method() === 'GET')
      return route.fulfill({
        json: { cursor, messages: messages.filter((m) => m.channelId === channelId), hasMore: false },
      })
    const data = HostApiContracts.sendChannelMessage.parseRequest(request.postDataJSON())
    requests.push(data)
    if (rejectNext) {
      rejectNext = false
      return route.fulfill({ status: 400, json: { error: { code: 'send-failed', message: '示例处理失败' } } })
    }
    const internal = data.audience === 'agent-only'
    const id = (internal ? 'evt_' : 'out_') + 'Sample' + requests.length
    messages.push(
      HostApiContracts.listChannelMessages.parseResponse({
        cursor,
        hasMore: false,
        messages: [
          {
            id,
            channelId,
            role: internal ? 'system' : 'agent',
            audience: data.audience,
            origin: 'admin-console',
            parts: data.parts,
            occurredAt: at + requests.length,
            ...(internal ? {} : { deliveryState: 'sent' }),
          },
        ],
      }).messages[0]!,
    )
    return route.fulfill({ json: { inserted: true, ...(internal ? { channelEventId: id } : {}) } })
  })
  return {
    errors,
    requests,
    rejectOnce: () => {
      rejectNext = true
    },
  }
}

const button = (page: Page, label: string) =>
  page.getByRole('button', { name: '发送方式，当前为' + label, exact: true })
const item = (page: Page, label: string) => page.getByRole('menuitem').filter({ hasText: label })
const audit = async (page: Page) => {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze()
  expect(
    result.violations
      .filter(({ impact }) => impact === 'serious' || impact === 'critical')
      .map(({ id, nodes }) => [id, nodes.map(({ target }) => target)]),
  ).toEqual([])
}

for (const [width, theme] of [
  [320, 'light'],
  [375, 'dark'],
  [1440, 'light'],
  [1440, 'dark'],
] as const) {
  test(`keeps the chosen send mode per external channel (${width}px ${theme})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 820 })
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await page.addInitScript((value) => window.localStorage.setItem('nekro-nxt.theme', value), theme)
    const f = await install(page, true)
    await page.goto('/channels/' + externalChannelId)
    const form = page.getByRole('form', { name: '消息输入' })
    const input = form.getByRole('textbox', { name: '消息' })
    const send = form.getByRole('button', { name: '发送', exact: true })
    const log = page.getByRole('log', { name: '消息记录' })
    await button(page, '普通发送').click()
    const menu = page.getByRole('menu', { name: '发送方式' })
    await expect(menu.getByRole('menuitem')).toHaveCount(3)
    await expect(item(page, '普通发送')).toContainText('群成员和智能体可见')
    await expect(menu).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: testInfo.outputPath('modes.png'), animations: 'disabled' })
    await audit(page)
    await page.keyboard.press('Escape')
    await expect(button(page, '普通发送')).toBeFocused()
    await button(page, '普通发送').click()
    await item(page, '内部消息').click()
    await expect(form.getByText('内部消息 · 仅智能体可见')).toBeVisible()
    await input.fill('/help 请检查示例材料')
    await expect(form.getByText('执行当前频道命令')).toHaveCount(0)
    await input.press('Enter')
    await expect(input).toHaveValue('')
    expect(f.requests[0]).toMatchObject({
      audience: 'agent-only',
      clientEventId: expect.any(String),
      parts: [{ text: '/help 请检查示例材料' }],
    })
    await expect(button(page, '内部消息')).toBeVisible()
    await page.goto('/channels/' + otherId)
    await button(page, '普通发送').click()
    await expect(item(page, '隔离发送')).toContainText('对方可见')
    await item(page, '隔离发送').click()
    await input.fill('联系人的草稿')
    await page.goto('/channels/' + externalChannelId)
    await expect(button(page, '内部消息')).toBeVisible()
    await expect(log.getByText('内部消息 · 仅智能体可见')).toBeVisible()
    await expect(log.getByText('/help 请检查示例材料')).toBeVisible()
    await button(page, '内部消息').click()
    await item(page, '隔离发送').click()
    await input.fill('本周五晚八点开会')
    await send.click()
    await expect(input).toHaveValue('')
    expect(f.requests[1]?.audience).toBe('channel-only')
    await expect(button(page, '隔离发送')).toBeVisible()
    await page.reload()
    await expect(log.getByText('隔离发送 · 智能体不可见')).toBeVisible()
    await expect(log.getByText('本周五晚八点开会')).toBeVisible()
    await expect(form.getByText('隔离发送 · 群成员可见，智能体不可见')).toBeVisible()
    await expect(input).toBeInViewport({ ratio: 1 })
    await expect(send).toBeInViewport({ ratio: 1 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    await page.screenshot({ path: testInfo.outputPath('history.png'), animations: 'disabled' })
    await audit(page)
    await button(page, '隔离发送').click()
    await item(page, '普通发送').click()
    await input.fill('普通消息')
    await send.click()
    await expect(input).toHaveValue('')
    expect(f.requests[2]).toEqual({ parts: [{ type: 'text', text: '普通消息' }] })
    await page.goto('/channels/' + otherId)
    await expect(button(page, '隔离发送')).toBeVisible()
    await expect(input).toHaveValue('联系人的草稿')
    await page.goto('/channels/' + targetChannelId)
    await expect(input).toBeVisible()
    await expect(form.getByRole('button', { name: /发送方式/ })).toHaveCount(0)
    expect(f.errors).toEqual([])
  })
}

test('an internal message works without proactive send and stays private when sending fails', async ({ page }) => {
  const f = await install(page, false)
  await page.goto('/channels/' + externalChannelId)
  const send = page.getByRole('button', { name: '发送', exact: true })
  const input = page.getByRole('textbox', { name: '消息' })
  await input.fill('待重试内容')
  await expect(send).toBeDisabled()
  await button(page, '普通发送').press('Enter')
  await item(page, '内部消息').press('Enter')
  await expect(send).toBeEnabled()
  f.rejectOnce()
  await send.click()
  await expect(page.getByText(/示例处理失败/)).toBeVisible()
  await expect(input).toHaveValue('待重试内容')
  await expect(button(page, '内部消息')).toBeVisible()
  await send.click()
  await expect(input).toHaveValue('')
  expect(f.requests.map(({ audience }) => audience)).toEqual(['agent-only', 'agent-only'])
  expect(f.errors).toEqual([])
})

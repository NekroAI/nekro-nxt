import { AgentRevisionIdSchema, HostApiContracts } from '@nekro-nxt/contracts'
import { expect, test, type Page } from '@playwright/test'
import { installSnapshotHealthRoutes } from './fixtures/host-release.js'
import {
  installLargeWorkspaceRoutes,
  largeAgentIds,
  largeChannelIds,
  largeConnectionIds,
  largeSnapshot,
} from './fixtures/large-workspace.js'
import { summaryExtensionId } from './fixtures/product-quality.js'

const agentId = largeAgentIds[2]!

async function openPersona(page: Page) {
  await installSnapshotHealthRoutes(page, largeSnapshot)
  await installLargeWorkspaceRoutes(page)
  await page.goto(`/agents/${agentId}#profile-persona`)
  await page.getByRole('button', { name: '编辑设定' }).click()
  return {
    editor: page.getByRole('textbox', { name: '设定', exact: true }),
    reference: page.getByRole('button', { name: '引用', exact: true }),
    picker: page.getByRole('dialog', { name: '插入引用' }),
    list: page.getByRole('listbox', { name: '可引用对象' }),
  }
}

test('persona references require a space or line start and toolbar searches preserve the caret and targets', async ({
  page,
}, testInfo) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.setViewportSize({ width: 1440, height: 900 })
  const { editor, reference, picker, list } = await openPersona(page)
  await expect(reference).toHaveText('')
  // Keep the synthetic revision isolated from other workers sharing the journey server.
  let snapshot = largeSnapshot
  await page.route('**/api/snapshot', (route) => route.fulfill({ json: snapshot }))
  await page.route(`**/api/agents/${agentId}/revision`, (route) => {
    const { persona, personaDocument } = HostApiContracts.reviseAgent.parseRequest(route.request().postDataJSON())
    if (!personaDocument) throw new Error('设定缺少结构化引用')
    const currentRevisionId = AgentRevisionIdSchema.parse('arev_personareference')
    snapshot = {
      ...snapshot,
      agents: snapshot.agents.map((agent) =>
        agent.id === agentId ? { ...agent, persona, personaDocument, currentRevisionId } : agent,
      ),
    }
    return route.fulfill({ json: { currentRevisionId } })
  })

  await editor.click()
  await editor.press('Control+End')
  await page.keyboard.insertText('。请联系')
  await page.keyboard.type('@')
  await expect(editor).toContainText('请联系@')
  await expect(picker).toBeHidden()
  await page.keyboard.press('Backspace')
  await page.keyboard.insertText('值班人，留意 ')
  await page.keyboard.type('@')
  await expect(list).toBeVisible()
  await expect(editor).toBeFocused()
  await page.keyboard.insertText('设计评审')
  await expect(list.getByRole('option')).toHaveCount(3)
  await page.keyboard.press('ArrowDown')
  const second = list.getByRole('option').nth(1)
  await expect(second).toHaveAttribute('aria-selected', 'true')
  await expect(second.getByText('设计评审 16', { exact: true })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('typed.png'), animations: 'disabled' })
  await page.keyboard.press('Enter')
  await expect(picker).toBeHidden()
  await expect(editor.getByText('@设计评审 16', { exact: true })).toBeVisible()

  // Search takes focus. Inserting a member must still land before the trailing text.
  await page.keyboard.insertText('的消息，请跟进。')
  for (let step = 0; step < 3; step++) await page.keyboard.press('ArrowLeft')
  await reference.click()
  await expect(picker).toBeInViewport({ ratio: 1 })
  const categories = picker.getByRole('group', { name: '引用分类' }).getByRole('button')
  await expect(categories).toHaveText(['全部', '成员', '频道', '扩展'])
  await expect(categories.first()).toHaveAttribute('aria-pressed', 'true')
  await expect(picker.getByRole('textbox', { name: '搜索成员、频道或扩展' })).toBeFocused()
  await expect(list).toHaveAttribute('aria-busy', 'false')
  await expect(list.getByRole('option').first()).toBeInViewport()
  const rows = await categories.evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().top))
  expect(new Set(rows).size).toBe(1)
  await page.screenshot({ path: testInfo.outputPath('toolbar.png'), animations: 'disabled' })
  await picker.getByRole('button', { name: '成员', exact: true }).click()
  const search = picker.getByRole('textbox', { name: '搜索成员' })
  await expect(search).toBeFocused()
  // Member 157 is not in the first page of the unfiltered list.
  await search.fill('示例成员 157')
  await list.getByRole('option', { name: /示例成员 157/u }).click()
  await expect(editor).toHaveText(/请@示例成员 157\s*跟进。$/u)
  await expect(editor).toBeFocused()
  await editor.press('Control+End')
  await page.keyboard.insertText('总结时使用')
  await reference.click()
  await picker.getByRole('button', { name: '扩展', exact: true }).click()
  const extension = picker.getByRole('textbox', { name: '搜索扩展' })
  await extension.fill('没有这个扩展')
  await expect(list.getByText('没有匹配的结果')).toBeVisible()
  await extension.fill('群聊')
  await list.getByRole('option', { name: /群聊摘要/u }).click()
  await expect(editor.getByText('@群聊摘要', { exact: true })).toBeVisible()

  await page.getByRole('region', { name: '未保存的修改' }).getByRole('button', { name: '保存' }).click()
  await expect(page.getByRole('button', { name: '编辑设定' })).toBeVisible()
  const saved = snapshot.agents.find((agent) => agent.id === agentId)!.personaDocument
  expect(saved.segments.filter((segment) => segment.type === 'reference')).toEqual([
    { type: 'reference', kind: 'channel', targetId: largeChannelIds[16], labelSnapshot: '设计评审 16' },
    { type: 'reference', kind: 'platform-user', targetId: 'pid_largemember157', labelSnapshot: '示例成员 157' },
    { type: 'reference', kind: 'extension', targetId: summaryExtensionId, labelSnapshot: '群聊摘要' },
  ])
  await page.reload()
  await page.getByRole('button', { name: '编辑设定' }).click()
  for (const label of ['@设计评审 16', '@示例成员 157', '@群聊摘要']) {
    await expect(editor.getByText(label, { exact: true })).toBeVisible()
  }
  await page.screenshot({ path: testInfo.outputPath('restored.png'), animations: 'disabled' })
  expect(errors).toEqual([])
})

test('the reference button also works before the editor receives focus and on an empty line', async ({ page }) => {
  const { editor, reference, picker, list } = await openPersona(page)
  const initial = await editor.innerText()
  await reference.click()
  await picker.getByRole('button', { name: '频道', exact: true }).click()
  const search = picker.getByRole('textbox', { name: '搜索频道' })
  await search.fill('读书会 14')
  await expect(list.getByRole('option')).toHaveCount(1)
  await search.press('Enter')
  await expect(editor).toHaveText(`${initial}@读书会 14`)
  await expect(editor).toBeFocused()

  await editor.press('Control+a')
  await editor.press('Backspace')
  await page.keyboard.type('@')
  await expect(list).toBeVisible()
  await editor.press('Escape')
  await expect(editor).toHaveText('@')
  await expect(editor).toBeFocused()
  await editor.press('Backspace')
  await reference.click()
  await picker.getByRole('button', { name: '扩展', exact: true }).click()
  await list.getByRole('option', { name: /群聊摘要/u }).click()
  await expect(editor).toHaveText('@群聊摘要')
})

test('switching from typed completion to toolbar search replaces just the typed trigger', async ({ page }) => {
  const { editor, reference, picker, list } = await openPersona(page)
  await editor.click()
  await editor.press('Control+End')
  const initial = await editor.innerText()
  await page.keyboard.insertText(' @读书')
  await expect(list).toBeVisible()
  await reference.click()
  const search = picker.getByRole('textbox', { name: '搜索成员、频道或扩展' })
  await expect(search).toBeFocused()
  await expect(search).toHaveValue('读书')
  await page.keyboard.insertText('会 14')
  await expect(list.getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(editor).toHaveText(`${initial} @读书会 14`)
  await expect(editor).toBeFocused()
})

test('an unnamed member remains a valid reference after insertion', async ({ page }) => {
  const { editor, reference, list } = await openPersona(page)
  await page.route('**/api/platform-users*', async (route) => {
    const query = new URL(route.request().url()).searchParams.get('query')
    const items = query
      ? []
      : [
          {
            identityId: 'pid_unnamedmember',
            adapter: { key: 'fixture-beta', displayName: '示例群聊平台' },
            connection: { id: largeConnectionIds.healthy, displayName: '示例连接' },
            activeChannelCount: 0,
            channelPreview: [],
            historicalOnly: true,
          },
        ]
    await route.fulfill({ json: { total: items.length, items, facets: { adapters: [], connections: [] } } })
  })
  await reference.click()
  await list.getByRole('option', { name: /未命名成员/u }).click()
  const chip = editor.getByText('@未命名成员', { exact: true })
  await chip.hover()
  await expect(page.getByRole('tooltip')).toContainText('示例连接')
})

test('a delayed member lookup keeps the selected channel highlighted', async ({ page }) => {
  const { editor, reference, picker, list } = await openPersona(page)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/platform-users*', async (route) => {
    await gate
    await route.fallback()
  })
  await reference.click()
  const search = picker.getByRole('textbox', { name: '搜索成员、频道或扩展' })
  await expect(search).toBeFocused()
  const selected = list.getByRole('option', { selected: true })
  try {
    await expect(list).toHaveAttribute('aria-busy', 'true')
    await search.press('ArrowDown')
    await expect(selected).toHaveCount(1)
    const channel = await selected.locator('strong').innerText()
    release()
    await expect(list).toHaveAttribute('aria-busy', 'false')
    await expect(selected.locator('strong')).toHaveText(channel)
    await search.press('Enter')
    await expect(editor.getByText(`@${channel}`, { exact: true })).toBeVisible()
  } finally {
    release()
  }
})

test('narrow fullscreen persona search stays onscreen and Escape closes the picker first', async ({
  page,
}, testInfo) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.setViewportSize({ width: 375, height: 740 })
  await page.addInitScript(() => localStorage.setItem('nekro-nxt.theme', 'dark'))
  const { editor, reference, picker, list } = await openPersona(page)
  await page.getByRole('button', { name: '全屏编辑', exact: true }).click()
  const fullscreen = page.getByRole('dialog', { name: '全屏编辑设定' })
  await expect(fullscreen).toBeVisible()
  await editor.click()
  await editor.press('Control+End')
  await page.keyboard.insertText('。联系 help@example.test')
  await expect(picker).toBeHidden()
  await page.keyboard.insertText('，或在 ＠')
  await expect(list).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(picker).toBeHidden()
  await expect(fullscreen).toBeVisible()
  await expect(editor).toBeFocused()
  await page.keyboard.press('Backspace')
  await reference.click()
  await picker.getByRole('button', { name: '成员', exact: true }).click()
  await expect(picker.getByRole('textbox', { name: '搜索成员' })).toBeFocused()
  await picker.getByRole('button', { name: '频道', exact: true }).click()
  await picker.getByRole('textbox', { name: '搜索频道' }).fill('读书会')
  await expect(list.getByRole('option')).toHaveCount(3)
  await expect(picker).toBeInViewport({ ratio: 1 })
  await page.screenshot({ path: testInfo.outputPath('mobile.png'), animations: 'disabled' })
  await list.getByRole('option').filter({ hasText: '读书会 14' }).click()
  await expect(editor.getByText('@读书会 14', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(fullscreen).toBeHidden()
  await expect(editor).toHaveText(/或在\s+@读书会 14\s*$/u)
  expect(errors).toEqual([])
})

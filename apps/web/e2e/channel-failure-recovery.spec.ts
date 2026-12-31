import { HostApiContracts } from '@nekro-nxt/contracts'
import { expect, test, type Page } from '@playwright/test'
import { installSnapshotHealthRoutes } from './fixtures/host-release.js'
import { productSnapshot, targetAgentId, targetChannelId, targetEpisodeId } from './fixtures/product-quality.js'
import { installWorkspaceRoutes } from './fixtures/workspace.js'

const at = 1_725_000_000_000

const failedTurn = (turn: number) => ({
  turn,
  state: 'error',
  producedReply: false,
  responseState: 'pending',
  error: { code: 'TRANSPORT', message: '模型请求没有发出去' },
  startedAt: at + turn * 60_000,
  endedAt: at + turn * 60_000 + 40,
  durationMs: 40,
  steps: [],
})

const install = async (page: Page, failures: number) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const snapshot = HostApiContracts.snapshot.parseResponse(productSnapshot)
  await installSnapshotHealthRoutes(page, snapshot)
  await installWorkspaceRoutes(page, () => snapshot)
  await page.route('**/api/snapshot', (route) => route.fulfill({ json: snapshot }))
  // The host announces the finished compaction on the event stream. This stream carries no frames and asks for a quick
  // reconnect; every reopen makes the page re-read the runtime, which by then reports the new session.
  await page.route('**/api/events', (route) =>
    route.fulfill({ contentType: 'text/event-stream', body: 'retry: 200\n\n' }),
  )
  // A compaction runs after its request returns; the next read finds the new session.
  let compacted = false
  await page.route('**/api/channels/*/runtime', (route) =>
    route.fulfill({
      json: {
        cursor: { epoch: 'fixture', sequence: 0 },
        channelId: targetChannelId,
        agentId: targetAgentId,
        episodeId: compacted ? 'eps_targetnext' : targetEpisodeId,
        phase: compacted ? 'idle' : 'unavailable',
        summary: compacted ? '智能体当前空闲。' : '智能体本轮失败：模型请求没有发出去',
        pendingInjectCount: 0,
        turns: compacted
          ? []
          : [
              { ...failedTurn(1), state: 'completed', responseState: 'finished', error: undefined },
              ...Array.from({ length: failures }, (_, index) => failedTurn(index + 2)),
            ],
      },
    }),
  )
  await page.route('**/api/channels/*/messages?*', (route) =>
    route.fulfill({ json: { cursor: { epoch: 'fixture', sequence: 0 }, messages: [], hasMore: false } }),
  )
  const resets: unknown[] = []
  await page.route(`**/api/channels/${targetChannelId}/context-reset`, (route) => {
    const input = HostApiContracts.resetChannelContext.request.parse(route.request().postDataJSON())
    resets.push(input)
    compacted = input.mode === 'compact'
    return route.fulfill({ json: { mode: input.mode, closedEpisodeId: targetEpisodeId } })
  })
  return { errors, resets }
}

test('a failed turn offers compacting first', async ({ page }) => {
  const fixture = await install(page, 1)
  await page.goto(`/channels/${targetChannelId}`)
  const log = page.getByRole('log', { name: '消息记录' })
  const compact = log.getByRole('button', { name: '压缩上下文', exact: true })
  await expect(compact).toBeVisible()
  await expect(compact).toHaveClass(/primary/u)
  await expect(log.getByRole('button', { name: '清空上下文', exact: true })).not.toHaveClass(/primary/u)
  await expect(log.getByText('清空上下文通常能恢复', { exact: false })).toHaveCount(0)

  await compact.click()
  const dialog = page.getByRole('dialog', { name: '压缩上下文？' })
  await expect(dialog).toContainText('压缩在后台进行，不影响其他操作。')
  await dialog.getByRole('button', { name: '压缩', exact: true }).click()
  await expect(page.getByText('已压缩上下文', { exact: true })).toBeVisible()
  expect(fixture.resets).toEqual([{ expectedEpisodeId: targetEpisodeId, mode: 'compact' }])
  expect(fixture.errors).toEqual([])
})

for (const width of [1440, 375]) {
  test(`copies the current channel id from the inspector even without the Clipboard API (${width}px)`, async ({
    page,
  }, testInfo) => {
    const fixture = await install(page, 1)
    await page.setViewportSize({ width, height: 900 })
    await page.emulateMedia({ colorScheme: width === 1440 ? 'dark' : 'light', reducedMotion: 'reduce' })
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: undefined })
      document.execCommand = (command) => {
        if (command !== 'copy') return false
        const focused = document.activeElement
        if (!(focused instanceof HTMLTextAreaElement)) return false
        document.documentElement.dataset['copied'] = focused.value.slice(focused.selectionStart, focused.selectionEnd)
        return true
      }
    })
    await page.goto(`/channels/${targetChannelId}`)
    const toggle = page.getByRole('button', { name: '频道信息' })
    const copy = page.getByRole('button', { name: '复制频道 ID' })
    await expect(toggle).toBeVisible()
    if (!(await copy.isVisible())) await toggle.click()
    await expect(copy).toContainText(targetChannelId)
    expect(await copy.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('channel-id.png'), animations: 'disabled' })
    await copy.click()
    await expect(page.locator('html')).toHaveAttribute('data-copied', targetChannelId)
    await expect(page.getByText('频道 ID 已复制', { exact: true })).toBeVisible()
    await page.evaluate(() => {
      document.execCommand = () => false
    })
    await copy.press('Enter')
    await expect(page.getByText('复制失败，请选择频道 ID 后复制。', { exact: true })).toBeVisible()
    expect(fixture.errors).toEqual([])
  })

  test(`shows session startup failures before the first turn and clears them after recovery (${width}px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 })
    await page.addInitScript(
      (value) => localStorage.setItem('nekro-nxt.theme', value),
      width === 375 ? 'dark' : 'light',
    )
    const fixture = await install(page, 0)
    let failed = true
    await page.route('**/api/channels/*/runtime', (route) =>
      route.fulfill({
        json: {
          cursor: { epoch: 'fixture', sequence: failed ? 0 : 1 },
          channelId: targetChannelId,
          agentId: targetAgentId,
          episodeId: targetEpisodeId,
          phase: failed ? 'unavailable' : 'idle',
          ...(failed ? { recovery: { failedAt: at, canClear: width === 1440 } } : {}),
          pendingInjectCount: 0,
          turns: [],
          summary: failed ? '无法加载扩展「星图」，请检查扩展设置或暂时停用它。' : '智能体当前空闲。',
        },
      }),
    )
    await page.goto('/channels/' + targetChannelId)
    const error = page.getByRole('alert').filter({ hasText: '无法加载扩展「星图」' })
    await expect(error).toBeVisible()
    await expect(error.getByRole('button', { name: '清空上下文' })).toHaveCount(width === 1440 ? 1 : 0)
    await page.route('**/api/channels/*/session-retry', (route) => {
      expect(route.request().postDataJSON()).toEqual({ expectedAgentId: targetAgentId, failedAt: at })
      failed = false
      return route.fulfill({ json: { ok: true } })
    })
    await page.screenshot({ path: `.local/start-failure-${width}.png`, animations: 'disabled' })
    await error.getByRole('button', { name: '重试' }).click()
    await expect(error).toHaveCount(0)
    expect(fixture.errors).toEqual([])
  })

  test(`repeated failures suggest clearing the context (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const fixture = await install(page, 3)
    await page.goto(`/channels/${targetChannelId}`)
    const log = page.getByRole('log', { name: '消息记录' })
    await expect(log.getByText('连续 3 轮失败，清空上下文通常能恢复。')).toBeVisible()
    // Only the latest failure carries the actions.
    await expect(log.getByRole('button', { name: '清空上下文', exact: true })).toHaveCount(1)
    const clear = log.getByRole('button', { name: '清空上下文', exact: true })
    await expect(clear).toHaveClass(/primary/u)
    await expect(log.getByRole('button', { name: '压缩上下文', exact: true })).not.toHaveClass(/primary/u)
    await page.screenshot({ path: `.local/channel-failure-recovery-${width}.png` })

    await clear.click()
    const dialog = page.getByRole('dialog', { name: '清空上下文？' })
    await expect(dialog).toContainText('当前任务会停止，从空白开始。聊天记录保留。')
    await dialog.getByRole('button', { name: '清空', exact: true }).click()
    await expect(page.getByText('已清空上下文', { exact: true })).toBeVisible()
    expect(fixture.resets).toEqual([{ expectedEpisodeId: targetEpisodeId, mode: 'clear' }])
    expect(fixture.errors).toEqual([])
  })
}

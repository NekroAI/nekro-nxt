import { expect, test } from '@playwright/test'
import { ANTIGRAVITY_ENGINE, HostApiContracts } from '@nekro-nxt/contracts'
import {
  productSnapshot,
  sourceAgentId,
  sourceChannelId,
  summaryExtensionId,
  summaryRevisionId,
  targetAgentId,
} from './fixtures/product-quality.js'
import { installSnapshotHealthRoutes } from './fixtures/host-release.js'
import { installWorkspaceRoutes } from './fixtures/workspace.js'

for (const width of [375, 1440]) {
  test(
    'configures an independent Antigravity agent and handles an offline account at ' + width + 'px',
    async ({ page }) => {
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      if (width === 1440) await page.addInitScript(() => localStorage.setItem('nekro-nxt.theme', 'dark'))
      await page.setViewportSize({ width, height: 920 })
      const snapshot = structuredClone(productSnapshot)
      // A configured DSH provider should not opt a new Antigravity agent into search.
      if (width === 1440)
        Object.assign(snapshot.capabilityAvailability.webSearch, { available: true, credentialConfigured: true })
      await installSnapshotHealthRoutes(page, snapshot)
      await installWorkspaceRoutes(page, () => snapshot)
      await page.route('**/api/snapshot', (route) => route.fulfill({ json: snapshot }))
      let requests = 0
      let failed = true
      let retried = false
      await page.route('**/api/antigravity/options', (route) => {
        requests++
        if (failed)
          return route.fulfill({
            status: 400,
            json: { error: { code: 'offline', message: '尚未登录，请先登录 Antigravity。' } },
          })
        const body = HostApiContracts.antigravityOptions.parseRequest(route.request().postDataJSON())
        if (body.refresh) retried = true
        return route.fulfill({
          json: {
            model: body.model ?? '星图',
            models: ['星图', '云海'],
            efforts: ['low', 'high'],
            effort: 'high',
            image: true,
            audio: true,
          },
        })
      })
      let sent: unknown
      await page.route('**/api/agents', (route) => {
        sent = HostApiContracts.createAgent.parseRequest(route.request().postDataJSON())
        return route.fulfill({
          status: 201,
          json: {
            agentId: targetAgentId,
            channelId: productSnapshot.channels[0]!.id,
            connectionId: productSnapshot.connections[0]!.id,
          },
        })
      })
      await page.goto('/agents/new')
      await page.getByRole('textbox', { name: '名称', exact: true }).fill('观星社')
      const agy = page.getByRole('radio', { name: /Antigravity.*Beta/ })
      const dsh = page.getByRole('radio', { name: 'DSH', exact: true })
      const dialog = page.getByRole('dialog', { name: 'Antigravity 暂不支持动态创造' })
      const confirm = dialog.getByRole('button', { name: '使用 Antigravity' })
      await expect(agy.getByText('Beta')).toBeVisible()
      await agy.click()
      await expect(dialog).toContainText('DSH 智能体创建和修改扩展')
      await expect(dialog).toContainText('NXT 工具授权')
      await page.keyboard.press('Escape')
      await expect(dsh).toBeChecked()
      expect(requests).toBe(0)
      await dsh.press('ArrowRight')
      await confirm.click()
      const warning = page.getByRole('alert').filter({ hasText: 'Antigravity 暂不支持动态创造。' })
      await expect(warning).toBeVisible()
      await expect(page.locator('#profile-capabilities').getByText('暂不支持', { exact: true })).toBeVisible()
      await expect(page.getByText('尚未登录，请先登录 Antigravity。', { exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: '创建并开始对话' })).toBeDisabled()
      failed = false
      await page.getByRole('button', { name: '重试', exact: true }).click()
      await expect(page.getByRole('slider', { name: '思考强度' })).toBeVisible()
      expect(retried).toBe(true)
      await page.getByRole('button', { name: '低', exact: true }).click()
      await expect(page.getByRole('button', { name: '创建并开始对话' })).toBeEnabled()
      await page
        .getByText('Antigravity 暂不支持动态创造。', { exact: false })
        .evaluate((el) => el.scrollIntoView({ block: 'center' }))
      await page.screenshot({ path: '.local/antigravity-' + width + '.png', animations: 'disabled' })
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
      const children = page.getByRole('switch', { name: '子对话', exact: true })
      await expect(children).toHaveAttribute('aria-checked', 'true')
      await children.click()
      await expect(children).toHaveAttribute('aria-checked', 'false')
      await expect(page.getByText(/独立账号|连接中/)).toHaveCount(0)
      const permission = page.getByRole('switch', { name: 'NXT 工具授权' })
      await expect(permission).toHaveAttribute('aria-checked', 'false')
      const search = page.getByRole('switch', { name: '网页搜索', exact: true })
      await expect(search).toHaveAttribute('aria-checked', 'false')
      await expect(search).toBeEnabled()
      await search.click()
      await expect(page.getByText(/搜索词会发送给 Google/)).toBeVisible()
      await search.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      await page.screenshot({ path: '.local/agy-search-' + width + '.png', animations: 'disabled' })
      await permission.click()
      await page.getByRole('dialog').getByRole('button', { name: '允许', exact: true }).click()
      const files = page.getByRole('switch', { name: '工作区文件' })
      await files.click()
      await expect(files).toHaveAttribute('aria-checked', 'true')
      await expect(search).toHaveAttribute('aria-checked', 'true')
      await permission.scrollIntoViewIfNeeded()
      await page.screenshot({ path: '.local/acp-parity/tools-' + width + '.png', animations: 'disabled' })
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
      if (width === 375) await permission.click()
      await expect(search).toHaveAttribute('aria-checked', 'true')
      await page.getByRole('button', { name: '创建并开始对话' }).click()
      await expect
        .poll(() => sent)
        .toMatchObject({
          model: { provider: ANTIGRAVITY_ENGINE, model: '星图', reasoningEffort: 'low' },
          displayName: '观星社',
          capabilities: {
            subagents: false,
            webSearch: true,
            acpHostTools: width !== 375,
            fileTools: width !== 375,
            developmentShell: false,
          },
        })
      let revised: unknown
      await page.route('**/api/agents/*/revision', (route) => {
        revised = HostApiContracts.reviseAgent.parseRequest(route.request().postDataJSON())
        return route.fulfill({ json: { currentRevisionId: 'arev_AcpExample' } })
      })
      await page.goto('/agents/' + targetAgentId)
      await expect(dsh).toBeChecked()
      await agy.click()
      await expect(dialog).toContainText('所有绑定频道')
      await expect(dialog).toContainText('切回 DSH 后可继续使用')
      await page.screenshot({ path: '.local/agy-copy/switch-' + width + '.png', animations: 'disabled' })
      await dialog.getByRole('button', { name: '取消' }).click()
      await expect(dsh).toBeChecked()
      expect(revised).toBeUndefined()
      await agy.click()
      await confirm.click()
      await expect(page.getByRole('slider', { name: '思考强度' })).toBeVisible()
      await dsh.click()
      await expect(page.getByRole('button', { name: '管理账号' })).toHaveCount(0)
      await expect(warning).toHaveCount(0)
      await agy.click()
      await confirm.click()
      await expect(page.getByRole('slider', { name: '思考强度' })).toBeVisible()
      await expect(warning).toBeVisible()
      await agy.click()
      await expect(dialog).toHaveCount(0)
      const save = page.getByRole('button', { name: '保存', exact: true }).last()
      await save.click()
      await expect.poll(() => revised).toMatchObject({ model: { provider: ANTIGRAVITY_ENGINE, model: '星图' } })
      revised = undefined
      await page.goto('/agents/' + sourceAgentId)
      await agy.click()
      await expect(dialog).not.toContainText('所有绑定频道')
      await confirm.click()
      await expect(page.getByRole('slider', { name: '思考强度' })).toBeVisible()
      await save.click()
      await expect.poll(() => revised).toMatchObject({ model: { provider: ANTIGRAVITY_ENGINE } })
      await expect(dialog).toHaveCount(0)
      expect(errors).toEqual([])
    },
  )
}

for (const width of [375, 1440]) {
  test('manages the independent Antigravity account at ' + width + 'px', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.setViewportSize({ width, height: 900 })
    await installSnapshotHealthRoutes(page, productSnapshot)
    await installWorkspaceRoutes(page, () => productSnapshot)
    await page.route('**/api/snapshot', (route) => route.fulfill({ json: productSnapshot }))
    let installed = false
    let attempts = 0
    let logged = false
    let manual = false
    const account = 'observatory@example.invalid'
    const id = 'f0000000-0000-4000-8000-000000000001'
    await page.route('**/api/antigravity/account', (route) => {
      const body = HostApiContracts.antigravityAccount.parseRequest(route.request().postDataJSON())
      if (!installed) {
        if (body.action === 'install') attempts++
        else if (attempts === 2) installed = true
        if (!installed)
          return route.fulfill({
            json: {
              state: 'not-installed',
              ...(attempts === 2 ? { version: '2.3.4', bytes: 100000000 } : {}),
              received: attempts === 2 ? 50000000 : 0,
              installing: attempts === 2,
              failed: attempts === 1,
            },
          })
      }
      if (body.action === 'status' && body.refresh) manual = true
      if (body.action === 'start')
        return route.fulfill({
          json: {
            state: 'pending',
            id,
            url: 'https://accounts.google.com/o/oauth2/auth?example=1',
            expiresAt: Date.now() + 300000,
          },
        })
      if (body.action === 'finish') {
        expect(body.id).toBe(id)
        if (body.code !== 'example')
          return route.fulfill({ status: 400, json: { error: { code: 'denied', message: '授权未完成，请重试。' } } })
        logged = true
      }
      if (body.action === 'logout') {
        expect(body.account).toBe(account)
        logged = false
      }
      if (body.action === 'usage')
        return route.fulfill({
          json: {
            state: 'signed-in',
            account,
            quotas: [{ group: '星图', name: '每周额度', remaining: 0.756, reset: '2030-01-01T08:00:00Z' }],
          },
        })
      return route.fulfill({ json: logged ? { state: 'signed-in', account } : { state: 'signed-out' } })
    })
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const fits = async () =>
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.route('**/api/antigravity/options', (route) =>
      route.fulfill({
        json: { model: '星图', models: ['星图', '云海'], efforts: ['low', 'high'], image: true, audio: false },
      }),
    )
    await page.goto('/settings/models')
    await expect(page.getByRole('radiogroup', { name: '运行引擎' })).toBeVisible()
    await page.screenshot({ path: '.local/engines-' + width + '.png', animations: 'disabled' })
    await page.getByRole('radio', { name: /Antigravity.*Beta/ }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(button('安装 Antigravity')).toBeVisible()
    await expect(page.getByText('安装时获取最新版本。')).toBeVisible()
    await fits()
    await page.screenshot({ path: '.local/agy-install-' + width + '.png', animations: 'disabled' })
    await button('安装 Antigravity').click()
    await expect(page.getByText(/安装失败/)).toBeVisible()
    await button('重新安装').click()
    await expect(page.getByText('正在下载 50%')).toBeVisible()
    await expect(button('登录 Antigravity')).toBeVisible()
    await expect(page.getByText(/独立账号|系统 agy|试验账号/)).toHaveCount(0)
    await button('刷新状态').click()
    await expect.poll(() => manual).toBe(true)
    await button('登录 Antigravity').click()
    await expect(button('完成登录')).toBeDisabled()
    await expect(page.locator('#agy-code')).toHaveAttribute('type', 'password')
    await page.screenshot({ path: '.local/agy-login-' + width + '.png', animations: 'disabled' })
    await fits()
    await page.locator('#agy-code').fill('wrong')
    await button('完成登录').click()
    await expect(page.getByText('授权未完成，请重试。')).toBeVisible()
    await button('登录 Antigravity').click()
    await page.locator('#agy-code').fill('example')
    await button('完成登录').click()
    await expect(page.getByText(account, { exact: false })).toBeVisible()
    await button('查询额度').click()
    await expect(page.getByText('75.6%')).toBeVisible()
    await button('查看模型').click()
    await expect(page.getByRole('combobox', { name: '可用模型' })).toHaveText('星图')
    await page.screenshot({ path: '.local/agy-quotas-' + width + '.png', animations: 'disabled' })
    await fits()
    await button('退出登录').click()
    await page.getByRole('dialog').getByRole('button', { name: '取消' }).click()
    expect(logged).toBe(true)
    await button('切换账号').click()
    await button('退出并重新登录').click()
    await button('取消登录').click()
    await expect(button('登录 Antigravity')).toBeVisible()
    expect(logged).toBe(false)
    expect(errors).toEqual([])
  })
}

test('shows previous Antigravity results while checking and removes them on failure or logout', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await installSnapshotHealthRoutes(page, productSnapshot)
  await installWorkspaceRoutes(page, () => productSnapshot)
  await page.route('**/api/snapshot', (route) => route.fulfill({ json: productSnapshot }))
  let finishStatus!: () => void
  const status = new Promise<void>((resolve) => {
    finishStatus = resolve
  })
  await page.route('**/api/antigravity/account', async (route) => {
    const body = HostApiContracts.antigravityAccount.parseRequest(route.request().postDataJSON())
    if (body.action === 'status' && body.refresh) {
      await status
      return route.fulfill({ json: { state: 'signed-out' } })
    }
    return route.fulfill({ json: { state: 'signed-in', account: 'sky@example.invalid', recheck: true } })
  })
  await page.goto('/settings/antigravity')
  await expect(page.getByText('sky@example.invalid')).toBeVisible()
  await expect(page.getByRole('button', { name: '切换账号' })).toBeDisabled()
  await expect(page.getByText('已登录', { exact: true })).toHaveCount(0)
  finishStatus()
  await expect(page.getByRole('button', { name: '登录 Antigravity' })).toBeVisible()
  await expect(page.getByText('sky@example.invalid')).toHaveCount(0)
  let finishOptions!: () => void
  const options = new Promise<void>((resolve) => {
    finishOptions = resolve
  })
  await page.route('**/api/antigravity/options', async (route) => {
    const body = HostApiContracts.antigravityOptions.parseRequest(route.request().postDataJSON())
    if (body.refresh) {
      await options
      return route.fulfill({ status: 400, json: { error: { code: 'offline', message: '无法读取模型，请重试。' } } })
    }
    return route.fulfill({
      json: { model: '星图', models: ['星图'], efforts: [], image: true, audio: false, recheck: true },
    })
  })
  await page.goto('/agents/new')
  await page.getByRole('textbox', { name: '名称', exact: true }).fill('天文台')
  await page.getByRole('radio', { name: 'Antigravity' }).click()
  await page.getByRole('button', { name: '使用 Antigravity' }).click()
  const model = page.getByRole('combobox', { name: '主模型', exact: true })
  await expect(model).toHaveText('星图')
  await expect(page.getByRole('button', { name: '创建并开始对话' })).toBeDisabled()
  finishOptions()
  await expect(page.getByText('无法读取模型，请重试。')).toBeVisible()
  await expect(model).toHaveCount(0)
  expect(errors).toEqual([])
})

test('only offers extension creation and revision in channels with a capable DSH agent', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  const snapshot = structuredClone(productSnapshot)
  const original = snapshot.agents.find((agent) => agent.id === targetAgentId)!
  original.model = { provider: ANTIGRAVITY_ENGINE, model: '星图' }
  const other = snapshot.agents.find((agent) => agent.id === sourceAgentId)!
  const extensions = snapshot.extensions
  snapshot.extensions = []
  snapshot.dynamic = []
  await installSnapshotHealthRoutes(page, snapshot)
  await installWorkspaceRoutes(page, () => snapshot)
  await page.route('**/api/snapshot', (route) => route.fulfill({ json: snapshot }))
  await page.goto('/workshop')
  await expect(page.getByRole('button', { name: '设置智能体' })).toBeVisible()
  await expect(page.getByText('可以创造的智能体')).toHaveCount(0)
  await page.screenshot({ path: '.local/agy-copy/start.png', animations: 'disabled' })
  await page.getByRole('button', { name: '设置智能体' }).click()
  await expect(page).toHaveURL(new RegExp('/agents/' + sourceAgentId + '#profile-capabilities$'))
  snapshot.extensions = extensions
  await page.route('**/api/extensions/' + summaryExtensionId + '/lineage', (route) =>
    route.fulfill({
      json: {
        lines: [
          {
            extensionId: summaryExtensionId,
            displayName: '群聊摘要',
            nodes: [
              {
                extensionId: summaryExtensionId,
                revisionId: summaryRevisionId,
                label: 'v2',
                origin: 'authored',
                current: true,
                createdAt: 1_725_000_000_000,
                releaseNumbers: [],
                kept: false,
                protectedBy: 'installed',
              },
            ],
          },
        ],
      },
    }),
  )
  const versions = '/workshop/extensions/' + summaryExtensionId + '?tab=versions'
  await page.goto(versions)
  const revise = page.getByRole('button', { name: '让智能体在此基础上修改' })
  await expect(page.getByRole('button', { name: '从这里分支' })).toBeVisible()
  await expect(revise).toHaveCount(0)
  other.capabilities.dynamicCreation = true
  await page.goto(versions)
  await expect(revise).toBeVisible()
  await revise.scrollIntoViewIfNeeded()
  await page.screenshot({ path: '.local/agy-copy/revise.png', animations: 'disabled' })
  await revise.click()
  await expect(page).toHaveURL(new RegExp('/channels/' + sourceChannelId + '$'))
  expect(errors).toEqual([])
})

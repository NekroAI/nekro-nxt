import { expect, test } from '@playwright/test'
import { ANTIGRAVITY_ENGINE, HostApiContracts } from '@nekro-nxt/contracts'
import { productSnapshot, targetAgentId } from './fixtures/product-quality.js'
import { installSnapshotHealthRoutes } from './fixtures/host-release.js'
import { installWorkspaceRoutes } from './fixtures/workspace.js'

for (const width of [375, 1440]) {
  test(
    'configures an independent Antigravity agent and handles an offline account at ' + width + 'px',
    async ({ page }) => {
      const errors: string[] = []
      page.on('pageerror', (e) => errors.push(e.message))
      await page.setViewportSize({ width, height: 920 })
      await installSnapshotHealthRoutes(page, productSnapshot)
      await installWorkspaceRoutes(page, () => productSnapshot)
      await page.route('**/api/snapshot', (route) => route.fulfill({ json: productSnapshot }))
      let failed = true
      await page.route('**/api/antigravity/options', (route) => {
        if (failed)
          return route.fulfill({ status: 400, json: { error: { code: 'offline', message: '独立账号尚未登录。' } } })
        const body = HostApiContracts.antigravityOptions.parseRequest(route.request().postDataJSON())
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
      await page.getByRole('radio', { name: 'Antigravity' }).click()
      await expect(page.getByText('连接失败', { exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: '创建并开始对话' })).toBeDisabled()
      failed = false
      await page.getByRole('button', { name: '重新连接', exact: true }).click()
      await expect(page.getByRole('slider', { name: '思考强度' })).toBeVisible()
      await page.getByRole('button', { name: '低', exact: true }).click()
      await expect(page.getByRole('button', { name: '创建并开始对话' })).toBeEnabled()
      await page.getByRole('radiogroup', { name: '运行引擎' }).scrollIntoViewIfNeeded()
      await page.screenshot({ path: '.local/antigravity-' + width + '.png', animations: 'disabled' })
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
      await page.getByRole('button', { name: '创建并开始对话' }).click()
      await expect
        .poll(() => sent)
        .toMatchObject({
          model: { provider: ANTIGRAVITY_ENGINE, model: '星图', reasoningEffort: 'low' },
          displayName: '观星社',
        })
      let revised: unknown
      await page.route('**/api/agents/*/revision', (route) => {
        revised = HostApiContracts.reviseAgent.parseRequest(route.request().postDataJSON())
        return route.fulfill({ json: { currentRevisionId: 'arev_AcpExample' } })
      })
      await page.goto('/agents/' + targetAgentId)
      await expect(page.getByRole('radio', { name: 'DSH', exact: true })).toHaveAttribute('aria-checked', 'true')
      await page.getByRole('radio', { name: 'Antigravity' }).click()
      await expect(page.getByRole('slider', { name: '思考强度' })).toBeVisible()
      await page.getByRole('radio', { name: 'DSH', exact: true }).click()
      await expect(page.getByText('独立账号', { exact: true })).toHaveCount(0)
      await page.getByRole('radio', { name: 'Antigravity' }).click()
      await expect(page.getByRole('slider', { name: '思考强度' })).toBeVisible()
      await page.getByRole('button', { name: '保存', exact: true }).last().click()
      await expect.poll(() => revised).toMatchObject({ model: { provider: ANTIGRAVITY_ENGINE, model: '星图' } })
      expect(errors).toEqual([])
    },
  )
}

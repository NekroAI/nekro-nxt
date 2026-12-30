import { expect, test } from '@playwright/test'
import { HostApiContracts } from '@nekro-nxt/contracts'
import { credentialsView, weatherCredentialId } from './fixtures/credentials.js'
import { productSnapshot, summaryExtensionId } from './fixtures/product-quality.js'
import { installSnapshotHealthRoutes } from './fixtures/host-release.js'
import { installWorkspaceRoutes } from './fixtures/workspace.js'

for (const width of [375, 1440]) {
  test(`inspect credential usage from an extension without granting access (${width}px)`, async ({ page }) => {
    const failures: string[] = []
    page.on('pageerror', (error) => failures.push(error.message))
    await page.setViewportSize({ width, height: 900 })
    const snapshot = HostApiContracts.snapshot.parseResponse({
      ...productSnapshot,
      extensions: productSnapshot.extensions.map((extension) => ({
        ...extension,
        revisions: extension.revisions.map((revision) => ({
          ...revision,
          agentConfigSchema: {
            type: 'object',
            dict: { apiKey: { type: 'string', meta: { description: 'API Key', role: 'secret' } } },
          },
        })),
      })),
    })
    await installSnapshotHealthRoutes(page, snapshot)
    await installWorkspaceRoutes(page, () => snapshot)
    await page.route('**/api/snapshot', (route) => route.fulfill({ json: snapshot }))
    await page.route('**/api/settings/credentials', (route) => route.fulfill({ json: credentialsView() }))
    await page.route('**/api/settings/credentials/*/uses', (route) => route.fulfill({ json: { uses: [] } }))
    await page.route('**/api/extensions/*/config-versions', (route) => route.fulfill({ json: { versions: [] } }))
    await page.goto(`/workshop/extensions/${summaryExtensionId}`)
    await page.getByRole('tab', { name: '配置' }).click()
    const picker = page.getByRole('combobox', { name: 'API Key' })
    await picker.click()
    await expect(page.getByRole('option', { name: '翻译服务 · 允许程序读取' })).toBeVisible()
    await page.getByRole('option', { name: '天气服务 · 仅用于网络请求' }).click()
    await picker.click()
    await page.screenshot({ path: `.local/credential-picker-${width}.png`, animations: 'disabled' })
    await page.getByRole('option', { name: '查看凭据设置' }).click()
    await page.getByRole('button', { name: '取消' }).click()
    await expect(picker).toContainText('天气服务 · 仅用于网络请求')
    await picker.click()
    await page.getByRole('option', { name: '查看凭据设置' }).click()
    await page.getByRole('button', { name: '前往设置', exact: true }).click()
    await expect(page).toHaveURL(new RegExp('credential=' + weatherCredentialId + '$'))
    await expect(page.getByRole('radio', { name: '仅用于网络请求' })).toBeChecked()
    await expect(page.getByText(/密钥只发给允许的域名/)).toBeVisible()
    await page.getByRole('radio', { name: '允许程序读取' }).click()
    await expect(page.getByText(/获授权的程序能读到原文/)).toBeVisible()
    await page.screenshot({ path: `.local/credential-usage-${width}.png`, animations: 'disabled' })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    expect(failures).toEqual([])
  })
}

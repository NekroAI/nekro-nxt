import { expect, test } from '@playwright/test'
import { HostApiContracts } from '@nekro-nxt/contracts'
import { answering } from './fixtures/route.js'

test('clearing a saved DeepSeek endpoint tests the default and only saves on confirmation', async ({
  page,
}, testInfo) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.setViewportSize({ width: 1440, height: 900 })
  const provider = 'deepseek-official'
  const model = 'deepseek-flash'
  const probes: unknown[] = []
  const saves: unknown[] = []
  const source = HostApiContracts.llmProviders.parseResponse(
    await (await page.request.get('/api/llm/providers')).json(),
  )
  let override = true
  await page.route(
    '**/api/llm/providers',
    answering(async (route) => {
      await route.fulfill({
        json: {
          ...source,
          providers: source.providers.map((p) =>
            p.provider === provider && override
              ? { ...p, baseURL: 'https://api.deepseek.com/v1', configured: true }
              : p,
          ),
        },
      })
    }),
  )
  await page.route('**/api/llm/test-provider', async (route) => {
    probes.push(route.request().postDataJSON())
    if (probes.length === 1) {
      await route.fulfill({
        status: 400,
        json: {
          error: { code: 'llm-provider-test-failed', message: 'DeepSeek 找不到消息接口或模型。请核对模型 ID。' },
        },
      })
      return
    }
    await route.fulfill({ json: { provider, model } })
  })
  await page.route('**/api/llm/providers/deepseek-official', async (route) => {
    saves.push(route.request().postDataJSON())
    override = false
    await route.fulfill({ json: source })
  })
  await page.goto('/settings/models?provider=' + provider)
  const advanced = page.getByRole('button', { name: '高级设置', exact: true })
  await advanced.click()
  const url = page.getByRole('textbox', { name: 'API 地址' })
  await expect(url).toHaveValue('https://api.deepseek.com/v1')
  const testButton = page.getByRole('button', { name: '测试连接' })
  await testButton.click()
  await page.getByRole('menuitem', { name: /Flash/iu }).click()
  await expect(page.getByRole('alert').filter({ hasText: '请核对模型 ID' })).toBeInViewport({ ratio: 1 })
  expect(probes).toHaveLength(1)
  expect(probes[0]).toMatchObject({ provider, model, baseURL: 'https://api.deepseek.com/v1' })
  await page.screenshot({ path: testInfo.outputPath('address-error.png'), animations: 'disabled' })
  await url.fill('')
  await expect(page.getByText(/请核对模型 ID/u)).toHaveCount(0)
  await testButton.click()
  await page.getByRole('menuitem', { name: /Flash/iu }).click()
  await expect(page.getByText(/测试通过，可以使用/u)).toBeVisible()
  expect(probes).toHaveLength(2)
  expect(probes[1]).toMatchObject({ provider, model, baseURL: null })
  expect(saves).toHaveLength(0)
  await page.getByRole('button', { name: '保存供应商' }).click()
  await expect(page.getByText('供应商配置已保存', { exact: true })).toBeVisible()
  expect(saves).toHaveLength(1)
  expect(saves[0]).toMatchObject({ baseURL: null })
  expect(saves[0]).not.toHaveProperty('apiKey')
  expect(errors).toEqual([])
})

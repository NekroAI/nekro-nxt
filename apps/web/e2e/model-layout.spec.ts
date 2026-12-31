import { expect, test } from '@playwright/test'

for (const width of [320, 375, 422, 760, 761, 768, 1024, 1440, 1920]) {
  test(`model fields and provider actions stay visible without overlap (${width}px)`, async ({ page }, testInfo) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.setViewportSize({ width, height: 840 })
    await page.emulateMedia({
      colorScheme: width === 422 || width === 1024 || width === 1920 ? 'dark' : 'light',
      reducedMotion: 'reduce',
    })
    const model = 'deepseek-flash'
    await page.goto('/settings/models?provider=deepseek-official')
    const catalog = page.getByRole('group', { name: '模型列表' })
    const row = catalog.getByRole('listitem').filter({ hasText: model })
    await expect(catalog.getByRole('columnheader')).toHaveCount(0)
    await expect(catalog.getByRole('textbox')).toHaveCount(0)
    const summary = row.getByRole('button', { name: '展开模型 ' + model })
    await expect(summary).toHaveAttribute('aria-expanded', 'false')
    await expect(summary).toHaveAccessibleDescription(/上下文 100 万.*思考.*视觉 开/u)
    await expect(summary.getByText('开', { exact: true })).toBeVisible()
    expect((await summary.boundingBox())!.height).toBeLessThanOrEqual(width === 1920 ? 44 : 64)
    await page.screenshot({ path: testInfo.outputPath('summaries.png'), animations: 'disabled' })
    await summary.click()
    await expect(row.getByText('最大输出', { exact: true })).toBeVisible()
    await expect(row.getByText('思考档位', { exact: true })).toBeVisible()
    await expect(row.getByText('视觉', { exact: true })).toBeVisible()
    const context = row.getByRole('textbox', { name: model + '的上下文长度' })
    const vision = row.getByRole('switch', { name: model + '支持图片输入' })
    await expect(context).toHaveValue('1000000')
    await expect(vision).toBeVisible()
    await context.scrollIntoViewIfNeeded()
    const numeric = (await context.boundingBox())!
    const toggle = (await vision.boundingBox())!
    expect(numeric.width).toBeGreaterThan(70)
    expect(numeric.y + numeric.height <= toggle.y || numeric.x + numeric.width <= toggle.x).toBe(true)
    expect(await catalog.getByRole('list').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(
      true,
    )
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('models.png'), animations: 'disabled' })
    const advanced = page.getByRole('button', { name: '高级设置', exact: true })
    await advanced.click()
    const url = page.getByRole('textbox', { name: 'API 地址' })
    const testButton = page.getByRole('button', { name: '测试连接' })
    const saveButton = page.getByRole('button', { name: '保存供应商' })
    await saveButton.scrollIntoViewIfNeeded()
    await expect(saveButton).toBeInViewport()
    await expect(testButton).toBeInViewport()
    if (width < 800) {
      const actions = await testButton.evaluate(
        (element) => getComputedStyle(element.parentElement!.parentElement!).position,
      )
      expect(actions).toBe('static')
      const address = (await url.boundingBox())!
      const testRect = (await testButton.boundingBox())!
      expect(address.y + address.height).toBeLessThanOrEqual(testRect.y)
      const nav = (await page.getByRole('navigation', { name: '主导航' }).boundingBox())!
      const save = (await saveButton.boundingBox())!
      if (width <= 760) expect(save.y + save.height).toBeLessThanOrEqual(nav.y + 1)
      else expect(nav.x + nav.width).toBeLessThanOrEqual(testRect.x + 1)
    }
    await page.screenshot({ path: testInfo.outputPath('actions.png'), animations: 'disabled' })
    expect(errors).toEqual([])
  })
}

import { expect, test } from '@playwright/test'

test('Android scans a login code without web camera access and waits for confirmation', async ({
  page,
  baseURL,
}, testInfo) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.context().addCookies([{ name: 'nxt_csrf', value: 'fixture-csrf', url: baseURL! }])
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined })
    Object.defineProperty(window, 'nekroAndroidState', {
      value: {
        loginScanner: true,
        backgroundNotifications: false,
        notificationsAllowed: false,
        batteryOptimized: false,
      },
    })
    Object.defineProperty(window, 'nekroAndroidShell', {
      value: {
        postMessage(raw: string) {
          const message: unknown = JSON.parse(raw)
          if (
            message &&
            typeof message === 'object' &&
            'type' in message &&
            message.type === 'scan-login' &&
            'id' in message
          ) {
            document.documentElement.dataset['scanId'] = String(message.id)
          }
        },
      },
    })
  })
  const lookups: string[] = []
  const decisions: string[] = []
  await page.route('**/api/management/devices', (route) => route.fulfill({ json: { devices: [] } }))
  await page.route('**/api/settings/access', (route) => route.fulfill({ json: {} }))
  await page.route('**/api/management/sign-in', (route) =>
    route.fulfill({
      json: { keySignIn: true, rpId: 'nxt.example.test', passkeysAvailable: false, passkeys: [] },
    }),
  )
  await page.route('**/api/management/login-requests/*', (route) => {
    lookups.push(route.request().url().split('/').at(-1)!)
    return route.fulfill({
      json: {
        code: 'WXYZ-2345',
        kind: 'request',
        state: 'waiting',
        requesterLabel: '测试电脑',
        expiresAt: Date.now() + 300_000,
      },
    })
  })
  await page.route('**/api/management/login-requests/*/decision', (route) => {
    decisions.push(route.request().method())
    return route.abort()
  })
  const reply = (status: string, offset = 0) =>
    page.evaluate(
      ({ status, offset }) => {
        const id = Number(document.documentElement.dataset['scanId']) + offset
        window.nekroAndroidShell?.onmessage?.(
          new MessageEvent('message', {
            data: JSON.stringify({ type: 'login-scan', id, status, code: 'WXYZ-2345' }),
          }),
        )
      },
      { status, offset },
    )
  await page.goto('/settings/access')
  const enter = page.getByRole('button', { name: '输入或扫码' })
  const scan = page.getByRole('button', { name: '用相机扫码' })
  await enter.click()
  await scan.click()
  await expect(scan).toBeDisabled()
  await reply('denied')
  await expect(page.getByRole('alert').filter({ hasText: '允许 NekroNXT 使用相机' })).toBeVisible()
  await expect(page.getByRole('textbox', { name: '登录码' })).toBeEditable()
  await page.screenshot({ path: testInfo.outputPath('denied.png'), animations: 'disabled' })
  await scan.click()
  await reply('unavailable')
  await expect(page.getByText('无法打开相机，请输入登录码。')).toBeVisible()
  await scan.click()
  await reply('invalid')
  await expect(page.getByText('请扫描新设备登录页上的二维码。')).toBeVisible()
  await scan.click()
  await reply('cancelled')
  await expect(scan).toBeEnabled()
  await scan.click()
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await reply('scanned')
  await enter.click()
  await scan.click()
  await reply('scanned', -1)
  await expect(scan).toBeDisabled()
  expect(lookups).toEqual([])
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await reply('scanned')
  await expect(page.getByRole('dialog')).toContainText('「测试电脑」请求登录，登录码 WXYZ-2345')
  await expect(page.getByRole('button', { name: '允许登录', exact: true })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('review.png'), animations: 'disabled' })
  expect(lookups).toContain('WXYZ-2345')
  expect(decisions).toEqual([])
  expect(errors).toEqual([])
})

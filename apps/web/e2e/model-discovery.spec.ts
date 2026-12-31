import { expect, test, type Page } from '@playwright/test'
import { HostApiContracts, type HostApiResponse } from '@nekro-nxt/contracts'
import { answering } from './fixtures/route.js'
import { providerRevision, removeProvider, retryOnSettingsConflict } from './fixtures/provider-settings.js'

test('an unconfigured ChatGPT account reports discovery failure rather than offering the installed directory', async ({
  page,
  request,
}) => {
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  page.on('console', (message) => {
    if (
      message.type() === 'error' &&
      !message.text().startsWith('Failed to load resource: the server responded with a status of 400')
    )
      failures.push(message.text())
  })
  const initial = HostApiContracts.llmProviders.parseResponse(await (await request.get('/api/llm/providers')).json())
  const openai = initial.providers.find((provider) => provider.provider === 'openai')!
  expect(openai.configured).toBe(false)
  const switched = await retryOnSettingsConflict(async () =>
    request.post('/api/llm/subscriptions/openai', {
      data: { action: 'use-subscription', expectedRevision: await providerRevision(request, 'openai') },
    }),
  )
  expect(switched.ok(), await switched.text()).toBe(true)
  try {
    await page.goto('/settings/models?provider=openai')
    await expect(page.getByRole('radio', { name: 'ChatGPT 套餐' })).toBeChecked()
    await expect(page.getByRole('group', { name: '模型列表' })).toContainText('还没有模型')
    const response = page.waitForResponse((result) => result.url().endsWith('/api/llm/discover-models'))
    await page.getByRole('button', { name: '获取可用模型', exact: true }).click()
    const result = await response
    expect(result.request().postDataJSON()).toMatchObject({ provider: 'openai', api: 'openai-responses' })
    expect(result.status()).toBe(400)
    await expect(page.getByText('请先登录 ChatGPT。', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: /^全部加入/u })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '获取可用模型', exact: true })).toBeEnabled()
    await page.screenshot({ path: '.local/model-discovery-no-account.png', animations: 'disabled' })
    expect(failures).toEqual([])
  } finally {
    const removed = await removeProvider(request, 'openai')
    expect(removed.ok(), await removed.text()).toBe(true)
  }
})

test('a failed model refresh clears previous candidates and can be retried', async ({ page }) => {
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  page.on('console', (message) => {
    if (
      message.type() === 'error' &&
      !message.text().startsWith('Failed to load resource: the server responded with a status of 400')
    )
      failures.push(message.text())
  })
  await page.route(
    '**/api/llm/providers',
    answering(async (route) => {
      const real = HostApiContracts.llmProviders.parseResponse(await (await route.fetch()).json())
      await route.fulfill({
        json: {
          ...real,
          providers: real.providers.map((provider) =>
            provider.provider === 'openai'
              ? {
                  ...provider,
                  configured: true,
                  active: true,
                  api: 'openai-responses',
                  models: [],
                  subscription: { label: 'ChatGPT', active: true, accountLabel: null },
                }
              : provider,
          ),
        },
      })
    }),
  )
  let attempts = 0
  await page.route('**/api/llm/discover-models', async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ provider: 'openai', api: 'openai-responses' })
    attempts++
    if (attempts === 2) {
      await route.fulfill({
        status: 400,
        json: { error: { code: 'model-discovery-failed', message: '没能读取账号模型，请重试。' } },
      })
    } else {
      await route.fulfill({ json: { models: [{ id: 'synthetic-account-chat', name: '账号模型' }] } })
    }
  })
  await page.goto('/settings/models?provider=openai')
  const refresh = page.getByRole('button', { name: '获取可用模型', exact: true })
  await refresh.click()
  await expect(page.getByRole('button', { name: 'synthetic-account-chat · 账号模型', exact: true })).toBeVisible()
  await refresh.click()
  await expect(page.getByText('没能读取账号模型，请重试。', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /^全部加入/u })).toHaveCount(0)
  await expect(refresh).toBeEnabled()
  await refresh.click()
  await expect(page.getByRole('button', { name: 'synthetic-account-chat · 账号模型', exact: true })).toBeVisible()
  await page.screenshot({ path: '.local/model-discovery-retry.png', animations: 'disabled' })
  expect(failures).toEqual([])
})

const relayModels = ['vision', 'code', 'chat'].flatMap((family) =>
  Array.from({ length: 500 }, (_, index) => ({
    id: `relay-${family}-${String(index).padStart(4, '0')}`,
    ...(family === 'vision' ? { inputModalities: ['text', 'image'] } : {}),
  })),
)

/** A fictional relay provider with an empty model list whose discovery returns 1500 models. */
const stubRelay = async (page: Page, saved: unknown[]): Promise<void> => {
  let providers: HostApiResponse<'llmProviders'> | undefined
  const withRelay = (real: HostApiResponse<'llmProviders'>): HostApiResponse<'llmProviders'> => ({
    ...real,
    providers: [
      ...real.providers,
      {
        provider: 'synthetic-relay',
        displayName: '示例中转站',
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', 'synthetic-relay'],
        settingsRevision: 3,
        declared: true,
        active: true,
        configured: true,
        baseURL: 'https://relay.example.test/v1',
        api: 'openai-completions',
        credential: { configured: true, writable: true },
        models: [],
        modelsCustomized: false,
        discoverable: true,
      },
    ],
  })
  await page.route(
    '**/api/llm/providers',
    answering(async (route) => {
      providers ??= withRelay(HostApiContracts.llmProviders.parseResponse(await (await route.fetch()).json()))
      await route.fulfill({ json: providers })
    }),
  )
  await page.route('**/api/llm/discover-models', async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ provider: 'synthetic-relay' })
    await route.fulfill({ json: { models: relayModels } })
  })
  await page.route('**/api/llm/providers/synthetic-relay', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    saved.push(route.request().postDataJSON())
    await route.fulfill({ json: providers })
  })
}

test('discovered models wait to be picked, and a long list can be searched and pruned in bulk', async ({ page }) => {
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') failures.push(message.text())
  })
  const saved: unknown[] = []
  await stubRelay(page, saved)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/settings/models?provider=synthetic-relay')
  const catalog = page.getByRole('group', { name: '模型列表' })
  await expect(catalog).toContainText('还没有模型')

  await page.getByRole('button', { name: '获取可用模型', exact: true }).click()
  await expect(page.getByText('供应商提供、尚未加入的模型（1500）')).toBeVisible()
  await expect(catalog).toContainText('还没有模型')
  const candidates = page.getByRole('group', { name: '可加入的模型' })
  await expect(candidates.getByRole('button')).toHaveCount(200)
  await expect(candidates.getByRole('button').first()).toHaveText('relay-chat-0000')
  await expect(page.getByText('只显示前 200 个，输入关键词缩小范围。')).toBeVisible()
  await expect(page.getByRole('button', { name: '全部加入（1500）' })).toBeEnabled()
  await expect(page.getByRole('button', { name: '加入所选（0）' })).toBeDisabled()

  const search = page.getByRole('searchbox', { name: '搜索可加入的模型' })
  await search.fill('vision-001')
  await expect(candidates.getByRole('button')).toHaveCount(10)
  await expect(page.getByText('只显示前 200 个，输入关键词缩小范围。')).toHaveCount(0)
  await candidates.getByRole('button', { name: 'relay-vision-0012 · 视觉' }).click()
  await candidates.getByRole('button', { name: 'relay-vision-0015 · 视觉' }).click()
  await expect(candidates.getByRole('button', { name: 'relay-vision-0012 · 视觉' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await page.screenshot({ path: '.local/model-discovery-candidates-1440.png', animations: 'disabled' })
  await page.getByRole('button', { name: '加入所选（2）' }).click()
  await expect(page.getByText('已加入 2 个模型，保存后生效。')).toBeVisible()
  await expect(catalog.getByRole('listitem')).toHaveCount(2)
  await expect(page.getByText('供应商提供、尚未加入的模型（1498）')).toBeVisible()

  const listSearch = page.getByRole('searchbox', { name: '搜索模型列表' })
  await listSearch.fill('VISION 15')
  await listSearch.press('Enter')
  await expect(catalog.getByRole('listitem')).toHaveCount(1)
  expect(saved).toHaveLength(0)
  await listSearch.fill('')
  await search.fill('code-04')
  await page.getByRole('button', { name: '全部加入（100）' }).click()
  await expect(page.getByText('已加入 100 个模型，保存后生效。')).toBeVisible()
  await expect(page.getByText('供应商提供、尚未加入的模型（1398）')).toBeVisible()
  await expect(page.getByText('102 个模型', { exact: true })).toBeVisible()

  await expect(catalog.getByRole('listitem').first()).toContainText('relay-code-0400')
  await expect(catalog.getByRole('textbox')).toHaveCount(0)
  const tests: unknown[] = []
  await page.route('**/api/llm/test-provider', async (route) => {
    tests.push(route.request().postDataJSON())
    await route.fulfill({ json: { provider: 'synthetic-relay', model: 'relay-vision-0015' } })
  })
  await page.getByRole('button', { name: '测试连接' }).click()
  const picker = page.getByRole('dialog', { name: '用哪个模型测试' })
  await expect(picker.getByRole('button').first()).toHaveText('relay-code-0400')
  await picker.getByRole('searchbox', { name: '搜索测试模型' }).fill('VISION 15')
  await expect(picker.getByRole('button', { name: 'relay-vision-0015', exact: true })).toBeVisible()
  await picker.getByRole('button', { name: 'relay-vision-0015', exact: true }).click()
  await expect(page.getByText(/测试通过，可以使用 relay-vision-0015/u)).toBeVisible()
  expect(tests).toHaveLength(1)
  expect(tests[0]).toMatchObject({ provider: 'synthetic-relay', model: 'relay-vision-0015' })
  await page.getByRole('searchbox', { name: '搜索模型列表' }).fill('code-045')
  await expect(page.getByText('匹配 10 个，共 102 个模型', { exact: true })).toBeVisible()
  await expect(catalog.getByRole('listitem')).toHaveCount(10)
  await page.getByRole('checkbox', { name: '选择全部匹配的模型' }).check()
  await catalog.getByRole('checkbox', { name: '选择模型 relay-code-0451' }).uncheck()
  await expect(page.getByText('已选 9 个')).toBeVisible()
  await expect(page.getByText(/测试通过，可以使用 relay-vision-0015/u)).toBeHidden({ timeout: 10000 })
  await page.screenshot({ path: '.local/model-list-bulk-1440.png', animations: 'disabled' })
  await page.setViewportSize({ width: 375, height: 812 })
  await page.getByRole('searchbox', { name: '搜索模型列表' }).scrollIntoViewIfNeeded()
  await page.screenshot({ path: '.local/model-list-bulk-375.png', animations: 'disabled' })
  await search.scrollIntoViewIfNeeded()
  await page.screenshot({ path: '.local/model-discovery-candidates-375.png', animations: 'disabled' })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.getByRole('button', { name: '删除所选' }).click()
  await expect(page.getByText('已删除 9 个模型，保存后生效。')).toBeVisible()
  await expect(catalog.getByRole('listitem')).toHaveCount(1)
  await expect(page.getByText('匹配 1 个，共 93 个模型', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: '保存供应商' }).click()
  await expect.poll(() => saved.length).toBe(1)
  const models = HostApiContracts.llmSaveProvider.request.parse(saved[0]).models!.map((model) => model.id)
  expect(models).toHaveLength(93)
  expect(models.slice(0, 2)).toEqual(['relay-vision-0012', 'relay-vision-0015'])
  expect(models).toContain('relay-code-0451')
  expect(models).not.toContain('relay-code-0450')
  expect(failures).toEqual([])
})

test('model cards keep drafts and selection independently through collapse and search', async ({ page }, testInfo) => {
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  const saved: unknown[] = []
  await stubRelay(page, saved)
  await page.setViewportSize({ width: 375, height: 812 })
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.goto('/settings/models?provider=synthetic-relay')
  await page.getByRole('button', { name: '获取可用模型', exact: true }).click()
  await page.getByRole('button', { name: '全部加入（1500）' }).click()
  const catalog = page.getByRole('group', { name: '模型列表' })
  const search = page.getByRole('searchbox', { name: '搜索模型列表' })
  await expect(catalog.getByRole('listitem')).toHaveCount(200)
  await expect(catalog.getByRole('textbox')).toHaveCount(0)
  await search.fill('vision-049')
  const first = catalog.getByRole('listitem').filter({ hasText: 'relay-vision-0490' })
  const other = catalog.getByRole('listitem').filter({ hasText: 'relay-vision-0491' })
  const toggle = first.getByRole('button', { name: /^(展开|收起)模型 /u })
  await first.getByRole('checkbox').check()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await toggle.press('Enter')
  await other.getByRole('button', { name: /^展开模型/u }).click()
  await expect(catalog.getByRole('textbox', { name: '模型 ID' })).toHaveCount(2)
  await first.getByRole('textbox', { name: /的显示名/u }).fill('示例长名称'.repeat(12))
  await first.getByRole('textbox', { name: /的上下文长度/u }).fill('128000')
  await first.getByRole('switch').click()
  await first.getByRole('button', { name: /的思考档位/u }).click()
  await page.getByRole('dialog').getByRole('checkbox', { name: '高', exact: true }).check()
  await page.keyboard.press('Escape')
  await toggle.press('Space')
  await expect(toggle).toHaveAccessibleDescription(/上下文 12.8 万.*思考 高.*视觉 关/u)
  await expect(other.getByRole('textbox', { name: '模型 ID' })).toBeVisible()
  await expect(first.getByRole('checkbox')).toBeChecked()
  await search.fill('vision-002')
  await expect(first).toHaveCount(0)
  await search.fill('vision-049')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(other.getByRole('textbox', { name: '模型 ID' })).toBeVisible()
  await expect(first.getByRole('checkbox')).toBeChecked()
  await search.evaluate((element) => element.scrollIntoView({ block: 'start' }))
  await page.screenshot({ path: testInfo.outputPath('cards.png'), animations: 'disabled' })
  await toggle.click()
  await expect(first.getByRole('textbox', { name: /的上下文长度/u })).toHaveValue('128000')
  await expect(first.getByRole('switch')).not.toBeChecked()
  await first.getByRole('textbox', { name: /的最大输出/u }).fill('-1')
  await toggle.click()
  await search.fill('')
  await expect(first).toHaveCount(0)
  await page.getByRole('button', { name: '定位模型' }).click()
  await expect(first.getByRole('textbox', { name: '模型 ID' })).toBeFocused()
  await first.getByRole('textbox', { name: /的最大输出/u }).fill('4096')
  await expect(page.getByRole('button', { name: '定位模型' })).toHaveCount(0)
  await toggle.click()
  await catalog.getByRole('button', { name: '添加模型' }).click()
  const blank = catalog.getByRole('textbox', { name: '模型 ID' }).last()
  await expect(blank).toBeFocused()
  await blank.fill('custom-' + 'model-id-'.repeat(10))
  await catalog.getByRole('button', { name: /^收起模型 custom-/u }).click()
  const long = catalog.getByRole('button', { name: /^展开模型 custom-/u })
  await expect(long).toBeInViewport()
  expect((await long.boundingBox())!.height).toBeLessThanOrEqual(64)
  expect(await catalog.getByRole('list').evaluate((list) => list.scrollWidth <= list.clientWidth + 1)).toBe(true)
  await catalog.getByRole('button', { name: /^删除模型 custom-/u }).click()
  await page.getByRole('button', { name: '保存供应商' }).click()
  await expect.poll(() => saved.length).toBe(1)
  const models = HostApiContracts.llmSaveProvider.request.parse(saved[0]).models!
  expect(models).toHaveLength(1500)
  expect(models.find((model) => model.id === 'relay-vision-0490')).toMatchObject({
    name: '示例长名称'.repeat(12),
    contextWindow: 128000,
    maxTokens: 4096,
    inputModalities: ['text'],
    reasoningEfforts: ['high'],
  })
  expect(failures).toEqual([])
})

test('saving a provider adds the picked models and can open the provider to extensions', async ({ page }) => {
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') failures.push(message.text())
  })
  const saved: unknown[] = []
  await stubRelay(page, saved)
  let open = false
  const accessView = () => ({
    credentials: [],
    modelProviders: [{ provider: 'synthetic-relay', name: '示例中转站', open }],
    requests: [],
  })
  await page.route('**/api/settings/credentials', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    await route.fulfill({ json: accessView() })
  })
  await page.route('**/api/settings/credentials/model-providers/synthetic-relay', async (route) => {
    open = HostApiContracts.setModelProviderAccess.request.parse(route.request().postDataJSON()).open
    await route.fulfill({ json: accessView() })
  })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/settings/models?provider=synthetic-relay')

  await page.getByRole('button', { name: '获取可用模型', exact: true }).click()
  const candidates = page.getByRole('group', { name: '可加入的模型' })
  await page.getByRole('searchbox', { name: '搜索可加入的模型' }).fill('chat-000')
  await candidates.getByRole('button', { name: 'relay-chat-0001', exact: true }).click()
  await candidates.getByRole('button', { name: 'relay-chat-0002', exact: true }).click()
  await expect(page.getByRole('group', { name: '模型列表' })).toContainText('还没有模型')
  await page.getByRole('button', { name: '保存供应商' }).click()
  await expect.poll(() => saved.length).toBe(1)
  const models = HostApiContracts.llmSaveProvider.request.parse(saved[0]).models!.map((model) => model.id)
  expect(models).toEqual(['relay-chat-0001', 'relay-chat-0002'])
  await expect(page.getByText('供应商配置已保存，所选的 2 个模型已一并加入')).toBeVisible()

  const access = page.getByRole('switch', { name: '允许智能体主动在扩展配置中使用此供应商模型' })
  await expect(access).not.toBeChecked()
  await expect(page.getByText('关闭时，扩展读取模型列表看不到这家供应商的模型。')).toBeVisible()
  await access.click()
  await expect(access).toBeChecked()
  expect(open).toBe(true)
  await access.scrollIntoViewIfNeeded()
  await page.screenshot({ path: '.local/model-provider-extension-access-1440.png', animations: 'disabled' })
  expect(failures).toEqual([])
})

test('NekroAPI leads the add dialog and its model list keeps only chat models', async ({ page }) => {
  const failures: string[] = []
  page.on('pageerror', (error) => failures.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') failures.push(message.text())
  })
  const discoverRequests: unknown[] = []
  await page.route('**/api/llm/discover-models', async (route) => {
    discoverRequests.push(route.request().postDataJSON())
    await route.fulfill({
      json: {
        models: [
          { id: 'claude-synthetic' },
          { id: 'claude-synthetic-nocache' },
          { id: 'gemini-synthetic' },
          { id: 'gpt-synthetic' },
          { id: 'gpt-image-2' },
          { id: 'gemini-3-pro-image' },
          { id: 'text-embedding-synthetic' },
          { id: 'bge-reranker-synthetic' },
        ],
      },
    })
  })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/settings/models')
  await page.getByRole('button', { name: '添加供应商' }).first().click()
  const dialog = page.getByRole('dialog', { name: '添加模型供应商' })
  await expect(dialog).toContainText('NekroAPI（推荐）')
  await page.screenshot({ path: '.local/nekro-api-add-dialog-1440.png', animations: 'disabled' })
  await dialog.getByRole('combobox').click()
  await expect(page.getByRole('option', { name: 'NekroAPI · Claude', exact: true })).toBeVisible()
  await page.screenshot({ path: '.local/nekro-api-add-dialog-open-1440.png', animations: 'disabled' })
  await page.getByRole('option', { name: 'NekroAPI（推荐）', exact: true }).click()
  await dialog.getByRole('button', { name: '开始配置' }).click()

  await expect(page.getByRole('link', { name: '获取密钥' })).toHaveAttribute('href', 'https://api.nekro.ai')
  await page.getByLabel('API 密钥', { exact: true }).fill('synthetic-key')
  await page.getByRole('button', { name: '获取可用模型', exact: true }).click()
  await expect(page.getByText('已找到 2 个可用模型，其中 2 个尚未加入列表。')).toBeVisible()
  expect(discoverRequests).toMatchObject([{ baseURL: 'https://api.nekro.ai/v1', api: 'openai-completions' }])
  await page.screenshot({ path: '.local/nekro-api-detail-1440.png', animations: 'disabled' })
  expect(failures, failures.join('\n')).toEqual([])
})

import { describe, expect, it, vi } from 'vitest'
import { configSchema, CredentialIdSchema, type ExtensionCapabilities, type JsonValue } from '@nekro-nxt/contracts'
import { extensionManifestSchema } from '@nekro-nxt/extension-runtime'
import type { NxtCallContext, NxtPromptRenderApi } from '@nekro-nxt/extension-sdk'
import {
  memoryNxtJobs,
  memoryNxtStorage,
  resolveExtensionSecret,
  type NamedCredentialResolver,
  type NamedCredentialUse,
} from '../src/extension-host-backends.js'
import {
  createNxtHostService,
  NxtCapabilityError,
  type NxtPromptRegistry,
  type NxtServiceBackends,
  type NxtServiceBinding,
} from '../src/extension-host-service.js'
import { memoryIndexEngine } from '../src/extension-index.js'
import { emptyExtensionLibrary, unusedNxtBackends, unusedMediaBackends } from './fixtures/unused-nxt-backends.js'
import { commitExtensionConfigWithSecrets, maskExtensionSecrets } from '../src/extension-secret-config.js'

const callContext: NxtCallContext = {
  agent: { id: 'agt_FIXTURE', name: '示例智能体' },
  channel: { id: 'chn_FIXTURE', kind: 'group', displayName: '示例群' },
  latestInbound: {
    logicalMessageId: 'msg_FIXTURE',
    sender: { memberId: 'mbr_FIXTURE', displayName: '示例成员' },
    text: '你好',
    receivedAt: 1,
  },
}

/** Secret fields the fixture Manifest declares in the agent layer. */
const DECLARED_SECRETS = ['token', 'plain', 'missing', 'named', 'requestOnly', 'foreign']

const fixture = (
  capabilities: ExtensionCapabilities | undefined,
  config: JsonValue = {},
  options: { readonly sdk?: number; readonly namedCredential?: NamedCredentialResolver } = {},
) => {
  const fetch = vi.fn<NxtServiceBackends['fetch']>(() =>
    Promise.resolve({
      url: 'https://api.example.com/',
      status: 200,
      headers: {},
      contentType: 'text/plain',
      text: 'ok',
    }),
  )
  const createAsset = vi.fn<NxtServiceBackends['createAsset']>((_channelId, input) =>
    Promise.resolve({
      assetId: 'ast_FIXTURE',
      byteSize: (input.text ?? input.base64 ?? '').length,
      mediaType: 'text/plain',
    }),
  )
  const complete = vi.fn<NxtServiceBackends['complete']>((_binding, request, maxOutputTokens) =>
    Promise.resolve({ text: `reply:${request.messages.length}:${maxOutputTokens}` }),
  )
  const facts = {
    resolveCredential: (reference: string) => Promise.resolve(`secret-of:${reference}`),
    ...(options.namedCredential === undefined ? {} : { namedCredential: options.namedCredential }),
  }
  const backends: NxtServiceBackends = {
    ...unusedMediaBackends(),
    fetch,
    complete,
    storage: memoryNxtStorage(() => 1),
    jobs: memoryNxtJobs(),
    platform: {
      catalog: () =>
        Promise.resolve({
          adapterKey: 'onebot-11',
          raw: true,
          actions: [
            { name: 'like_member', title: '点赞', description: '给成员点赞', risk: 'low' as const, parameters: {} },
            { name: 'mute_member', title: '禁言', description: '禁言成员', risk: 'admin' as const, parameters: {} },
          ],
        }),
      invoke: (_binding, action, args) =>
        Promise.resolve({ status: 'succeeded' as const, message: action, value: args }),
      raw: (_binding, api) => Promise.resolve({ status: 'succeeded' as const, message: api }),
      selfPlatformUserId: () => Promise.resolve('10001'),
    },
    secret: async (binding, key) => (await resolveExtensionSecret(facts, binding, key, 'program'))?.value,
    requestSecret: (binding, key, targetHost) => resolveExtensionSecret(facts, binding, key, 'request', targetHost),
    createAsset,
    callContext: () => Promise.resolve(callContext),
    members: {
      describe: (_channelId, memberId) =>
        Promise.resolve(memberId === 'mbr_SELF' ? { memberId, self: true as const } : undefined),
    },
    library: emptyExtensionLibrary(),
    files: unusedNxtBackends().files,
    index: memoryIndexEngine(),
    models: {
      list: () => Promise.resolve([]),
      complete: () => Promise.reject(new Error('Unexpected model call.')),
    },
    history: {
      list: () => Promise.resolve({ messages: [] }),
      search: () => Promise.resolve([]),
    },
  }
  const binding: NxtServiceBinding = {
    ...(options.sdk === undefined ? {} : { sdk: options.sdk }),
    mode: 'activation',
    agentId: 'agt_FIXTURE',
    ownerKey: 'ext_FIXTURE',
    displayName: '示例扩展',
    channelId: 'chn_FIXTURE',
    capabilities: () => capabilities,
    config: () => config,
    declaredSecrets: () => ({ config: DECLARED_SECRETS, hostConfig: [] }),
  }
  const sections: { name: string; text: string }[] = []
  const contexts = new Map<string, () => string>()
  const turnStarts = new Set<() => Promise<void>>()
  const prompt: NxtPromptRegistry = {
    section: (section) => {
      sections.push(section)
      return () => undefined
    },
    context: (entry) => {
      contexts.set(entry.name, entry.text)
      return () => contexts.delete(entry.name)
    },
    onTurnStart: (listener) => {
      turnStarts.add(listener)
      return () => turnStarts.delete(listener)
    },
  }
  return {
    nxt: createNxtHostService(binding, backends, prompt),
    fetch,
    complete,
    createAsset,
    sections,
    contexts,
    startTurn: async () => {
      for (const listener of turnStarts) await listener()
    },
  }
}

describe('nxt Host service', () => {
  it('names the Manifest field to add when a capability is missing', async () => {
    const { nxt } = fixture(undefined)
    await expect(nxt.http.fetch('https://api.example.com/')).rejects.toThrow(/permissions\.agent/u)
    await expect(nxt.storage.get('key')).rejects.toBeInstanceOf(NxtCapabilityError)
    await expect(nxt.assets.create({ text: 'x' })).rejects.toThrow(/assets/u)
    await expect(nxt.history.list()).rejects.toThrow(/history/u)
    expect(() => nxt.prompt.static('usage', '用法')).toThrow(/kind: 'static'/u)
  })

  it('renders and parses without any declared capability', async () => {
    const { nxt } = fixture(undefined)
    const image = await nxt.render.svg('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>', { scale: 1 })
    expect(image).toMatchObject({ mediaType: 'image/png', width: 10, height: 10 })
    expect(
      (await nxt.parse.html('<p>示例 <a href="/a">链接</a></p>', { url: 'https://example.com/', mode: 'full' }))
        .markdown,
    ).toBe('示例 [链接](https://example.com/a)')
    expect((await nxt.parse.feed('<rss><channel><title>示例</title></channel></rss>')).title).toBe('示例')
  })

  it('derives the egress policy from the declaration and the user-configured host', async () => {
    const domains = fixture({ network: { mode: 'domains', domains: ['api.example.com'] } })
    await domains.nxt.http.fetch('https://api.example.com/v1')
    expect(domains.fetch.mock.calls[0]?.[0]).toEqual({ mode: 'domains', domains: ['api.example.com'] })

    const configured = fixture(
      { network: { mode: 'config', fields: ['baseUrl'] } },
      { baseUrl: 'http://search.example.lan:8080/api' },
    )
    await configured.nxt.http.fetch('http://search.example.lan:8080/api/search')
    expect(configured.fetch.mock.calls[0]?.[0]).toEqual({ mode: 'config', hosts: ['search.example.lan:8080'] })

    const open = fixture(
      { network: { mode: 'unrestricted', purpose: '下载任意图片' } },
      { baseUrl: 'http://127.0.0.1:7860' },
    )
    await open.nxt.http.fetch('https://cdn.example.com/a.png')
    expect(open.fetch.mock.calls[0]?.[0]).toEqual({ mode: 'unrestricted' })

    // Address fields under `unrestricted` read the same hosts as `config` mode.
    const openWithFields = fixture(
      { network: { mode: 'unrestricted', purpose: '下载任意图片', fields: ['baseUrl'] } },
      { baseUrl: 'http://127.0.0.1:7860/v1' },
    )
    await openWithFields.nxt.http.fetch('http://127.0.0.1:7860/v1/images')
    expect(openWithFields.fetch.mock.calls[0]?.[0]).toEqual({ mode: 'unrestricted', hosts: ['127.0.0.1:7860'] })
  })

  it('isolates storage by declared scope and requires a member for member scope', async () => {
    const { nxt } = fixture({ storage: { scopes: ['agent', 'channel', 'member'] } })
    await nxt.storage.set('mood', { level: 'friendly' })
    await nxt.storage.set('mood', { level: 'busy' }, { scope: 'channel' })
    await nxt.storage.set('mood', 'warm', { scope: 'member', memberId: 'mbr_FIXTURE' })
    expect(await nxt.storage.get('mood')).toEqual({ level: 'friendly' })
    expect(await nxt.storage.get('mood', { scope: 'channel' })).toEqual({ level: 'busy' })
    expect(await nxt.storage.get('mood', { scope: 'member', memberId: 'mbr_FIXTURE' })).toBe('warm')
    await expect(nxt.storage.get('mood', { scope: 'member' })).rejects.toThrow(/memberId/u)
    await expect(nxt.storage.get('mood', { scope: 'shared' })).rejects.toThrow(/shared/u)
    await expect(nxt.storage.set('bad key!', 1)).rejects.toThrow(/存储键/u)
    expect((await nxt.storage.list({ prefix: 'mo' })).entries.map(({ key }) => key)).toEqual(['mood'])
  })

  it('enforces the declared storage quota', async () => {
    const { nxt } = fixture({ storage: { scopes: ['agent'], quotaBytes: 1024 } })
    await nxt.storage.set('a', 'x'.repeat(900))
    await expect(nxt.storage.set('b', 'x'.repeat(200))).rejects.toThrow(/存储已满/u)
    await nxt.storage.set('a', 'x'.repeat(100))
    await nxt.storage.set('b', 'x'.repeat(200))
  })

  // Downloads into Assets are covered with real work files in extension-files.spec.ts.
  it('saves channel assets', async () => {
    const { nxt } = fixture({ assets: { write: true } })
    expect(await nxt.assets.create({ text: 'poster' })).toMatchObject({ assetId: 'ast_FIXTURE' })
  })

  it('labels static sections and renders dynamic context once per turn within its budget', async () => {
    const { nxt, sections, contexts, startTurn } = fixture({
      storage: { scopes: ['agent'] },
      context: [
        { name: 'usage', kind: 'static', maxChars: 100 },
        { name: 'mood', kind: 'dynamic', maxChars: 10 },
      ],
    })
    nxt.prompt.static('usage', '查询天气时调用 weather_today。')
    expect(sections[0]?.text).toBe('[扩展：示例扩展]\n查询天气时调用 weather_today。')

    await nxt.storage.set('mood', 'friendly')
    const render = vi.fn(
      async ({ storage }: NxtPromptRenderApi) => `当前心情：${JSON.stringify(await storage.get('mood'))}，持续很久`,
    )
    nxt.prompt.dynamic('mood', render)
    const text = () => [...contexts.values()][0]?.()
    expect(text()).toBe('')
    await startTurn()
    expect(text()).toBe('[扩展：示例扩展]\n当前心情："fri…')
    expect(text()).toBe(text())
    expect(render).toHaveBeenCalledTimes(1)
    expect(() => nxt.prompt.dynamic('mood', () => '')).toThrow(/已注册/u)
  })

  it('keeps the previous dynamic snapshot when a render fails', async () => {
    const { nxt, contexts, startTurn } = fixture({ context: [{ name: 'mood', kind: 'dynamic', maxChars: 50 }] })
    let fail = false
    nxt.prompt.dynamic('mood', () => {
      if (fail) throw new Error('fixture failure')
      return '稳定'
    })
    await startTurn()
    fail = true
    await startTurn()
    expect([...contexts.values()][0]?.()).toBe('[扩展：示例扩展]\n稳定')
  })

  it('budgets model calls per turn and caps the output length to the declaration', async () => {
    const missing = fixture(undefined)
    await expect(missing.nxt.llm.complete({ messages: [{ role: 'user', text: '分类' }] })).rejects.toThrow(/llm/u)

    const { nxt, complete, startTurn } = fixture({ llm: { maxCallsPerTurn: 2, maxOutputTokens: 256 } })
    await startTurn()
    expect(await nxt.llm.complete({ messages: [{ role: 'user', text: '分类' }], maxOutputTokens: 9999 })).toEqual({
      text: 'reply:1:256',
    })
    await nxt.llm.complete({ messages: [{ role: 'user', text: '再分类' }], maxOutputTokens: 64 })
    expect(complete.mock.calls.map(([, , tokens]) => tokens)).toEqual([256, 64])
    await expect(nxt.llm.complete({ messages: [{ role: 'user', text: '第三次' }] })).rejects.toThrow(/上限 2/u)
    await expect(nxt.llm.complete({ messages: [] })).rejects.toThrow(/messages/u)
    await startTurn()
    await expect(nxt.llm.complete({ messages: [{ role: 'user', text: '新一轮' }] })).resolves.toMatchObject({
      text: 'reply:1:256',
    })
  })

  it('validates job schedules and enforces the runtime job quota', async () => {
    const missing = fixture({ jobs: { declared: [] } })
    await expect(missing.nxt.jobs.schedule({ label: '提醒', at: Date.now() + 60_000 })).rejects.toThrow(/runtime/u)

    const { nxt } = fixture({ jobs: { runtime: { maxActive: 2 } } })
    await expect(nxt.jobs.schedule({ label: '提醒' })).rejects.toThrow(/at.*cron|cron.*at/u)
    await expect(nxt.jobs.schedule({ label: '提醒', at: 1 })).rejects.toThrow(/未来/u)
    await expect(nxt.jobs.schedule({ label: '提醒', cron: '* * *' })).rejects.toThrow(/五段/u)
    await expect(nxt.jobs.schedule({ label: '提醒', cron: '0 8 * * *', timezone: 'Not/AZone' })).rejects.toThrow(
      /时区/u,
    )
    const daily = await nxt.jobs.schedule({ label: '每日早报', cron: '0 8 * * *', timezone: 'Asia/Shanghai' })
    expect(daily).toMatchObject({ label: '每日早报', cron: '0 8 * * *' })
    expect(daily.nextRunAt).toBeGreaterThan(Date.now())
    await nxt.jobs.schedule({ label: '一次', at: Date.now() + 60_000, payload: { topic: '示例' } })
    await expect(nxt.jobs.schedule({ label: '超额', at: Date.now() + 60_000 })).rejects.toThrow(/最多保留 2/u)
    expect((await nxt.jobs.list()).map(({ label }) => label)).toEqual(['每日早报', '一次'])
    expect(await nxt.jobs.cancel(daily.jobId)).toBe(true)
    expect(await nxt.jobs.cancel(daily.jobId)).toBe(false)
  })

  it('runs only declared platform actions the channel supports and gates raw passthrough separately', async () => {
    await expect(fixture(undefined).nxt.platform.invoke('like_member', {})).rejects.toThrow(/platform/u)
    const { nxt } = fixture({
      platform: {
        actions: [
          { adapter: 'onebot-11', action: 'like_member' },
          { adapter: 'onebot-11', action: 'set_title' },
        ],
        raw: [],
      },
    })
    expect((await nxt.platform.actions()).map(({ name }) => name)).toEqual(['like_member'])
    await expect(nxt.platform.invoke('like_member', { memberId: 'mbr_FIXTURE', times: 1 })).resolves.toMatchObject({
      status: 'succeeded',
      value: { memberId: 'mbr_FIXTURE', times: 1 },
    })
    await expect(nxt.platform.invoke('mute_member', {})).rejects.toThrow(/没有声明平台动作/u)
    await expect(nxt.platform.invoke('set_title', {})).rejects.toThrow(/不支持动作/u)
    await expect(nxt.platform.raw('get_group_info', {})).rejects.toThrow(/platform\.raw/u)
    await expect(nxt.platform.selfPlatformUserId()).rejects.toThrow(/platform\.raw/u)
    const raw = fixture({ platform: { actions: [], raw: ['onebot-11'] } })
    await expect(raw.nxt.platform.raw('get_group_info', { group_id: 1 })).resolves.toMatchObject({
      status: 'succeeded',
    })
    // The account's platform id is only for extensions already trusted with the raw API.
    await expect(raw.nxt.platform.selfPlatformUserId()).resolves.toBe('10001')
    // Who a member is needs no capability.
    await expect(fixture(undefined).nxt.members.describe('mbr_SELF')).resolves.toEqual({
      memberId: 'mbr_SELF',
      self: true,
    })
  })

  it('reads secrets only from Host credential references in declared secret fields', async () => {
    const { nxt } = fixture(undefined, {
      token: 'credential:local:0123456789abcdef0123456789abcdef',
      plain: 'not-a-reference',
      undeclared: 'credential:local:0123456789abcdef0123456789abcdef',
    })
    expect(await nxt.secrets.get('token')).toBe('secret-of:credential:local:0123456789abcdef0123456789abcdef')
    expect(await nxt.secrets.get('plain')).toBeUndefined()
    expect(await nxt.secrets.get('missing')).toBeUndefined()
    // A reference in a field the Manifest does not declare as a secret is never resolved.
    expect(await nxt.secrets.get('undeclared')).toBeUndefined()
  })

  it('resolves a named credential only for an agent in scope, and program reads only for program use', async () => {
    const uses: NamedCredentialUse[] = []
    const namedCredential: NamedCredentialResolver = (use) => {
      uses.push(use)
      if (use.id === 'crd_FOREIGN') return { denied: 'scope', name: '他人的密钥' }
      if (use.id === 'crd_REQUEST' && use.purpose === 'program') return { denied: 'request-only', name: '示例天气密钥' }
      return {
        value: `value-of:${use.id}`,
        usage: use.id === 'crd_REQUEST' ? 'request' : 'program',
        domains: use.id === 'crd_REQUEST' ? ['api.example.com'] : [],
      }
    }
    const { nxt } = fixture(
      undefined,
      {
        named: 'credential:named:crd_PROGRAM',
        requestOnly: 'credential:named:crd_REQUEST',
        foreign: 'credential:named:crd_FOREIGN',
      },
      { namedCredential },
    )
    expect(await nxt.secrets.get('named')).toBe('value-of:crd_PROGRAM')
    // Set but not readable: code hears why instead of mistaking it for an empty field (R-345).
    const requestOnly = nxt.secrets.get('requestOnly')
    await expect(requestOnly).rejects.toThrow(NxtCapabilityError)
    await expect(requestOnly).rejects.toThrow(
      '凭据「示例天气密钥」只用于网络请求，扩展代码读不到它的值。请在「设置 → 凭据」中打开这条凭据，查看「使用方式」。如果信任这个扩展，可以给 requestOnly 绑定「允许程序读取」的凭据，也可以请作者改用 secrets.placeholder。',
    )
    await expect(nxt.secrets.get('foreign')).rejects.toThrow(
      '凭据「他人的密钥」不对这个智能体开放。请在「设置 → 凭据」里把它开放给这个智能体，或在扩展配置里给 foreign 换一个对它开放的凭据。',
    )
    // An empty field is still just unset.
    expect(await nxt.secrets.get('missing')).toBeUndefined()
    expect(uses.map((use) => [use.id, use.agentId, use.purpose, use.extensionId])).toEqual([
      ['crd_PROGRAM', 'agt_FIXTURE', 'program', 'ext_FIXTURE'],
      ['crd_REQUEST', 'agt_FIXTURE', 'program', 'ext_FIXTURE'],
      ['crd_FOREIGN', 'agt_FIXTURE', 'program', 'ext_FIXTURE'],
    ])
  })

  it('says why a bound credential cannot be read on the host layer and in a trial run', async () => {
    const facts = {
      resolveCredential: () => Promise.reject(new Error('Unexpected store read.')),
      namedCredential: ((use) =>
        use.purpose === 'program' && use.id === 'crd_REQUEST'
          ? { denied: 'request-only', name: '示例天气密钥' }
          : use.agentId === undefined
            ? { denied: 'scope', name: '示例天气密钥' }
            : {
                value: 'request-only-fixture-key',
                usage: 'request',
                domains: ['api.example.com'],
              }) satisfies NamedCredentialResolver,
    }
    const binding = (mode: NxtServiceBinding['mode'], agentId: string): NxtServiceBinding => ({
      mode,
      agentId,
      ownerKey: 'ext_FIXTURE',
      displayName: '示例扩展',
      channelId: '',
      capabilities: () => undefined,
      config: () => ({}),
      hostConfig: () => ({ apiKey: 'credential:named:crd_REQUEST' }),
      declaredSecrets: () => ({ config: [], hostConfig: ['apiKey'] }),
    })
    // The host layer serves every agent, so a credential open to only some of them stays out of reach.
    await expect(
      resolveExtensionSecret(facts, binding('host', ''), 'apiKey', 'request', 'api.example.com'),
    ).rejects.toThrow(
      '凭据「示例天气密钥」只对部分智能体开放，扩展的本机层读不到它。请在「设置 → 凭据」里把它的可用智能体改为全部智能体，或在扩展的本机配置里给 apiKey 换一个对全部智能体开放的凭据。',
    )
    // A trial run's author is pointed at testConfig and placeholders, not at someone else's extension settings.
    await expect(resolveExtensionSecret(facts, binding('dynamic', 'agt_FIXTURE'), 'apiKey', 'program')).rejects.toThrow(
      "凭据「示例天气密钥」只用于网络请求，扩展代码读不到它的值。用 secrets.placeholder('apiKey') 把它放进 http.fetch 的请求，或在 testConfig 里给 apiKey 换一个允许程序读取的凭据。",
    )
    await expect(
      resolveExtensionSecret(facts, binding('dynamic', 'agt_FIXTURE'), 'apiKey', 'request', 'api.example.com'),
    ).resolves.toEqual({ value: 'request-only-fixture-key', domains: ['api.example.com'] })
  })

  it('fills credential placeholders in requests the host sends, never handing the value to code', async () => {
    const namedCredential: NamedCredentialResolver = (use) =>
      use.id === 'crd_REQUEST'
        ? { value: 'request-only-fixture-key', usage: 'request', domains: ['api.example.com'] }
        : { denied: 'scope', name: '他人的密钥' }
    const network = { network: { mode: 'domains' as const, domains: ['api.example.com'] } }
    const { nxt, fetch } = fixture(
      network,
      { requestOnly: 'credential:named:crd_REQUEST', foreign: 'credential:named:crd_FOREIGN' },
      { sdk: 12, namedCredential },
    )
    const token = nxt.secrets.placeholder('requestOnly')
    expect(token).toMatch(/^\{\{nxt-credential:[a-f0-9]{24}\}\}$/u)
    expect(nxt.secrets.placeholder('requestOnly')).toBe(token)
    expect(token).not.toContain('request-only-fixture-key')

    await nxt.http.fetch(`https://api.example.com/v1?key=${token}`, { headers: { authorization: `Bearer ${token}` } })
    expect(fetch.mock.calls[0]?.[3]).toEqual([
      { token, value: 'request-only-fixture-key', domains: ['api.example.com'] },
    ])

    const foreign = nxt.secrets.placeholder('foreign')
    await expect(nxt.http.fetch(`https://api.example.com/?k=${foreign}`)).rejects.toThrow(
      '凭据「他人的密钥」不对这个智能体开放。',
    )
    const missing = nxt.secrets.placeholder('missing')
    await expect(nxt.http.fetch(`https://api.example.com/?k=${missing}`)).rejects.toThrow(
      '凭据字段 missing 还没有填写，请求没有发出去。',
    )
    expect(fetch).toHaveBeenCalledTimes(1)
    await expect(
      nxt.http.fetch('https://api.example.com/?k={{nxt-credential:0123456789abcdef01234567}}'),
    ).rejects.toThrow('不属于这个扩展')
    expect(() => fixture(network, {}, { sdk: 11 }).nxt.secrets.placeholder('requestOnly')).toThrow('requires.sdk')
  })

  it('hands code placeholders for secret fields in config() and never sends a stored reference (#143, #144)', async () => {
    const namedCredential: NamedCredentialResolver = (use) =>
      use.id === 'crd_REQUEST'
        ? { value: 'request-only-fixture-key', usage: 'request', domains: ['api.example.com'] }
        : undefined
    const network = { network: { mode: 'domains' as const, domains: ['api.example.com'] } }
    const stored = { city: '示例市', requestOnly: 'credential:named:crd_REQUEST' }
    const { nxt, fetch } = fixture(network, stored, { sdk: 12, namedCredential })

    const token = nxt.secrets.placeholder('requestOnly')
    const config = nxt.config()
    expect(config).toMatchObject({ city: '示例市', requestOnly: token })
    expect(JSON.stringify(config)).not.toContain('credential:named:')
    await nxt.http.fetch('https://api.example.com/v1', { headers: { authorization: `Bearer ${token}` } })
    expect(fetch.mock.calls[0]?.[3]).toEqual([
      { token, value: 'request-only-fixture-key', domains: ['api.example.com'] },
    ])
    // The same token comes from another `nxt` of the extension, such as the host layer's in the factory.
    expect(fixture(network, stored, { sdk: 12 }).nxt.secrets.placeholder('requestOnly')).toBe(token)

    await expect(
      nxt.http.fetch('https://api.example.com/v1', {
        headers: { authorization: 'Bearer credential:named:crd_REQUEST' },
      }),
    ).rejects.toThrow('凭据的内部引用')
    // The credential's name instead of the field's: saving or enabling would not help, so say so.
    const byName = nxt.secrets.placeholder('示例 API Key')
    await expect(nxt.http.fetch(`https://api.example.com/?k=${byName}`)).rejects.toThrow(
      /「示例 API Key」不是这个扩展的凭据字段.*requestOnly/u,
    )
    expect(fetch).toHaveBeenCalledTimes(1)

    // Without placeholder support the field is simply absent.
    expect(fixture(network, stored, { sdk: 11 }).nxt.config()).toEqual({ city: '示例市' })
  })

  it('says which request header is not text instead of failing inside the egress (#145)', async () => {
    const { nxt, fetch } = fixture({ network: { mode: 'domains', domains: ['api.example.com'] } }, {}, { sdk: 12 })
    // What `{ 'api-key': ctx.config().apiKey }` sends when the field is not there.
    const headers: Record<string, string> = {}
    Reflect.set(headers, 'api-key', undefined)
    await expect(nxt.http.fetch('https://api.example.com/v1', { headers })).rejects.toThrow(
      '请求头「api-key」的值是 undefined',
    )
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe.each(['host', 'agent'] as const)('extension %s secret configuration', (layer) => {
  const manifest = extensionManifestSchema.parse({
    schemaVersion: 7,
    extensionId: 'ext_FIXTURE',
    revisionId: 'xrv_FIXTURE',
    entrypoints: { host: 'source/host.ts' },
    contributions: [{ kind: 'tool', name: 'secret_probe', description: '凭据探针' }],
    config: {
      [layer]: {
        schema: configSchema.object({ city: configSchema.string('城市'), token: configSchema.secret('令牌') }),
      },
    },
  })

  it('never returns secret references to the client', () => {
    expect(maskExtensionSecrets(manifest, layer, { city: '示例市', token: 'credential:local:ref' })).toEqual({
      config: { city: '示例市' },
      configuredSecrets: ['token'],
    })
  })

  it('stores new secrets, keeps old ones on empty drafts and cleans up on failure', async () => {
    const saved: string[] = []
    const deleted: string[] = []
    const credentials = {
      save: (secret: string) => {
        saved.push(secret)
        return Promise.resolve(`credential:local:new${saved.length}`)
      },
      delete: (reference: string) => {
        deleted.push(reference)
        return Promise.resolve()
      },
    }
    const kept = await commitExtensionConfigWithSecrets({
      manifest,
      layer,
      previous: { city: '旧市', token: 'credential:local:old' },
      config: { city: '新市', token: 'client-forged-reference' },
      secrets: { token: '' },
      credentials,
      commit: (config) => Promise.resolve(config),
    })
    expect(kept).toEqual({ city: '新市', token: 'credential:local:old' })

    const replaced = await commitExtensionConfigWithSecrets({
      manifest,
      layer,
      previous: { city: '旧市', token: 'credential:local:old' },
      config: { city: '新市' },
      secrets: { token: 'fixture-secret' },
      credentials,
      commit: (config) => Promise.resolve(config),
    })
    expect(replaced).toEqual({ city: '新市', token: 'credential:local:new1' })
    expect(deleted).toEqual(['credential:local:old'])

    await expect(
      commitExtensionConfigWithSecrets({
        manifest,
        layer,
        previous: { token: 'credential:local:old' },
        config: {},
        secrets: { token: 'second-secret' },
        credentials,
        commit: () => Promise.reject(new Error('fixture commit failure')),
      }),
    ).rejects.toThrow('fixture commit failure')
    expect(deleted).toEqual(['credential:local:old', 'credential:local:new2'])
    await expect(
      commitExtensionConfigWithSecrets({
        manifest,
        layer,
        previous: {},
        config: {},
        secrets: { city: 'x' },
        credentials,
        commit: (config) => Promise.resolve(config),
      }),
    ).rejects.toThrow(/不是凭据字段/u)
  })

  it('binds a secret field to a named credential and lists the binding, never deleting the credential', async () => {
    const deleted: string[] = []
    const credentials = {
      save: () => Promise.reject(new Error('nothing is typed')),
      delete: (reference: string) => {
        deleted.push(reference)
        return Promise.resolve()
      },
    }
    const known = CredentialIdSchema.parse('crd_WEATHER')
    const bound = await commitExtensionConfigWithSecrets({
      manifest,
      layer,
      previous: { city: '旧市', token: 'credential:local:old' },
      config: { city: '新市' },
      secrets: undefined,
      bindings: { token: known },
      credentialExists: (id) => id === known,
      credentials,
      commit: (config) => Promise.resolve(config),
    })
    expect(bound).toEqual({ city: '新市', token: 'credential:named:crd_WEATHER' })
    expect(deleted).toEqual(['credential:local:old'])
    expect(maskExtensionSecrets(manifest, layer, bound)).toEqual({
      config: { city: '新市' },
      configuredSecrets: ['token'],
      boundCredentials: { token: known },
    })

    const cleared = await commitExtensionConfigWithSecrets({
      manifest,
      layer,
      previous: bound,
      config: { city: '新市' },
      secrets: undefined,
      bindings: { token: null },
      credentialExists: () => true,
      credentials,
      commit: (config) => Promise.resolve(config),
    })
    expect(cleared).toEqual({ city: '新市' })
    expect(deleted).toEqual(['credential:local:old'])
    await expect(
      commitExtensionConfigWithSecrets({
        manifest,
        layer,
        previous: {},
        config: {},
        secrets: undefined,
        bindings: { token: CredentialIdSchema.parse('crd_GONE') },
        credentialExists: () => false,
        credentials,
        commit: (config) => Promise.resolve(config),
      }),
    ).rejects.toThrow('已不存在')
  })
})

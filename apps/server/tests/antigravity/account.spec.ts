import { afterEach, expect, it, vi } from 'vitest'
import { HostApiContracts } from '@nekro-nxt/contracts'
import { AntigravityAccount, loginUrl, quotas } from '../../src/antigravity/account.js'
import { accountDockerArgs } from '../../src/antigravity/transport.js'

const account = 'observer@example.invalid'
const url = 'https://accounts.google.com/o/oauth2/auth?example=1'
const quota = JSON.stringify({
  command: {
    data: {
      groups: [
        {
          name: '示例',
          buckets: [
            {
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.25,
              reset_time: '2030-01-01T08:00:00Z',
            },
          ],
        },
      ],
    },
  },
  response: 'private',
})
function fixture(fraction = 0.25) {
  let logged = false
  const stop = vi.fn(async () => {})
  const submit = vi.fn((code: string) => {
    logged = code === 'example'
    return Promise.resolve({ ok: logged, stdout: '', stderr: logged ? '' : 'private ' + code })
  })
  const reads = vi.fn()
  const status = vi.fn()
  const service = new AntigravityAccount((command) => {
    if (command === 'usage') reads()
    if (command === 'status') status()
    if (command === 'logout') logged = false
    const ok = command !== 'status' || logged
    return Promise.resolve({
      stop,
      submit,
      wait: () => {},
      link: Promise.resolve(url),
      done:
        command === 'start'
          ? new Promise<never>(() => {})
          : Promise.resolve({
              ok,
              stdout:
                command === 'usage'
                  ? quota.replace('0.25', String(fraction))
                  : logged
                    ? 'Signed in as ' + account + ' (Google OAuth).'
                    : '',
              stderr: ok ? '' : 'Error: not signed in',
            }),
    })
  })
  async function start() {
    const view = await service.request({ action: 'start' })
    if (view.state !== 'pending') throw Error('Expected a pending authorization')
    return view.id
  }
  return { start, service, stop, submit, reads, status }
}
afterEach(() => {
  vi.useRealTimers()
})
it('accepts only complete Google URLs and single-line codes', () => {
  expect(loginUrl(url)).toBeUndefined()
  expect(loginUrl('Open\n  ' + url + '\r\nPaste')).toBe(url)
  expect(loginUrl(url.replace('.com/', '.com.invalid/') + '\n')).toBeUndefined()
  const args = accountDockerArgs('example', 'nxt-agy-profile', ['login', '--no-browser'])
  expect(args).toContain('type=volume,src=nxt-agy-profile,dst=/profile')
  expect(args.slice(-3)).toEqual(['nxt-agy:local', 'login', '--no-browser'])
  expect(() =>
    HostApiContracts.antigravityAccount.parseRequest({
      action: 'finish',
      id: 'f0000000-0000-4000-8000-000000000001',
      code: 'one\ntwo',
    }),
  ).toThrow()
  expect(() => quotas('private')).toThrow('无法识别')
})
it('keeps a single-use authorization and checks the current account before logout', async () => {
  const { service, start, submit } = fixture()
  expect(await service.request({ action: 'status' })).toEqual({ state: 'signed-out' })
  const id = await start()
  await expect(service.request({ action: 'finish', id: 'other', code: 'example' })).rejects.toThrow('已结束')
  expect(await service.request({ action: 'finish', id, code: 'example' })).toEqual({ state: 'signed-in', account })
  await expect(service.request({ action: 'finish', id, code: 'example' })).rejects.toThrow('已结束')
  expect(submit).toHaveBeenCalledTimes(1)
  await expect(service.request({ action: 'logout', account: 'other@example.invalid' })).rejects.toThrow('账号已变化')
  expect(await service.request({ action: 'usage', account })).toMatchObject({
    state: 'signed-in',
    account,
    quotas: [{ group: '示例', name: '每周额度', remaining: 0.25, reset: '2030-01-01T08:00:00Z' }],
  })
  expect(await service.request({ action: 'logout', account })).toEqual({ state: 'signed-out' })
  await service.dispose()
})
it('expires, cancels and disposes pending logins and does not echo CLI errors', async () => {
  vi.useFakeTimers()
  const { service, start, stop } = fixture()
  const id = await start()
  await vi.advanceTimersByTimeAsync(300001)
  await expect(service.request({ action: 'finish', id, code: 'example' })).rejects.toThrow('已结束')
  await service.request({ action: 'cancel', id: await start() })
  await expect(service.request({ action: 'finish', id: await start(), code: 'private' })).rejects.toThrow(
    /^授权未完成，请重新登录并使用最新的授权码。$/,
  )
  await start()
  await service.dispose()
  expect(stop).toHaveBeenCalledTimes(3)
})

it('shares quota reads for sixty seconds, refreshes manually and clears the cache on sign-out', async () => {
  vi.useFakeTimers()
  const { service, start, reads } = fixture()
  await service.request({ action: 'finish', id: await start(), code: 'example' })
  const [first, second] = await Promise.all([service.quota(), service.quota()])
  expect(first).toEqual(second)
  expect(first).not.toHaveProperty('account')
  await service.quota()
  expect(reads).toHaveBeenCalledTimes(1)
  await service.request({ action: 'usage', account })
  expect(reads).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(61000)
  reads.mockImplementationOnce(() => {
    throw Error('unavailable')
  })
  expect((await service.quota())?.stale).toBe(true)
  await service.request({ action: 'logout', account })
  expect(await service.quota()).toBeUndefined()
  await service.dispose()
})

it.each([
  [0, 'empty'],
  [0.1, 'low'],
  [0.5, undefined],
] as const)('surfaces shared quota %s without exposing an identity', async (fraction, code) => {
  const { service, start } = fixture(fraction)
  await service.request({ action: 'finish', id: await start(), code: 'example' })
  await service.quota()
  expect(service.alert()?.code).toBe(code)
  expect(service.alert()?.detail ?? '').not.toContain(account)
  await service.request({ action: 'logout', account })
  expect(service.alert()?.code).toBe('login')
  await service.dispose()
})

it('checks an active account at most every five minutes and publishes changes without polling', async () => {
  vi.useFakeTimers()
  const { service, start, reads } = fixture(0.08)
  await service.request({ action: 'finish', id: await start(), code: 'example' })
  const changed = vi.fn()
  const unsubscribe = service.subscribe(changed)
  service.checkAfterTurn()
  service.checkAfterTurn()
  await expect(service.request({ action: 'status' })).resolves.toMatchObject({ state: 'signed-in' })
  await service.quota()
  expect(reads).toHaveBeenCalledTimes(1)
  expect(changed).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(299999)
  service.checkAfterTurn()
  expect(reads).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(600000)
  expect(reads).toHaveBeenCalledTimes(1)
  service.checkAfterTurn()
  expect(await service.request({ action: 'status' })).toMatchObject({ recheck: true })
  await service.request({ action: 'status', refresh: true })
  expect(reads).toHaveBeenCalledTimes(2)
  expect(changed).toHaveBeenCalledTimes(1)
  unsubscribe()
  await service.request({ action: 'logout', account })
  expect(changed).toHaveBeenCalledTimes(1)
  await service.dispose()
})

it('shares sign-in checks and never uses cached identity to authorize a change', async () => {
  vi.useFakeTimers()
  const { service, start, status } = fixture()
  const read = () => service.request({ action: 'status' })
  await Promise.all([read(), read()])
  await read()
  expect(status).toHaveBeenCalledTimes(1)
  await service.request({ action: 'status', refresh: true })
  expect(status).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(300001)
  await read()
  expect(status).toHaveBeenCalledTimes(3)
  await service.request({ action: 'finish', id: await start(), code: 'example' })
  expect(await read()).toEqual({ state: 'signed-in', account })
  expect(status).toHaveBeenCalledTimes(5)
  vi.advanceTimersByTime(300001)
  expect(await read()).toEqual({ state: 'signed-in', account, recheck: true })
  expect(status).toHaveBeenCalledTimes(5)
  expect(await service.request({ action: 'status', refresh: true })).toEqual({ state: 'signed-in', account })
  expect(await read()).toEqual({ state: 'signed-in', account })
  await service.request({ action: 'logout', account })
  expect(await read()).toEqual({ state: 'signed-out' })
  expect(status).toHaveBeenCalledTimes(8)
  await service.dispose()
})

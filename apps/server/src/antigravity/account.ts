import { spawn, execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { HostApiRequest, HostApiResponse } from '@nekro-nxt/contracts'
import { AcpConfigError } from './model.js'
import type { LocalAntigravity } from './local.js'
import { checkProfile, accountDockerArgs, channelSettings } from './transport.js'

type Input = HostApiRequest<'antigravityAccount'>
type View = HostApiResponse<'antigravityAccount'>
const commands = {
  status: ['login', '--status'],
  start: ['login', '--no-browser'],
  usage: ['usage', '--json'],
  logout: ['logout'],
}
const lifetime = 5 * 60_000
const expired = '这次授权已结束，请重新登录。'
const fail = (message: string): never => {
  throw new AcpConfigError(message)
}

export function loginUrl(output: string) {
  // Wait for a complete line even if Docker splits the OAuth URL across chunks.
  return output.match(/(?:^|\s)(https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s\p{Cc}]+)\s/u)?.[1]
}
function failure(output: string, fallback: string) {
  if (/not (?:currently )?available in your (?:location|region|country)\b/i.test(output))
    return 'Google 暂不支持在当前地区使用 Antigravity，请检查账号地区和网络。'
  if (/verify your account/i.test(output)) return '请先前往 Google 验证账号。'
  if (/SUBSCRIPTION_REQUIRED|not have a valid license|not eligible for Antigravity/i.test(output))
    return '当前账号暂时无法使用 Antigravity，请检查账号资格和订阅。'
  if (/No such image|Unable to find image/i.test(output)) return 'Antigravity 尚未安装，请联系管理员完成安装。'
  return fallback
}

const bucket = z.object({
  name: z.string(),
  window: z.string().optional(),
  remaining_fraction: z.number().min(0).max(1),
  reset_time: z.string().optional(),
})
const usage = z.object({
  command: z.object({ data: z.object({ groups: z.array(z.object({ name: z.string(), buckets: z.array(bucket) })) }) }),
})
export function quotas(output: string) {
  try {
    return usage.parse(JSON.parse(output)).command.data.groups.flatMap((group) =>
      group.buckets.map((item) => ({
        group: group.name,
        name: item.window === 'weekly' ? '每周额度' : item.window === 'daily' ? '每日额度' : item.name,
        remaining: item.remaining_fraction,
        reset: item.reset_time ?? '',
      })),
    )
  } catch {
    return fail('无法识别 Antigravity 返回的额度，请稍后重试。')
  }
}

// One fixed CLI subcommand per process. Never expose raw CLI messages or include codes in argv.
async function launch(command: keyof typeof commands, local?: LocalAntigravity) {
  const name = 'nxt-agy-account-' + randomUUID()
  const child = await local?.start(commands[command], channelSettings())
  const proc =
    child?.proc ?? spawn('docker', accountDockerArgs(name, await checkProfile(), commands[command]), { stdio: 'pipe' })
  proc.stdin.on('error', () => {})
  let stdout = '',
    stderr = '',
    stopped = false
  let resolveLink: (value: string | undefined) => void
  const link = new Promise<string | undefined>((resolve) => {
    resolveLink = resolve
  })
  const done = new Promise<{ ok: boolean; stdout: string; stderr: string }>((resolve) => {
    proc.on('error', () => {})
    proc.once('close', (code) => {
      clearTimeout(timer)
      resolveLink(undefined)
      const result = { ok: code === 0 && !stopped, stdout, stderr }
      if (child) void child.closed.then(() => resolve(result))
      else resolve(result)
    })
  })
  const stop = async () => {
    if (!stopped) {
      stopped = true
      proc.stdin.end()
      if (child) child.kill()
      else await promisify(execFile)('docker', ['rm', '-f', name], { timeout: 5000 }).catch(() => proc.kill('SIGKILL'))
    }
    await done
  }
  let timer = setTimeout(() => void stop(), command === 'start' ? 12000 : 25000)
  function receive(chunk: string, err: boolean) {
    if (stopped) return
    if (stdout.length + stderr.length + chunk.length > 256 * 1024) {
      void stop()
      return
    }
    if (err) stderr += chunk
    else stdout += chunk
    if (command === 'start') {
      const url = loginUrl(err ? stderr : stdout)
      if (url) resolveLink(url)
    }
  }
  proc.stdout.setEncoding('utf8').on('data', (s: string) => receive(s, false))
  proc.stderr.setEncoding('utf8').on('data', (s: string) => receive(s, true))
  if (command !== 'start') proc.stdin.end()
  return {
    done,
    stop,
    link,
    wait() {
      clearTimeout(timer)
    },
    submit(code: string) {
      timer = setTimeout(() => void stop(), 30000)
      proc.stdin.end(code + '\n')
      return done
    },
  }
}

type Pending = { id: string; process: Awaited<ReturnType<typeof launch>>; timer: NodeJS.Timeout }
export class AntigravityAccount {
  private pending: Pending | undefined
  private operation: Promise<View> | undefined
  private closed = false
  private checked = 0
  private login: { account: string | undefined; at: number } | undefined
  private checking: Promise<View> | undefined
  private identityVersion = 0
  get version() {
    return this.identityVersion
  }
  private remember(account: string | undefined) {
    if (!account || (this.login && this.login.account !== account)) this.identityVersion++
    if (this.last?.account !== account) this.last = undefined
    this.login = { account, at: Date.now() }
  }
  invalidate() {
    this.login = undefined
    this.last = undefined
    this.identityVersion++
  }
  private warning: { code: string; at: number; detail: string; critical: boolean } | undefined
  private readonly listeners = new Set<() => void>()
  subscribe(listener: () => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  private updateWarning(warning?: typeof this.warning) {
    if (warning?.code === this.warning?.code && warning?.detail === this.warning?.detail) return
    this.warning = warning
    for (const listener of this.listeners) listener()
  }
  alert() {
    return this.warning
  }
  warn(code: string, detail: string, critical = true) {
    if (code === 'login') this.invalidate()
    this.updateWarning({ code, detail, critical, at: this.warning?.code === code ? this.warning.at : Date.now() })
  }
  // Only a recently used engine is checked. No idle polling or model requests.
  checkAfterTurn() {
    if (this.closed || this.operation || this.pending || Date.now() - this.checked < 300000) return
    this.checked = Date.now()
    void this.quota().catch(() => undefined)
  }
  private observe(view: View) {
    if (view.state === 'signed-out')
      this.updateWarning({
        code: 'login',
        detail: '请登录 Antigravity，智能体才能回复消息。',
        critical: true,
        at: this.warning?.code === 'login' ? this.warning.at : Date.now(),
      })
    if (view.state !== 'signed-in') return view
    if (view.stale) this.warn('query', '额度查询失败，请检查网络和账号。', false)
    else if (view.quotas) {
      this.checked = Date.now()
      const min = Math.min(...view.quotas.map((item) => item.remaining))
      if (min <= 0) this.warn('empty', '至少一组额度已用完，请检查受影响的模型和重置时间。')
      else if (min <= 0.1) this.warn('low', '至少一组额度只剩 ' + Math.ceil(min * 100) + '%，请查看重置时间。', false)
      else this.updateWarning()
    } else if (this.warning?.code === 'login' || this.warning?.code === 'status') this.updateWarning()
    return view
  }
  private last: Extract<View, { state: 'signed-in' }> | undefined
  private reading: Promise<View> | undefined
  constructor(private readonly run = launch) {}
  static local(runtime: LocalAntigravity) {
    return new AntigravityAccount((command) => launch(command, runtime))
  }
  private async status() {
    const result = await (await this.run('status')).done
    if (!result.ok && /not signed in/i.test(result.stderr + result.stdout)) {
      this.remember(undefined)
      return undefined
    }
    const account = result.stdout.match(/Signed in as ([^\s]+@[^\s]+) /i)?.[1]
    if (!result.ok || !account) return fail(failure(result.stderr, '无法查询登录状态，请检查网络后重试。'))
    this.remember(account)
    return account
  }
  private async cancel() {
    const current = this.pending
    if (!current) return
    this.pending = undefined
    clearTimeout(current.timer)
    await current.process.stop()
  }
  private async execute(input: Input | { action: 'query' }, beforeChange?: () => Promise<void>): Promise<View> {
    if (input.action === 'install')
      return fail('从源码运行时，请在项目根目录执行 bash scripts/antigravity.sh prepare。')
    if (input.action === 'finish' || input.action === 'cancel') {
      const attempt = this.pending
      if (!attempt || attempt.id !== input.id) return fail(expired)
      if (input.action === 'cancel') {
        await this.cancel()
        return { state: 'signed-out' }
      }
      await beforeChange?.()
      if (this.pending !== attempt) return fail(expired)
      this.pending = undefined
      clearTimeout(attempt.timer)
      const result = await attempt.process.submit(input.code)
      if (!result.ok) return fail(failure(result.stderr + result.stdout, '授权未完成，请重新登录并使用最新的授权码。'))
      const account = await this.status()
      if (!account) return fail('未能确认登录，请点击「刷新状态」。')
      return { state: 'signed-in', account }
    }
    const account = await this.status()
    if (input.action === 'status') return account ? { state: 'signed-in', account } : { state: 'signed-out' }
    if (input.action === 'start') {
      if (account) return fail('已有账号登录，请点击「刷新状态」。')
      await beforeChange?.()
      await this.cancel()
      const process = await this.run('start')
      const url = await process.link
      if (!url) {
        const result = await process.done
        return fail(failure(result.stderr, '无法获取 Google 授权链接，请检查网络后重试。'))
      }
      process.wait()
      const id = randomUUID()
      const timer = setTimeout(() => {
        if (this.pending?.id === id) void this.cancel()
      }, lifetime)
      this.pending = { id, process, timer }
      void process.done.then(() => {
        if (this.pending?.id === id) {
          clearTimeout(timer)
          this.pending = undefined
        }
      })
      return { state: 'pending', id, url, expiresAt: Date.now() + lifetime }
    }
    if (input.action === 'query' || input.action === 'usage') {
      if (!account) return { state: 'signed-out' }
      if (input.action === 'usage' && account !== input.account) return fail('账号已变化，请刷新账号状态。')
      const last = this.last
      if (input.action === 'query' && last?.checkedAt && Date.now() - last.checkedAt < 60000) return last
      try {
        const result = await (await this.run('usage')).done
        if (!result.ok) return fail(failure(result.stderr + result.stdout, '查询额度失败，请检查网络或稍后重试。'))
        this.last = { state: 'signed-in', account, quotas: quotas(result.stdout), checkedAt: Date.now() }
        return this.last
      } catch (error) {
        if (last?.checkedAt && Date.now() - last.checkedAt < 3600000) return { ...last, stale: true }
        throw error
      }
    }
    if (!account || input.account !== account) return fail('账号已变化，请刷新账号状态。')
    await beforeChange?.()
    await this.cancel()
    const result = await (await this.run('logout')).done
    if (!result.ok || (await this.status())) return fail('退出失败，请刷新账号状态后重试。')
    return { state: 'signed-out' }
  }
  async quota() {
    const view = await this.request({ action: 'query' })
    if (view.state !== 'signed-in' || !view.quotas) return undefined
    return { quotas: view.quotas, checkedAt: view.checkedAt, stale: view.stale }
  }
  request(input: Input | { action: 'query' }, beforeChange?: () => Promise<void>): Promise<View> {
    const read = input.action === 'query' || input.action === 'usage'
    if (input.action === 'status' && !this.closed) {
      if (!input.refresh && this.login && (!this.operation || this.reading || this.checking)) {
        const { account, at } = this.login
        const recheck = Date.now() - at >= 300000
        if (account) return Promise.resolve({ state: 'signed-in', account, ...(recheck ? { recheck } : {}) })
        if (!recheck) return Promise.resolve({ state: 'signed-out' })
      }
      if (this.checking) return this.checking
    }
    if (input.action === 'status' && this.reading) return this.reading.catch(() => this.request(input))
    if (read && this.reading)
      return this.reading.then((view) => {
        if (input.action === 'usage' && view.state === 'signed-in' && view.account !== input.account)
          return fail('账号已变化，请刷新账号状态。')
        return view
      })
    if (this.closed || this.operation) return Promise.reject(new AcpConfigError('账号操作尚未结束，请稍后重试。'))
    if (input.action === 'finish' || input.action === 'start' || input.action === 'logout') this.invalidate()
    this.operation = this.execute(input, beforeChange)
      .then((view) => this.observe(view))
      .catch((error: unknown) => {
        if (input.action === 'status' || input.action === 'logout') this.invalidate()
        if (read || input.action === 'status')
          this.warn(
            read ? 'query' : 'status',
            read ? '暂时无法查询额度，请检查账号或网络。' : '无法查询登录状态，请刷新状态或联系管理员。',
            !read,
          )
        throw error
      })
      .finally(() => {
        this.checking = undefined
        this.reading = undefined
        this.operation = undefined
      })
    if (input.action === 'status') this.checking = this.operation
    if (read) this.reading = this.operation
    return this.operation
  }
  async dispose() {
    this.closed = true
    this.listeners.clear()
    await this.operation?.catch(() => undefined)
    await this.cancel()
  }
}

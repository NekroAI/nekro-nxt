import { spawn, execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, existsSync } from 'node:fs'
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { grantArgs, launcherPath, probe } from '@deepseek-ai/node-addon-system/landlock-run'
import { extract } from 'tar'
import type { HostApiResponse } from '@nekro-nxt/contracts'
import { acpHandshake, cliRelease, manifestUrl } from './release.js'
import { AcpConfigError } from './model.js'

const unavailable = '当前环境无法隔离 Antigravity 的文件访问，请检查宿主机的 Landlock 支持。'
const run = promisify(execFile)
const system = [
  '/usr/lib',
  '/usr/lib64',
  '/usr/share/zoneinfo',
  '/etc/ssl/certs',
  '/etc/resolv.conf',
  '/etc/hosts',
  '/etc/nsswitch.conf',
  '/etc/localtime',
  '/etc/ld.so.cache',
  '/etc/passwd',
  '/dev/urandom',
  '/dev/random',
  '/bin/sh',
  '/bin/bash',
  '/usr/bin/timeout',
  '/usr/bin/env',
  '/bin/cat',
].filter((p) => existsSync(p))

// Keep the Google profile out of the workspace, and the server environment out of all CLI processes.
export function cliEnvironment(home: string, work: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: home, TMPDIR: work, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }
  if (process.platform === 'win32') {
    const system = source['SystemRoot'] ?? 'C:\\Windows'
    Object.assign(env, {
      USERPROFILE: home,
      APPDATA: join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(home, 'AppData', 'Local'),
      TEMP: work,
      TMP: work,
      SystemRoot: system,
      WINDIR: system,
      ComSpec: join(system, 'System32', 'cmd.exe'),
      PATH: [join(system, 'System32'), join(system, 'System32', 'WindowsPowerShell', 'v1.0')].join(';'),
    })
  }
  for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'TZ'])
    if (source[key]) env[key] = source[key]
  return env
}

export function cliGrants(binary: string, config: string, profile: string, work: string) {
  return grantArgs({ readOnly: [...system, binary, config], readWrite: [profile, work, '/dev/null'] })
}

async function requireIsolation() {
  if (process.platform !== 'linux') return
  const verdict = probe()
  if (verdict === 'full') return
  if (verdict === 'partial') {
    // Old ABIs can deny writes yet still allow truncate(2). Test the exact operation before admitting a process.
    const dir = await mkdtemp(join(tmpdir(), 'nxt-verify-'))
    try {
      const file = join(dir, 'probe')
      await writeFile(file, 'x')
      const args = [
        '-I',
        '-S',
        '-c',
        'import os, sys\ntry: os.truncate(sys.argv[1], 0)\nexcept PermissionError: sys.exit(42)',
        file,
      ]
      const options = { env: { LC_ALL: 'C' }, timeout: 3000 }
      await run('/usr/bin/python3', args, options)
      await writeFile(file, 'x')
      const result = await run(
        launcherPath(),
        [...grantArgs({ readOnly: ['/usr', file] }), '--', '/usr/bin/python3', ...args],
        options,
      ).then(
        () => false,
        (e: unknown) => e instanceof Error && 'code' in e && e.code === 42,
      )
      if (result && (await lstat(file)).size === 1) return
    } catch {
      // Treat an inconclusive probe as unavailable.
    } finally {
      await rm(dir, { force: true, recursive: true })
    }
  }
  throw new AcpConfigError(unavailable)
}

async function digest(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) {
    if (!Buffer.isBuffer(chunk)) throw new Error('数据格式有误。')
    hash.update(chunk)
  }
  return hash.digest('hex')
}
async function privateDirectory(root: string, parts: string[]) {
  let path = root
  for (const part of parts) {
    path = join(path, part)
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    if (!(await lstat(path)).isDirectory()) throw new AcpConfigError('Antigravity 的数据目录不能使用符号链接。')
  }
  return path
}
type Status = HostApiResponse<'antigravityAccount'>

// The CLI can access its own profile, the current process configuration and scratch space.
export function cliCommand(binary: string, args: readonly string[], config: string, profile: string, work: string) {
  if (process.platform === 'linux')
    return [launcherPath(), [...cliGrants(binary, config, profile, work), '--', binary, ...args]] as const
  if (process.platform === 'darwin') {
    const reads = [
      '/System/Library',
      '/System/Cryptexes',
      '/usr',
      '/bin',
      '/dev',
      '/private/etc',
      '/private/var/db/timezone',
      '/Library/Preferences',
      config,
      profile,
      work,
    ]
    const within = (path: string) => '(subpath ' + JSON.stringify(path) + ')'
    const policy = [
      '(version 1) (allow default) (deny file-read-data file-write*)',
      // dyld reads the root directory itself on startup.
      '(allow file-read-data (literal "/") (literal ' +
        JSON.stringify(binary) +
        ') ' +
        reads.map(within).join(' ') +
        ')',
      '(allow file-write* (literal "/dev/null") ' + within(profile) + ' ' + within(work) + ')',
    ].join(' ')
    return ['/usr/bin/sandbox-exec', ['-p', policy, binary, ...args]] as const
  }
  return [binary, [...args]] as const
}

export const acpArgs = ['acp', '--disable-telemetry', '--include-default-customizations=false', '--process-per-session']

/** Desktop and official images share the installer. Only an explicit installation contacts the release service. */
export class LocalAntigravity {
  private readonly folder: string
  private readonly binary: string
  private readonly profileParts = ['antigravity', 'profile', '.gemini', 'antigravity-cli']
  private verified: string | undefined
  private checking: Promise<boolean> | undefined
  private isolation: Promise<void> | undefined
  private installing: Promise<void> | undefined
  private readonly controller = new AbortController()
  private version: string | undefined
  private bytes: number | undefined
  private received = 0
  private failure: string | undefined
  constructor(
    private readonly root: string,
    private readonly download: typeof fetch = fetch,
  ) {
    this.folder = resolve(root, 'runtimes', 'antigravity')
    this.binary = join(
      this.folder,
      'agy-' + process.platform + '-' + process.arch + (process.platform === 'win32' ? '.exe' : ''),
    )
  }
  private async ready() {
    manifestUrl(process.platform, process.arch)
    await (this.isolation ??= requireIsolation())
    this.checking ??= (async () => {
      const stat = await lstat(this.binary).catch(() => undefined)
      if (!stat?.isFile() || (process.platform !== 'win32' && !(stat.mode & 0o100))) return false
      if ((await realpath(this.folder)) !== join(await realpath(this.root), 'runtimes', 'antigravity'))
        throw new AcpConfigError('Antigravity 的数据目录不能使用符号链接。')
      const key = [stat.ino, stat.size, stat.ctimeMs].join('/')
      if (this.verified === key) return true
      const expected = await readFile(this.binary + '.sha256', 'utf8').catch(() => '')
      if (!expected || (await digest(this.binary)) !== expected) return false
      await access(this.binary, constants.X_OK).catch(() => {
        throw new AcpConfigError('无法运行 Antigravity，请允许在数据目录中执行程序。')
      })
      this.verified = key
      return true
    })().finally(() => {
      this.checking = undefined
    })
    return this.checking
  }
  async installation(install: boolean): Promise<Status | undefined> {
    if (await this.ready()) return
    if (install && !this.installing) {
      this.bytes = undefined
      this.version = undefined
      this.received = 0
      this.failure = undefined
      this.installing = this.install()
        .catch((error: unknown) => {
          this.failure = error instanceof AcpConfigError ? error.message : '安装失败，请检查网络和可用空间后重试。'
        })
        .finally(() => {
          this.installing = undefined
        })
    }
    return {
      state: 'not-installed',
      ...(this.version ? { version: this.version } : {}),
      ...(this.bytes ? { bytes: this.bytes } : {}),
      received: this.received,
      installing: !!this.installing,
      failed: !!this.failure,
      ...(this.failure ? { detail: this.failure } : {}),
    }
  }
  private async install() {
    await privateDirectory(this.root, ['runtimes', 'antigravity'])
    // One server owns this data root. Discard an interrupted download before retrying.
    const temp = join(this.folder, '.install')
    await rm(temp, { recursive: true, force: true })
    await mkdir(temp, { mode: 0o700 })
    try {
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(10 * 60_000)])
      const manifest = await this.download(manifestUrl(process.platform, process.arch), {
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      })
      if (!manifest.ok) throw new Error('无法获取 Antigravity 版本。')
      const release = cliRelease.parse(await manifest.json())
      this.version = release.version
      const response = await this.download(release.url, { redirect: 'error', signal })
      if (!response.ok || !response.body) throw new Error('下载失败。')
      const limit = 512 * 1024 * 1024
      const bytes = Number(response.headers.get('content-length'))
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > limit) throw new Error('安装包大小异常。')
      this.bytes = bytes || undefined
      const windows = process.platform === 'win32'
      const binary = join(temp, windows ? 'antigravity.exe' : 'antigravity')
      const target = windows ? binary : join(temp, 'agy.tar.gz')
      const hash = createHash('sha512')
      const file = await open(target, 'wx', 0o600)
      try {
        const reader = response.body.getReader()
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          this.received += value.byteLength
          if (this.received > (this.bytes ?? limit)) {
            await reader.cancel()
            throw new Error('安装包过大。')
          }
          hash.update(value)
          await file.writeFile(value)
        }
      } finally {
        await file.close()
      }
      if ((this.bytes && this.received !== this.bytes) || hash.digest('hex') !== release.sha512)
        throw new AcpConfigError('安装包校验失败，请重新安装。')
      if (!windows)
        await extract({
          file: target,
          cwd: temp,
          strict: true,
          filter: (path, entry) => path === 'antigravity' && 'type' in entry && entry.type === 'File',
        })
      await chmod(binary, 0o500)
      await this.checkProtocol(binary, temp)
      await writeFile(binary + '.sha256', await digest(binary), { mode: 0o600, flag: 'wx' })
      signal.throwIfAborted()
      await rename(binary + '.sha256', this.binary + '.sha256')
      await rename(binary, this.binary)
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
  private async checkProtocol(binary: string, temp: string) {
    const work = await mkdtemp(join(temp, 'probe-'))
    const [command, args] = cliCommand(binary, acpArgs, work, work, work)
    const result = run(command, args, {
      cwd: work,
      env: cliEnvironment(work, work),
      windowsHide: true,
      timeout: 20_000,
      signal: this.controller.signal,
    })
    result.child.stdin
      ?.on('error', () => {})
      .end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: 1, clientCapabilities: {} },
        }) + '\n',
      )
    const { stdout } = await result.catch(() => {
      throw new AcpConfigError('无法启动 Antigravity，请检查数据目录是否允许执行程序。')
    })
    const message: unknown = JSON.parse(stdout)
    if (
      !message ||
      typeof message !== 'object' ||
      !('result' in message) ||
      !acpHandshake.safeParse(message.result).success
    )
      throw new AcpConfigError('当前 Antigravity 不支持所需的会话功能。')
  }
  async start(args: readonly string[], settings: unknown, hooks?: unknown) {
    if (!(await this.ready())) throw new AcpConfigError('请在「设置 → 运行引擎 → Antigravity」安装后再登录。')
    const profile = await privateDirectory(await realpath(this.root), this.profileParts)
    const home = await realpath(await mkdtemp(join(tmpdir(), 'nxt-agy-')))
    const work = join(home, 'work')
    const clean = () => rm(home, { recursive: true, force: true })
    try {
      const config = join(home, '.gemini', 'config')
      await mkdir(config, { recursive: true, mode: 0o700 })
      await mkdir(work, { mode: 0o700 })
      await symlink(
        profile,
        join(home, '.gemini', 'antigravity-cli'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )
      // Shared settings are identical for every process. Publish atomically, never mix in per-channel tokens.
      const staging = join(profile, '.settings-' + randomUUID())
      await writeFile(staging, JSON.stringify(settings), { mode: 0o600, flag: 'wx' })
      await rename(staging, join(profile, 'settings.json'))
      await writeFile(join(config, 'hooks.json'), JSON.stringify(hooks ?? {}), { mode: 0o400 })
      const [command, argv] = cliCommand(await realpath(this.binary), args, config, profile, work)
      const proc = spawn(command, argv, {
        cwd: work,
        env: cliEnvironment(home, work),
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: 'pipe',
      })
      let ended = false
      const kill = () => {
        if (!ended && proc.pid)
          try {
            if (process.platform === 'win32') {
              if (proc.exitCode === null && proc.signalCode === null)
                execFile('taskkill.exe', ['/pid', String(proc.pid), '/t', '/f'], { windowsHide: true }, (error) => {
                  if (error) proc.kill()
                })
            } else process.kill(-proc.pid, 'SIGKILL')
          } catch {
            /* Already exited. */
          }
      }
      const closed = new Promise<void>((resolve) =>
        proc.once('close', () => {
          kill()
          ended = true
          void clean().then(resolve, resolve)
        }),
      )
      return { proc, work, kill, closed }
    } catch (error) {
      await clean()
      throw error
    }
  }
  async dispose() {
    this.controller.abort()
    await this.installing
  }
}

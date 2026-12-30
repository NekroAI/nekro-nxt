import { spawn, execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, createReadStream, existsSync } from 'node:fs'
import { access, chmod, lstat, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { grantArgs, launcherPath, probe } from '@deepseek-ai/node-addon-system/landlock-run'
import { extract } from 'tar'
import type { HostApiResponse } from '@nekro-nxt/contracts'
import { downloadPinnedFile } from '../runtime-download.js'
import { AcpConfigError } from './model.js'

export const cliVersion = '1.6.5'
// Pinned Linux archives verified against Google's SHA-512 manifests. Never execute a floating release.
const base = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.5-6320729260687360/'
const builds = {
  arm64: {
    url: base + 'linux-arm/cli_linux_arm64.tar.gz',
    bytes: 122522488,
    sha256: 'd6e8f61839a3a4a6fa9e81c2c2621dca02949173f1fa6bc5676f89b8b65abd77',
    executable: '1358e4e48e59cb27444b34ae3e3dd8748486100ec76d643b187adccd0d0147ab',
  },
  x64: {
    url: base + 'linux-x64/cli_linux_x64.tar.gz',
    bytes: 133610803,
    sha256: '308f1921e3148e6bd0a3414c033b2e131eca530016c633bb3a0283c7c2d5130b',
    executable: 'effda63696d55f797d5035dcbb36337b02d74ac627c1d01ea2919feef2007056',
  },
}
const cliBuild = () => {
  if (process.platform !== 'linux' || (process.arch !== 'arm64' && process.arch !== 'x64'))
    throw new AcpConfigError('Antigravity 需要 Linux x86_64 或 ARM64。')
  return builds[process.arch]
}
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
  for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'TZ'])
    if (source[key]) env[key] = source[key]
  return env
}

export function cliGrants(binary: string, config: string, profile: string, work: string) {
  return grantArgs({ readOnly: [...system, binary, config], readWrite: [profile, work, '/dev/null'] })
}

async function requireIsolation() {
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

/** Official Linux image only. One pinned binary and login per data root, one private hook configuration per process. */
export class LocalAntigravity {
  private readonly folder: string
  private readonly binary: string
  private readonly profileParts = ['antigravity', 'profile', '.gemini', 'antigravity-cli']
  private verified: string | undefined
  private checking: Promise<boolean> | undefined
  private isolation: Promise<void> | undefined
  private installing: Promise<void> | undefined
  private readonly controller = new AbortController()
  private received = 0
  private failed = false
  constructor(
    private readonly root: string,
    private readonly download: typeof fetch = fetch,
  ) {
    this.folder = resolve(root, 'runtimes', 'antigravity')
    this.binary = join(this.folder, 'agy-' + cliVersion + '-' + process.arch)
  }
  private async ready() {
    const build = cliBuild()
    await (this.isolation ??= requireIsolation())
    this.checking ??= (async () => {
      const stat = await lstat(this.binary).catch(() => undefined)
      if (!stat?.isFile() || !(stat.mode & 0o100)) return false
      if ((await realpath(this.folder)) !== this.folder)
        throw new AcpConfigError('Antigravity 的数据目录不能使用符号链接。')
      const key = [stat.ino, stat.size, stat.ctimeMs].join('/')
      if (this.verified === key) return true
      if ((await digest(this.binary)) !== build.executable) return false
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
    const build = cliBuild()
    if (await this.ready()) return
    if (install && !this.installing) {
      this.received = 0
      this.failed = false
      this.installing = this.install()
        .catch(() => {
          this.failed = true
        })
        .finally(() => {
          this.installing = undefined
        })
    }
    return {
      state: 'not-installed',
      version: cliVersion,
      bytes: build.bytes,
      received: this.received,
      installing: !!this.installing,
      failed: this.failed,
    }
  }
  private async install() {
    const build = cliBuild()
    await privateDirectory(this.root, ['runtimes', 'antigravity'])
    // One server owns this data root. Discard an interrupted download before retrying.
    const temp = join(this.folder, '.install')
    await rm(temp, { recursive: true, force: true })
    await mkdir(temp, { mode: 0o700 })
    try {
      const target = join(temp, 'agy.tar.gz')
      const signal = this.controller.signal
      await downloadPinnedFile(
        { target, urls: [build.url], sha256: build.sha256, bytes: build.bytes },
        {
          fetch: (url, options) =>
            this.download(url, {
              ...options,
              redirect: 'error',
              signal: AbortSignal.any([signal, ...(options?.signal ? [options.signal] : [])]),
            }),
          onProgress: (received) => {
            this.received = received
          },
        },
      )
      await extract({
        file: target,
        cwd: temp,
        strict: true,
        filter: (path, entry) => path === 'antigravity' && 'type' in entry && entry.type === 'File',
      })
      const binary = join(temp, 'antigravity')
      if ((await digest(binary)) !== build.executable) throw new Error('程序校验失败。')
      await chmod(binary, 0o500)
      signal.throwIfAborted()
      await rename(binary, this.binary)
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
  async start(args: readonly string[], settings: unknown, hooks?: unknown) {
    if (!(await this.ready())) throw new AcpConfigError('请在「设置 → 运行引擎 → Antigravity」安装后再登录。')
    const profile = await privateDirectory(this.root, this.profileParts)
    const home = await mkdtemp(join(tmpdir(), 'nxt-agy-'))
    const work = join(home, 'work')
    const clean = () => rm(home, { recursive: true, force: true })
    try {
      const config = join(home, '.gemini', 'config')
      await mkdir(config, { recursive: true, mode: 0o700 })
      await mkdir(work, { mode: 0o700 })
      await symlink(profile, join(home, '.gemini', 'antigravity-cli'), 'dir')
      // Shared settings are identical for every process. Publish atomically, never mix in per-channel tokens.
      const staging = join(profile, '.settings-' + randomUUID())
      await writeFile(staging, JSON.stringify(settings), { mode: 0o600, flag: 'wx' })
      await rename(staging, join(profile, 'settings.json'))
      await writeFile(join(config, 'hooks.json'), JSON.stringify(hooks ?? {}), { mode: 0o400 })
      const grants = cliGrants(this.binary, config, profile, work)
      const proc = spawn(launcherPath(), [...grants, '--', this.binary, ...args], {
        cwd: work,
        env: cliEnvironment(home, work),
        detached: true,
        stdio: 'pipe',
      })
      let ended = false
      const kill = () => {
        if (!ended && proc.pid)
          try {
            process.kill(-proc.pid, 'SIGKILL')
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

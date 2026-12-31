import { createHash } from 'node:crypto'
import { create } from 'tar'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import * as sandbox from '@deepseek-ai/node-addon-system/landlock-run'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { acpHandshake, cliRelease, manifestUrl } from '../../src/antigravity/release.js'
import { openChildHooks } from '../../src/antigravity/child-hooks.js'
import { cliCommand, cliEnvironment, LocalAntigravity } from '../../src/antigravity/local.js'

vi.mock('@deepseek-ai/node-addon-system/landlock-run', { spy: true })

it('keeps proxy settings but never inherits the server home, credentials or executable paths', () => {
  const env = cliEnvironment('/home', '/work', {
    HOME: '/data',
    USERPROFILE: '/data',
    APPDATA: '/data',
    PATH: '/data/tools',
    NEKRO_MANAGEMENT_KEY: 'example',
    HTTPS_PROXY: 'http://proxy.invalid',
    NODE_OPTIONS: '--inspect',
  })
  expect(env).toMatchObject({ HOME: '/home', TMPDIR: '/work', HTTPS_PROXY: 'http://proxy.invalid' })
  expect(env).not.toHaveProperty('NEKRO_MANAGEMENT_KEY')
  expect(env).not.toHaveProperty('NODE_OPTIONS')
  expect(JSON.stringify(env)).not.toContain('/data')
  if (process.platform === 'win32') expect(env['USERPROFILE']).toBe('/home')
})

const manifest = {
  version: '25.7.3',
  url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/example/cli.tar.gz',
  sha512: 'f'.repeat(128),
}
it('resolves supported release feeds without comparing CLI versions', () => {
  for (const [platform, arch, feed] of [
    ['linux', 'arm64', 'linux_arm64'],
    ['linux', 'x64', 'linux_amd64'],
    ['darwin', 'arm64', 'darwin_arm64'],
    ['darwin', 'x64', 'darwin_amd64'],
    ['win32', 'x64', 'windows_amd64'],
  ] as const)
    expect(manifestUrl(platform, arch)).toMatch('/' + feed + '.json')
  expect(() => manifestUrl('linux', 'ia32')).toThrow()
  expect(cliRelease.parse(manifest)).toEqual(manifest)
  for (const url of ['https://example.invalid/cli', manifest.url + '/../../../../other'])
    expect(cliRelease.safeParse({ ...manifest, url }).success).toBe(false)
  expect(cliRelease.safeParse({ ...manifest, sha512: 'broken' }).success).toBe(false)
})

it('rejects actual protocol regressions independently of release numbers', () => {
  const init = {
    protocolVersion: 1,
    agentCapabilities: {
      mcpCapabilities: { http: true },
      sessionCapabilities: { close: {}, resume: {} },
      _meta: { antigravity: { systemPrompt: { append: true } } },
    },
  }
  expect(acpHandshake.safeParse(init).success).toBe(true)
  expect(acpHandshake.safeParse({ ...init, protocolVersion: 2 }).success).toBe(false)
  init.agentCapabilities.mcpCapabilities.http = false
  expect(acpHandshake.safeParse(init).success).toBe(false)
})

describe('managed Antigravity', () => {
  let root: string
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'nxt-agy-test-')))
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it.runIf(process.platform === 'linux')('refuses installation without kernel enforcement', async () => {
    vi.mocked(sandbox.probe).mockReturnValueOnce('unusable')
    const download = vi.fn<typeof fetch>()
    await expect(new LocalAntigravity(root, download).installation(true)).rejects.toThrow('Landlock')
    expect(download).not.toHaveBeenCalled()
  })

  it('deduplicates installs, rejects damaged binaries and downloads, and cancels retries on shutdown', async () => {
    vi.mocked(sandbox.probe).mockReturnValueOnce('full')
    const folder = join(root, 'runtimes', 'antigravity')
    const file = 'agy-' + process.platform + '-' + process.arch + (process.platform === 'win32' ? '.exe' : '')
    await mkdir(join(folder, '.install'), { recursive: true })
    await writeFile(join(folder, file), 'damaged', { mode: 0o500 })
    let cancelled = false
    const download = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(manifest))
      .mockResolvedValueOnce(new Response('invalid archive'))
      .mockImplementation(
        (_url, options) =>
          new Promise<Response>((_, reject) => {
            const signal = options!.signal!
            signal.throwIfAborted()
            signal.addEventListener('abort', () => {
              cancelled = true
              reject(new Error('aborted'))
            })
          }),
      )
    const runtime = new LocalAntigravity(root, download)
    try {
      expect(await runtime.installation(false)).toMatchObject({ state: 'not-installed', installing: false })
      await expect(runtime.start(['acp'], {})).rejects.toThrow('安装')
      expect(download).not.toHaveBeenCalled()
      await Promise.all([runtime.installation(true), runtime.installation(true)])
      await vi.waitFor(async () =>
        expect(await runtime.installation(false)).toMatchObject({
          failed: true,
          installing: false,
          detail: '安装包校验失败，请重新安装。',
        }),
      )
      expect(download).toHaveBeenCalledTimes(2)
      expect(download.mock.calls[1]?.[0]).toBe(manifest.url)
      expect(await readdir(folder)).toEqual([file])
      expect(await runtime.installation(true)).toMatchObject({ failed: false, installing: true })
      await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(3))
    } finally {
      await runtime.dispose()
    }
    expect(cancelled).toBe(true)
    expect(await readdir(folder)).toEqual([file])
  })

  it.runIf(process.platform === 'darwin' || (process.platform === 'linux' && sandbox.probe() === 'full'))(
    'publishes only a working CLI and reuses it offline after restart',
    async () => {
      const download = vi.fn<typeof fetch>()
      const runtime = new LocalAntigravity(root, download)
      async function candidate(http: boolean) {
        const output = JSON.stringify({
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              mcpCapabilities: { http },
              sessionCapabilities: { close: {}, resume: {} },
              _meta: { antigravity: { systemPrompt: { append: true } } },
            },
          },
        })
        await writeFile(join(root, 'antigravity'), "#!/bin/bash\nread -r request\necho '" + output + "'\n")
        const file = join(root, 'release.tar.gz')
        await create({ cwd: root, gzip: true, file }, ['antigravity'])
        const data = await readFile(file)
        download
          .mockResolvedValueOnce(
            Response.json({ ...manifest, sha512: createHash('sha512').update(data).digest('hex') }),
          )
          .mockResolvedValueOnce(new Response(new Uint8Array(data)))
        await runtime.installation(true)
      }
      try {
        await candidate(false)
        await vi.waitFor(async () =>
          expect(await runtime.installation(false)).toMatchObject({
            failed: true,
            detail: '当前 Antigravity 不支持所需的会话功能。',
          }),
        )
        await candidate(true)
        await vi.waitFor(async () => expect(await runtime.installation(false)).toBeUndefined())
      } finally {
        await runtime.dispose()
      }
      const restored = new LocalAntigravity(root, download)
      try {
        expect(await restored.installation(false)).toBeUndefined()
        expect(download).toHaveBeenCalledTimes(4)
      } finally {
        await restored.dispose()
      }
    },
  )

  it('rejects redirected runtime directories before writing or downloading', async () => {
    vi.mocked(sandbox.probe).mockReturnValueOnce('full')
    const download = vi.fn<typeof fetch>()
    await symlink(root, join(root, 'runtimes'), process.platform === 'win32' ? 'junction' : 'dir')
    const runtime = new LocalAntigravity(root, download)
    await runtime.installation(true)
    await vi.waitFor(async () => expect(await runtime.installation(false)).toMatchObject({ failed: true }))
    expect(download).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual(['runtimes'])
    await runtime.dispose()
  })

  it.runIf(process.platform === 'darwin' || (process.platform === 'linux' && sandbox.probe() !== 'unusable'))(
    'runs loopback hooks with read-only config and denies access to other data',
    async () => {
      const config = join(root, 'config'),
        work = join(root, 'work'),
        profile = join(root, 'profile')
      await Promise.all([config, work, profile].map((dir) => mkdir(dir)))
      await writeFile(join(config, 'hooks.json'), '{}')
      await writeFile(join(root, 'private'), 'example')
      const gate = await openChildHooks(() => false, '127.0.0.1')
      try {
        const command = gate.config['nekro-nxt'].SessionStart[0]!.command
        const run = (script: string) => {
          const [command, args] = cliCommand('/bin/bash', ['-c', script], config, profile, work)
          return promisify(execFile)(command, args, { cwd: work, env: cliEnvironment(root, work, {}) })
        }
        expect((await run('echo ok > result && cat ../config/hooks.json')).stdout).toBe('{}')
        await expect(run('cat ../private')).rejects.toThrow()
        await expect(run('echo bad > ../config/hooks.json')).rejects.toThrow()
        const event = JSON.stringify({ hookEventName: 'Stop', conversationId: 'one', rootConversationId: 'one' })
        expect((await run("echo '" + event + "' | " + command)).stdout).toContain('未授权')
      } finally {
        await gate.close()
      }
    },
  )
})

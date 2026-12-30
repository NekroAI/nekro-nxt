import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import * as sandbox from '@deepseek-ai/node-addon-system/landlock-run'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openChildHooks } from '../../src/antigravity/child-hooks.js'
import { cliEnvironment, cliGrants, cliVersion, LocalAntigravity } from '../../src/antigravity/local.js'

vi.mock('@deepseek-ai/node-addon-system/landlock-run', { spy: true })

it('keeps proxy settings but never inherits the server home, credentials or executable paths', () => {
  expect(
    cliEnvironment('/home', '/work', {
      HOME: '/data',
      PATH: '/data/tools',
      NEKRO_MANAGEMENT_KEY: 'example',
      HTTPS_PROXY: 'http://proxy.invalid',
      NODE_OPTIONS: '--inspect',
    }),
  ).toEqual({
    HOME: '/home',
    TMPDIR: '/work',
    PATH: '/usr/bin:/bin',
    LANG: 'C.UTF-8',
    HTTPS_PROXY: 'http://proxy.invalid',
  })
})

describe.runIf(process.platform === 'linux')('single-container Antigravity', () => {
  let root: string
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'nxt-agy-test-')))
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it('refuses installation without kernel enforcement', async () => {
    vi.mocked(sandbox.probe).mockReturnValueOnce('unusable')
    const download = vi.fn<typeof fetch>()
    await expect(new LocalAntigravity(root, download).installation(true)).rejects.toThrow('Landlock')
    expect(download).not.toHaveBeenCalled()
  })

  it('deduplicates installs, rejects damaged binaries and downloads, and cancels retries on shutdown', async () => {
    vi.mocked(sandbox.probe).mockReturnValueOnce('full')
    const folder = join(root, 'runtimes', 'antigravity')
    const file = 'agy-' + cliVersion + '-' + process.arch
    await mkdir(join(folder, '.install'), { recursive: true })
    await writeFile(join(folder, file), 'damaged', { mode: 0o500 })
    let cancelled = false
    const download = vi
      .fn<typeof fetch>()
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
        expect(await runtime.installation(false)).toMatchObject({ failed: true, installing: false }),
      )
      expect(download).toHaveBeenCalledTimes(1)
      expect(await readdir(folder)).toEqual([file])
      expect(await runtime.installation(true)).toMatchObject({ failed: false, installing: true })
      await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(2))
    } finally {
      await runtime.dispose()
    }
    expect(cancelled).toBe(true)
    expect(await readdir(folder)).toEqual([file])
  })

  it('rejects redirected runtime directories before writing or downloading', async () => {
    vi.mocked(sandbox.probe).mockReturnValueOnce('full')
    const download = vi.fn<typeof fetch>()
    await symlink(root, join(root, 'runtimes'))
    const runtime = new LocalAntigravity(root, download)
    await runtime.installation(true)
    await vi.waitFor(async () => expect(await runtime.installation(false)).toMatchObject({ failed: true }))
    expect(download).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual(['runtimes'])
    await runtime.dispose()
  })

  it.runIf(sandbox.probe() !== 'unusable')(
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
        const run = (script: string) =>
          promisify(execFile)(
            sandbox.launcherPath(),
            [...cliGrants('/bin/bash', config, profile, work), '--', '/bin/bash', '-c', script],
            { cwd: work, env: cliEnvironment(root, work, {}) },
          )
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

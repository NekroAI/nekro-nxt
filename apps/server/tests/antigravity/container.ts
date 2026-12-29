import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { ndJsonStream, type Stream } from '@agentclientprotocol/sdk'

const image = 'nxt-agy-lab:1.6.5'
const profile = 'nxt-agy-lab-profile'
const label = 'ai.nekro.nxt=acp-lab'

export const trialSettings = {
  agentMode: '',
  toolPermission: 'request-review',
  permissions: {
    allow: [
      'send_channel_message',
      'finish_channel_turn',
      'conversation_history_read',
      'conversation_history_search',
      'asset_read_text',
      'retract_channel_message',
      'nudge_channel_member',
      'notes_update',
    ].map((name) => 'mcp(nekro_nxt/' + name + ')'),
    deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)'],
  },
}

// Never pass host directories, CLI environment variables or a Docker socket into the experiment.
export function dockerArgs(mode: 'login' | 'probe' | 'live' | 'check') {
  return [
    'run',
    '--rm',
    mode === 'login' ? '-it' : '-i',
    '--read-only',
    '--env=HOME=/profile',
    '--tmpfs',
    '/tmp:rw,size=256m',
    '--cap-drop',
    'ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit',
    '128',
    ...(mode === 'probe'
      ? ['--network', 'none', '--tmpfs', '/profile:uid=1000,gid=1000']
      : ['--mount', `type=volume,src=${profile},dst=/profile`]),
    ...(mode === 'check'
      ? ['--entrypoint', '/usr/local/bin/agy', image, 'usage', '--json']
      : [image, mode === 'login' ? '--login' : '--process-per-session']),
  ]
}

export function requireLabProfile() {
  const out = execFileSync('docker', ['volume', 'ls', '--filter', `label=${label}`, '--format', '{{.Name}}'], {
    encoding: 'utf8',
  })
  if (!out.split('\n').includes(profile)) throw new Error('请先创建独立的试验登录卷。')
}

// A valid CLI login and a successful session/new do not establish entitlement to inference.
export function usageStatus(status: number | null, output: string, errorCode?: string) {
  if (errorCode === 'ETIMEDOUT') return 'timeout'
  if (/not (?:currently )?available in your (?:location|region|country)\b/i.test(output)) return 'region-unavailable'
  if (/verify your account/i.test(output)) return 'verification-required'
  if (/not signed in|authentication required/i.test(output)) return 'login-required'
  if (/SUBSCRIPTION_REQUIRED|not have a valid license/i.test(output)) return 'license-required'
  if (/not eligible for Antigravity/i.test(output)) return 'ineligible'
  return status === 0 ? 'available' : 'unconfirmed'
}

export function checkLabAccount(interactive: boolean) {
  requireLabProfile()
  const result = spawnSync('docker', dockerArgs('check'), { encoding: 'utf8', timeout: 20_000 })
  const output = [result.stdout, result.stderr].join('\n')
  const errorCode = result.error && 'code' in result.error ? result.error.code : undefined
  const status = usageStatus(result.status, output, typeof errorCode === 'string' ? errorCode : undefined)
  if (status === 'verification-required' && interactive && process.stdout.isTTY) {
    const link = output.match(/https:\/\/accounts\.google\.com\/[^\s\p{Cc}]+/u)?.[0]
    if (link) console.log('请在浏览器中验证试验账号。\n' + link)
  }
  return status
}

export async function withContainer(mode: 'probe' | 'live' | 'scenario', run: (stream: Stream) => Promise<void>) {
  if (mode === 'probe') return execute(dockerArgs(mode), 20_000, run)
  requireLabProfile()
  const tmp = await mkdtemp(join(tmpdir(), 'nxt-agy-config-'))
  try {
    const settings = join(tmp, 'settings.json')
    const policy = structuredClone(trialSettings)
    if (mode === 'scenario') policy.permissions.allow.push('mcp(nekro_nxt/read_observation)')
    await writeFile(settings, JSON.stringify(policy), { mode: 0o644 })
    const args = dockerArgs('live')
    args.splice(
      1,
      0,
      '--mount',
      `type=bind,src=${settings},dst=/profile/.gemini/antigravity-cli/settings.json,readonly`,
    )
    await execute(args, 150_000, run)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

async function execute(args: string[], timeoutMs: number, run: (stream: Stream) => Promise<void>) {
  const name = 'nxt-agy-' + randomUUID()
  args.splice(1, 0, '--name', name)
  const proc = spawn('docker', args, { stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = once(proc, 'close')
  proc.stdin.on('error', () => {
    /* child exit closes both ends */
  })
  // The SDK may cancel its reader before Docker closes stdout.
  let cancelled = false
  const stream = ndJsonStream(
    Writable.toWeb(proc.stdin),
    new ReadableStream<Uint8Array>({
      start(controller) {
        proc.stdout.on('data', (chunk: Buffer) => {
          if (!cancelled) controller.enqueue(chunk)
        })
        proc.stdout.once('end', () => {
          if (!cancelled) controller.close()
        })
        proc.stdout.once('error', (error) => {
          if (!cancelled) controller.error(error)
        })
      },
      cancel() {
        cancelled = true
      },
    }),
  )
  const kill = () => {
    if (proc.exitCode === null) {
      try {
        execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 5000 })
      } catch {
        proc.kill('SIGKILL')
      }
    }
  }
  const timeout = setTimeout(kill, timeoutMs)
  try {
    await run(stream)
  } finally {
    clearTimeout(timeout)
    proc.stdin.end()
    const grace = setTimeout(kill, 3000)
    try {
      await closed
    } finally {
      clearTimeout(grace)
    }
  }
}

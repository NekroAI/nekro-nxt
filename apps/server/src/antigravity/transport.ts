import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Readable, Writable } from 'node:stream'
import { promisify } from 'node:util'
import { ndJsonStream, type AgentApp, type Stream } from '@agentclientprotocol/sdk'
import { openChildHooks, type HookReceiver } from './child-hooks.js'
import { cliVersion, type LocalAntigravity } from './local.js'
import { AcpConfigError } from './model.js'

export type AcpLaunch = (
  receive?: HookReceiver,
  local?: LocalAntigravity,
) => Promise<{
  target: Stream | AgentApp
  cwd?: string
  close: () => Promise<void>
  activate?: (remote: string, signal: AbortSignal) => void
}>
const docker = promisify(execFile)
const image = 'nxt-agy:' + cliVersion
export const toolNames = [
  'send_channel_message',
  'finish_channel_turn',
  'conversation_history_read',
  'conversation_history_search',
  'asset_read_text',
  'asset_inspect_image',
  'list_nxt_tools',
  'call_nxt_tool',
  'retract_channel_message',
  'nudge_channel_member',
  'notes_update',
]
const tasks = [
  'schedule_create',
  'schedule_list',
  'schedule_update',
  'schedule_pause',
  'schedule_resume',
  'schedule_delete',
  'schedule_run_now',
]
export const settingsFor = (tools: readonly string[]) => ({
  agentMode: '',
  toolPermission: 'request-review',
  permissions: {
    allow: tools.map((name) => 'mcp(nekro_nxt/' + name + ')'),
    deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)'],
  },
})

export function profileName() {
  const name = process.env['NEKRO_ANTIGRAVITY_PROFILE'] ?? 'nxt-agy-profile'
  if (!/^nxt-agy-profile(?:-[a-z0-9_-]{1,48})?$/.test(name))
    throw new AcpConfigError('Antigravity 配置有误，请联系管理员检查登录设置。')
  return name
}

export async function checkProfile() {
  const name = profileName()
  const result = await docker(
    'docker',
    ['volume', 'ls', '--filter', 'label=ai.nekro.nxt=antigravity', '--format', '{{.Name}}'],
    { timeout: 8000 },
  ).catch(() => undefined)
  if (!result) throw new AcpConfigError('Antigravity 无法启动，请联系管理员检查 Docker。')
  if (!result.stdout.split(/\r?\n/).includes(name))
    throw new AcpConfigError('Antigravity 尚未安装，请联系管理员完成安装。')
  return name
}

function containerArgs(name: string, profile: string) {
  return [
    'run',
    '--name',
    name,
    '--rm',
    '-i',
    '--pull=never',
    '--read-only',
    '--env=HOME=/profile',
    '--tmpfs',
    '/tmp:rw,size=256m',
    '--cap-drop',
    'ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit',
    '128',
    '--mount',
    'type=volume,src=' + profile + ',dst=/profile',
  ]
}

export function accountDockerArgs(name: string, profile: string, args: readonly string[]) {
  return [...containerArgs(name, profile), '--entrypoint', '/usr/local/bin/agy', image, ...args]
}

export const channelSettings = () => settingsFor([...toolNames, ...tasks])
// The account profile is the only writable persistent directory. Never import a host CLI or HOME.
export const launchAntigravity: AcpLaunch = async (receive, local) => {
  if (local) {
    const listener = receive ? await openChildHooks(receive, '127.0.0.1') : undefined
    try {
      const child = await local.start(
        ['acp', '--disable-telemetry', '--include-default-customizations=false', '--process-per-session'],
        channelSettings(),
        listener?.config,
      )
      const { proc, closed, kill, work } = child
      proc.stderr.resume()
      proc.stdin.on('error', () => {})
      proc.on('error', () => proc.stdout.destroy(new Error('无法启动 Antigravity。')))
      const target = dockerStream(proc)
      if (listener) {
        if (listener.stopped.aborted) kill()
        else listener.stopped.addEventListener('abort', kill, { once: true })
      }
      return {
        target,
        cwd: work,
        ...(listener ? { activate: listener.activate } : {}),
        async close() {
          proc.stdin.end()
          const timer = setTimeout(kill, 3000)
          try {
            await closed
          } finally {
            clearTimeout(timer)
            await listener?.close()
          }
        },
      }
    } catch (error) {
      await listener?.close()
      throw error
    }
  }
  const profile = await checkProfile()
  const name = 'nxt-acp-' + randomUUID()
  const root = await mkdtemp(join(tmpdir(), 'nxt-acp-'))
  const settings = join(root, 'settings.json')
  const hooks = join(root, 'hooks.json')
  let listener: Awaited<ReturnType<typeof openChildHooks>> | undefined
  try {
    if (receive) {
      listener = await openChildHooks(receive)
      await writeFile(hooks, JSON.stringify(listener.config), { mode: 0o644 })
    }
    await writeFile(settings, JSON.stringify(channelSettings()), { mode: 0o644 })
    const proc = spawn(
      'docker',
      [
        ...containerArgs(name, profile),
        ...(listener ? ['--mount', 'type=bind,src=' + hooks + ',dst=/profile/.gemini/config/hooks.json,readonly'] : []),
        '--mount',
        'type=bind,src=' + settings + ',dst=/profile/.gemini/antigravity-cli/settings.json,readonly',
        image,
        '--process-per-session',
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    )
    const closed = new Promise<void>((resolve) => proc.once('close', () => resolve()))
    proc.on('error', () => proc.stdout.destroy())
    proc.stdin.on('error', () => {})
    const target = dockerStream(proc)
    if (listener) {
      const disconnect = () => {
        if (!proc.stdout.destroyed && !proc.stdout.readableEnded) proc.stdout.destroy(new Error('工具检查服务已停止。'))
      }
      if (listener.stopped.aborted) disconnect()
      else listener.stopped.addEventListener('abort', disconnect, { once: true })
    }
    return {
      target,
      ...(listener ? { activate: listener.activate } : {}),
      async close() {
        proc.stdin.end()
        const timeout = setTimeout(
          () => void docker('docker', ['rm', '-f', name], { timeout: 5000 }).catch(() => proc.kill('SIGKILL')),
          3000,
        )
        try {
          await closed
        } finally {
          clearTimeout(timeout)
          await listener?.close()
          await rm(root, { recursive: true, force: true })
        }
      },
    }
  } catch (error) {
    await listener?.close()
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

export function dockerStream(proc: { stdin: Writable; stdout: Readable }) {
  // The SDK may cancel its reader before Docker closes stdout.
  let cancelled = false
  return ndJsonStream(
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
}

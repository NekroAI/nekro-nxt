import { randomBytes } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import type { ChildHook } from './hook-worker.js'
export type { ChildHook }
export type HookReceiver = (event: ChildHook) => boolean
const denied = '{"decision":"deny","reason":"当前会话未授权这项操作。"}'
const invalid = '{"decision":"deny","reason":"无法识别工具请求，本次未执行。"}'
const unavailable = '{"decision":"deny","reason":"暂时无法检查工具权限，本次未执行。请稍后重试。"}'

// Windows ships PowerShell, but no Bash. Read the event as UTF-8 bytes, never as command text.
function windowsHook(port: number, token: string) {
  const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
  $client = [Net.Sockets.TcpClient]::new('127.0.0.1', ${port})
  $client.ReceiveTimeout = 4000
  $client.SendTimeout = 4000
  $stream = $client.GetStream()
  $writer = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($false))
  $writer.Write("${token}" + [char]10)
  $writer.Flush()
  [Console]::OpenStandardInput().CopyTo($stream)
  $writer.Write([string][char]10 + '.' + [char]10)
  $writer.Flush()
  $reply = [IO.StreamReader]::new($stream).ReadLine()
  if (!$reply) { throw 'missing reply' }
  [Console]::WriteLine($reply)
} catch { [Console]::WriteLine('${unavailable}') } finally { if ($client) { $client.Dispose() } }`
  return (
    'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ' +
    Buffer.from(script, 'utf16le').toString('base64')
  )
}

// A slow synchronous host query must not exhaust the CLI hook deadline for channel replies.
export async function openChildHooks(
  receive: HookReceiver,
  host: 'host.docker.internal' | '127.0.0.1' = 'host.docker.internal',
) {
  const token = randomBytes(32).toString('hex')
  const source = new URL(import.meta.url).pathname.endsWith('.ts')
  const worker = new Worker(new URL(source ? './hook-worker.ts' : './antigravity/hook-worker.mjs', import.meta.url), {
    execArgv: [],
    workerData: { token, denied, invalid },
  })
  const ready = await once(worker, 'message', { signal: AbortSignal.timeout(10000) }).catch(async (error: unknown) => {
    await worker.terminate()
    throw error
  })
  const address: unknown = ready[0]
  if (!address || typeof address !== 'object' || !('port' in address) || typeof address.port !== 'number') {
    await worker.terminate()
    throw new Error('无法启动工具检查服务。')
  }
  // Retire a disconnected peer rather than keeping a channel with no working checks.
  const stopped = new AbortController()
  worker.once('error', () => stopped.abort())
  worker.once('exit', () => stopped.abort())
  worker.on('message', ({ id, event }: { id: number; event: ChildHook }) => {
    let allow = false
    try {
      allow = receive(event)
    } catch {
      /* Never log hook payloads. */
    }
    worker.postMessage({ id, allow })
  })
  const send =
    'exec 3<>/dev/tcp/' +
    host +
    '/' +
    address.port +
    ' && { echo ' +
    token +
    '; cat; echo; echo .; } >&3 && IFS= read -r -t 4 answer <&3 && echo "$answer"'
  const native = host === '127.0.0.1'
  const runner = native && process.platform === 'darwin' ? '/bin/bash' : 'timeout 5 bash'
  const command =
    native && process.platform === 'win32'
      ? windowsHook(address.port, token)
      : runner + " -c '" + send + "' 2>/dev/null || echo '" + unavailable + "'"
  const handlers = [{ type: 'command', command }]
  const tools = [{ matcher: '.*', hooks: handlers }]
  return {
    get stopped(): AbortSignal {
      return stopped.signal
    },
    config: { 'nekro-nxt': { SessionStart: handlers, PreToolUse: tools, PostToolUse: tools, Stop: handlers } },
    activate(this: void, remote: string, signal: AbortSignal) {
      const active = new Int32Array(new SharedArrayBuffer(4))
      if (!signal.aborted) {
        Atomics.store(active, 0, 1)
        // Revoke synchronously even if a new prompt is already queued in the worker.
        signal.addEventListener('abort', () => Atomics.store(active, 0, 0), { once: true })
      }
      worker.postMessage({ remote, active })
    },
    close: async () => {
      await worker.terminate()
    },
  }
}

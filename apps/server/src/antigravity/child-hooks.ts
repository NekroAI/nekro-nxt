import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { z } from 'zod'

const hook = z.object({
  hookEventName: z.enum(['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop']),
  conversationId: z.string().min(1).max(200),
  rootConversationId: z.string().min(1).max(200),
  modelName: z.string().max(200).optional(),
  toolCall: z
    .object({ id: z.string(), name: z.string(), args: z.record(z.string(), z.unknown()).optional() })
    .optional(),
  error: z.string().optional(),
  result: z.unknown().optional(),
  fullyIdle: z.boolean().optional(),
  terminationReason: z.string().optional(),
})
export type ChildHook = z.output<typeof hook>
export type HookReceiver = (event: ChildHook) => boolean
const denial = '{"decision":"deny","reason":"当前会话未授权这项操作。"}'

// The pinned image has bash but no JSON runtime. A per-peer socket parses JSON in NXT.
// No user text is interpolated into the command. Only a fixed decision travels back.
export async function openChildHooks(receive: HookReceiver) {
  const token = randomBytes(32).toString('hex')
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(5000, () => socket.destroy())
    let data = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      data += chunk
      if (data.length > 1024 * 1024 || (data.length > token.length && !data.startsWith(token + '\n')))
        return void socket.destroy()
      if (!data.endsWith('\n.\n')) return
      socket.pause()
      let allow = false
      try {
        if (data.startsWith(token + '\n')) allow = receive(hook.parse(JSON.parse(data.slice(token.length + 1, -3))))
      } catch {
        /* Drop malformed or out-of-scope events without logging the payload. */
      }
      socket.end((allow ? '{}' : denial) + '\n')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('无法启动子对话通知服务。')
  const send =
    'exec 3<>/dev/tcp/host.docker.internal/' +
    address.port +
    ' && { echo ' +
    token +
    '; cat; echo; echo .; } >&3 && IFS= read -r -t 4 answer <&3 && echo "$answer"'
  const command = "timeout 5 bash -c '" + send + "' 2>/dev/null || echo '" + denial + "'"
  const handlers = [{ type: 'command', command }]
  const tools = [{ matcher: '.*', hooks: handlers }]
  return {
    config: { 'nekro-nxt': { SessionStart: handlers, PreToolUse: tools, PostToolUse: tools, Stop: handlers } },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        for (const socket of sockets) socket.destroy()
      }),
  }
}

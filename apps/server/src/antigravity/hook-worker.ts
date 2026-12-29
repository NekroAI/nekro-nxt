import { createServer, type Socket } from 'node:net'
import { parentPort, workerData } from 'node:worker_threads'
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

const port = parentPort!
const { token, denied, invalid } = z
  .object({ token: z.string().length(64), denied: z.string(), invalid: z.string() })
  .parse(workerData)
let turn: { remote: string; active: Int32Array } | undefined
let sequence = 0
const pending = new Map<number, Socket>()
port.on('message', (message: { remote: string; active: Int32Array } | { id: number; allow: boolean }) => {
  if ('remote' in message) {
    turn = message
    return
  }
  const socket = pending.get(message.id)
  pending.delete(message.id)
  socket?.end((message.allow ? '{}' : denied) + '\n')
})

// Only the authenticated, active root can enter its own MCP bridge. The bridge still
// validates the episode, tool, arguments and turn before doing any work. All native
// permissions and child activity stay with the owning driver.
const server = createServer((socket) => {
  const id = ++sequence
  socket.on('close', () => pending.delete(id))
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
    try {
      if (!data.startsWith(token + '\n')) return void socket.destroy()
      const event = hook.parse(JSON.parse(data.slice(token.length + 1, -3)))
      if (
        turn &&
        event.rootConversationId === turn.remote &&
        event.conversationId === turn.remote &&
        (event.hookEventName === 'PreToolUse' || event.hookEventName === 'PostToolUse') &&
        event.toolCall?.name === 'call_mcp_tool'
      ) {
        const active = Atomics.load(turn.active, 0) === 1
        socket.end((active ? '{}' : denied) + '\n')
        return
      }
      pending.set(id, socket)
      port.postMessage({ id, event })
    } catch {
      socket.end(invalid + '\n')
    }
  })
})
server.listen(0, '127.0.0.1', () => {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('无法启动工具检查服务。')
  port.postMessage({ port: address.port })
})

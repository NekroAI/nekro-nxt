import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { buffer } from 'node:stream/consumers'
import type { McpServerHttp } from '@agentclientprotocol/sdk'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

// A separate listener and capability for each Episode. Neither channel nor destination is a tool argument.
export async function openBridge(
  host: '127.0.0.1' | 'host.docker.internal',
  respond: (text?: string) => Promise<string>,
  observation?: () => Promise<string>,
) {
  const authorization = 'Bearer ' + randomBytes(32).toString('hex')
  const invoke = async (text?: string) => {
    try {
      return { content: [{ type: 'text' as const, text: await respond(text) }] }
    } catch {
      return { isError: true, content: [{ type: 'text' as const, text: '本轮不能执行这项操作。' }] }
    }
  }
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'nxt-lab', version: '1.0.0' })
    if (observation) {
      server.registerTool(
        'read_observation',
        { description: '查询本频道最新的虚构观测编号。没有参数。', inputSchema: z.strictObject({}) },
        async () => ({ content: [{ type: 'text', text: await observation() }] }),
      )
    }
    server.registerTool(
      'send_channel_message',
      {
        description: '向当前虚构频道发送一条文字消息。',
        inputSchema: z.strictObject({ text: z.string().trim().min(1).max(512) }),
      },
      ({ text }) => invoke(text),
    )
    server.registerTool(
      'finish_channel_turn',
      {
        description: '本轮无需发言时结束处理。',
        inputSchema: z.strictObject({}),
      },
      () => invoke(),
    )
    return server
  })
  const http = createServer((req, res) => {
    if (req.url !== '/mcp' || req.headers.authorization !== authorization || req.headers.origin) {
      res.writeHead(403).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    void (async () => {
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(key, value)
      const reply = await handler.fetch(
        new Request('http://127.0.0.1/mcp', { method: 'POST', headers, body: await buffer(req) }),
      )
      res.writeHead(reply.status, Object.fromEntries(reply.headers))
      res.end(Buffer.from(await reply.arrayBuffer()))
    })().catch(() => {
      res.destroy()
    })
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('试验服务未获得端口。')
  const config: McpServerHttp & { type: 'http' } = {
    type: 'http',
    name: 'nekro_nxt',
    url: `http://${host}:${address.port}/mcp`,
    headers: [{ name: 'Authorization', value: authorization }],
  }
  return {
    config,
    close: () =>
      new Promise<void>((resolve) => {
        http.close(() => resolve())
        http.closeAllConnections()
      }),
  }
}

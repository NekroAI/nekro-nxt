import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { McpServerHttp } from '@agentclientprotocol/sdk'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

// A separate listener and capability for each Episode. Neither channel nor destination is a tool argument.
export async function openBridge(
  host: '127.0.0.1' | 'host.docker.internal',
  register: (server: McpServer) => void,
  observation?: () => Promise<string>,
) {
  const authorization = 'Bearer ' + randomBytes(32).toString('hex')
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'nxt-lab', version: '1.0.0' })
    if (observation) {
      server.registerTool(
        'read_observation',
        { description: '查询本频道最新的虚构观测编号。没有参数。', inputSchema: z.strictObject({}) },
        async () => ({ content: [{ type: 'text', text: await observation() }] }),
      )
    }
    register(server)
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
      const chunks: Buffer[] = []
      let length = 0
      for await (const chunk of req) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        length += bytes.byteLength
        if (length > 256 * 1024) {
          res.writeHead(413).end()
          return
        }
        chunks.push(bytes)
      }
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(key, value)
      const reply = await handler.fetch(
        new Request('http://127.0.0.1/mcp', { method: 'POST', headers, body: Buffer.concat(chunks) }),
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

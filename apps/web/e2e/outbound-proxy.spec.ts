import { test, expect } from '@playwright/test'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  reserveJourneyPort,
  spawnJourneyServer,
  stopJourneyServer,
  waitForJourneyServerReady,
} from './fixtures/production-host.js'

const listen = async (server: Server) => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test server address')
  return 'http://127.0.0.1:' + address.port
}

test('the Server uses separate HTTP and HTTPS proxies for model probes and keeps loopback direct', async ({
  request,
}) => {
  test.setTimeout(90_000)
  const proxied: string[] = []
  const tunnels: string[] = []
  const direct: string[] = []
  const relay = createServer((req, res) => {
    req.resume()
    proxied.push(new URL(req.url!, 'http://' + req.headers.host).pathname)
    res.writeHead(404, { 'content-type': 'application/json', connection: 'close' })
    res.end(JSON.stringify({ error: { message: 'Not Found' } }))
  })
  // A closed fixture: answer CONNECT locally without forwarding to any network.
  relay.on('connect', (req, socket) => {
    if (req.url !== 'models.example.test:80') {
      socket.destroy()
      return
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    relay.emit('connection', socket)
  })
  // Stop at CONNECT. An HTTPS probe must use the second proxy, without reaching a real provider.
  const httpsProxy = createServer((_req, res) => res.writeHead(400).end())
  httpsProxy.on('connect', (req, socket) => {
    tunnels.push(req.url ?? '')
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  })
  const local = createServer((req, res) => {
    req.resume()
    direct.push(req.url!)
    res.writeHead(401, { 'content-type': 'application/json', connection: 'close' })
    res.end(JSON.stringify({ error: { message: 'synthetic rejection' } }))
  })
  const proxy = await listen(relay)
  const loopback = await listen(local)
  const root = await mkdtemp(path.join(tmpdir(), 'nxt-proxy-'))
  const port = await reserveJourneyPort()
  const origin = 'http://127.0.0.1:' + port
  const server = spawnJourneyServer(port, root, {
    NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: proxy,
    HTTPS_PROXY: await listen(httpsProxy),
    NO_PROXY: 'localhost,127.0.0.1,[::1]',
    http_proxy: undefined,
    https_proxy: undefined,
    no_proxy: undefined,
  })
  const probe = async (baseURL: string) => {
    const response = await request.post(origin + '/api/llm/test-provider', {
      data: {
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        settingsNs: 'llm-deepseek',
        apiKey: 'synthetic-proxy-probe',
        baseURL,
      },
    })
    expect(response.status()).toBe(400)
    expect(await response.text()).not.toContain('synthetic-proxy-probe')
  }
  try {
    await waitForJourneyServerReady(origin, server)
    await probe('http://models.example.test/anthropic')
    await probe('https://models.example.test/anthropic')
    await probe(loopback + '/local')
    expect(proxied).toEqual(['/anthropic/v1/messages'])
    expect(tunnels).toContain('models.example.test:443')
    expect(direct).toEqual(['/local/v1/messages'])
  } finally {
    await stopJourneyServer(server)
    relay.close()
    httpsProxy.close()
    local.close()
    await rm(root, { recursive: true, force: true })
  }
})

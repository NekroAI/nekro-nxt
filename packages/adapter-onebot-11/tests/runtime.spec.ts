import { WebSocketServer, type RawData } from 'ws'
import { readFile } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  AssetIdSchema,
  ChannelIdSchema,
  LogicalMessageIdSchema,
  PhysicalDeliveryIdSchema,
  messagePartAssetIds,
  richPartContextText,
  MessagePartSchema,
} from '@nekro-nxt/contracts'
import { OneBot11Runtime } from '../src/runtime.ts'
import { createFakeContext, waitFor } from './helpers.ts'

const servers: WebSocketServer[] = []
const RequestSchema = z.record(z.string(), z.unknown())
const decodeRequest = (raw: RawData): Record<string, unknown> =>
  RequestSchema.parse(
    JSON.parse(
      Array.isArray(raw)
        ? Buffer.concat(raw).toString('utf8')
        : raw instanceof ArrayBuffer
          ? Buffer.from(raw).toString('utf8')
          : raw.toString('utf8'),
    ),
  )

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          for (const client of server.clients) client.terminate()
          server.close(() => resolve())
        }),
    ),
  )
})

const protocolEndpoint = async (
  respond?: (request: Record<string, unknown>) => Record<string, unknown> | undefined,
) => {
  const server = new WebSocketServer({ port: 0 })
  const requests: Record<string, unknown>[] = []
  servers.push(server)
  await new Promise<void>((resolve) => server.once('listening', resolve))
  server.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const request = decodeRequest(raw)
      requests.push(request)
      const override = respond?.(request)
      if (override) {
        socket.send(JSON.stringify({ ...override, echo: request['echo'] }))
        return
      }
      const action = request['action']
      const data =
        action === 'get_login_info'
          ? { user_id: '91001' }
          : action === 'get_version_info'
            ? { app_name: 'Fixture', protocol_version: 'v11' }
            : typeof action === 'string' && action.startsWith('send_')
              ? { message_id: 'sent-message-1' }
              : {}
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: request['echo'] }))
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fixture server did not bind TCP.')
  return { server, endpoint: `ws://127.0.0.1:${address.port}/`, requests }
}

describe('OneBot 11 normalized inbound', () => {
  it('keeps action and retcode on a rejected send while removing credentials and private addresses', async () => {
    const protocol = await protocolEndpoint((request) =>
      request['action'] === 'send_group_msg'
        ? {
            status: 'failed',
            retcode: 1401,
            message: 'Permission denied: test-token at https://example.test/private?token=synthetic',
          }
        : undefined,
    )
    const fake = createFakeContext()
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: {
        endpoint: protocol.endpoint,
        accessTokenCredentialRef: 'fixture-token-ref',
        capturePokeEvents: true,
        captureMessageReactionEvents: false,
      },
    })
    try {
      await runtime.start()
      await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
      ;[...protocol.server.clients][0]!.send(
        JSON.stringify({
          post_type: 'message',
          message_type: 'group',
          group_id: 'synthetic-room',
          user_id: 'synthetic-member',
          message_id: 'synthetic-anchor',
          message: [{ type: 'text', data: { text: '虚构内容' } }],
        }),
      )
      await waitFor(() => fake.events.length === 1)
      const channelId = [...fake.channels.values()][0]!
      const result = await runtime.deliver(
        {
          deliveryId: PhysicalDeliveryIdSchema.parse('phy_DIAGNOSTIC'),
          logicalMessageId: LogicalMessageIdSchema.parse('msg_DIAGNOSTIC'),
          connectionId: fake.context.connectionId,
          channelId,
          parts: [{ type: 'text', text: '虚构回复' }],
        },
        new AbortController().signal,
      )
      expect(result).toMatchObject({
        status: 'failed',
        failure: { kind: 'authentication' },
        diagnostic: { action: 'send_group_msg', retcode: 1401 },
      })
      expect(JSON.stringify(result)).toContain('Permission denied')
      expect(JSON.stringify(result)).not.toContain('test-token')
      expect(JSON.stringify(result)).not.toContain('example.test')
    } finally {
      await runtime.stop()
    }
  })

  it('retains forwarded images, cards, face identifiers and nested content without treating quoted mentions as triggers', async () => {
    const protocol = await protocolEndpoint((request) =>
      request['action'] === 'get_forward_msg'
        ? {
            status: 'ok',
            retcode: 0,
            data: {
              messages: [
                {
                  sender: { nickname: '虚构成员' },
                  content:
                    request['params'] && RequestSchema.parse(request['params'])['id'] === 'nested'
                      ? [
                          { type: 'text', data: { text: '嵌套正文' } },
                          { type: 'image', data: { url: 'https://media.example.test/nested.png' } },
                        ]
                      : [
                          { type: 'text', data: { text: '转发正文' } },
                          { type: 'image', data: { url: 'https://media.example.test/first.png' } },
                          { type: 'mface', data: { url: 'https://media.example.test/sticker.png' } },
                          { type: 'face', data: { id: '14' } },
                          { type: 'json', data: { data: '{"prompt":"虚构卡片"}' } },
                          { type: 'file', data: { name: '资料.txt', url: 'https://media.example.test/private-file' } },
                          { type: 'record', data: { url: 'https://media.example.test/private-audio' } },
                          { type: 'at', data: { qq: '91001' } },
                          { type: 'forward', data: { id: 'nested' } },
                        ],
                },
              ],
            },
          }
        : undefined,
    )
    const fake = createFakeContext()
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: false },
    })
    try {
      await runtime.start()
      await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
      ;[...protocol.server.clients][0]!.send(
        JSON.stringify({
          post_type: 'message',
          message_type: 'group',
          group_id: '70001',
          user_id: '80001',
          message_id: 'forward-fixture',
          message: [
            { type: 'text', data: { text: '看看这条记录' } },
            { type: 'forward', data: { id: 'root' } },
            { type: 'face', data: { id: '14' } },
          ],
        }),
      )
      await waitFor(() => fake.events.length === 1)
      const event = fake.events[0]!
      const part = MessagePartSchema.parse(event.parts[1])
      if (part.type !== 'rich') throw new Error('Expected forwarded content')
      expect(messagePartAssetIds(part)).toEqual(['ast_TEST1', 'ast_TEST1', 'ast_TEST1', 'ast_TEST1', 'ast_TEST1'])
      expect(event.assetOccurrences).toEqual([{ partIndex: 1, assetId: 'ast_TEST1' }])
      expect(richPartContextText(part)).toContain('嵌套正文')
      expect(richPartContextText(part)).toContain('表情（编号 14）')
      expect(richPartContextText(part)).toContain('虚构卡片')
      expect(richPartContextText(part)).toContain('[文件 ast_TEST1：资料.txt]')
      expect(richPartContextText(part)).toContain('[语音 ast_TEST1]')
      expect(richPartContextText(part)).toContain('虚构成员')
      expect(JSON.stringify(part)).not.toContain('https://media.example.test')
      expect(event.facts).toBeUndefined()
      expect(event.parts[2]).toMatchObject({ type: 'rich', kind: 'face', summary: '表情（编号 14）' })
    } finally {
      await runtime.stop()
    }
  })

  it('reads forward nodes returned as message events with their segments in message', async () => {
    const protocol = await protocolEndpoint((request) =>
      request['action'] === 'get_forward_msg'
        ? {
            status: 'ok',
            retcode: 0,
            data: {
              messages: [
                {
                  post_type: 'message',
                  message_format: 'array',
                  sender: { user_id: 10001, nickname: '虚构甲' },
                  time: 1761000000,
                  message: [{ type: 'text', data: { text: '事件形状的正文' } }],
                },
              ],
            },
          }
        : undefined,
    )
    const fake = createFakeContext()
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: false },
    })
    try {
      await runtime.start()
      await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
      ;[...protocol.server.clients][0]!.send(
        JSON.stringify({
          post_type: 'message',
          message_type: 'group',
          group_id: '70001',
          user_id: '80001',
          message_id: 'event-shaped-forward-fixture',
          message: [{ type: 'forward', data: { id: 'root' } }],
        }),
      )
      await waitFor(() => fake.events.length === 1)
      const part = MessagePartSchema.parse(fake.events[0]!.parts[0])
      if (part.type !== 'rich') throw new Error('Expected forwarded content')
      expect(richPartContextText(part)).toContain('事件形状的正文')
      expect(richPartContextText(part)).not.toContain('转发节点没有可显示内容')
    } finally {
      await runtime.stop()
    }
  })

  it('keeps useful forwarded content when images or nested requests fail and limits image downloads', async () => {
    const protocol = await protocolEndpoint((request) =>
      request['action'] === 'get_forward_msg'
        ? RequestSchema.parse(request['params'])['id'] === 'failed'
          ? { status: 'failed', retcode: 100, wording: 'fixture failure' }
          : {
              status: 'ok',
              retcode: 0,
              data: {
                messages: [
                  {
                    content: [
                      { type: 'image', data: {} },
                      { type: 'image', data: { url: 'https://media.example.test/failed' } },
                      { type: 'forward', data: { id: 'failed' } },
                      ...Array.from({ length: 22 }, (_, i) => ({
                        type: 'image',
                        data: { url: `https://media.example.test/${i}.png` },
                      })),
                      { type: 'text', data: { text: '下载失败后仍保留的正文' } },
                    ],
                  },
                ],
              },
            }
        : undefined,
    )
    const fake = createFakeContext()
    const urls: string[] = []
    Object.defineProperty(fake.context.assets, 'fetchRemoteBytes', {
      value: ({ url }: { url: string }) => {
        urls.push(url)
        return url.endsWith('/failed')
          ? Promise.reject(new Error('fixture failure'))
          : Promise.resolve({ bytes: new Uint8Array([4, 5, 6]), declaredMediaType: 'image/png' })
      },
    })
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: false },
    })
    try {
      await runtime.start()
      await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
      ;[...protocol.server.clients][0]!.send(
        JSON.stringify({
          post_type: 'message',
          message_type: 'group',
          group_id: '70001',
          user_id: '80001',
          message_id: 'failed-forward-fixture',
          message: [{ type: 'forward', data: { id: 'root' } }],
        }),
      )
      await waitFor(() => fake.events.length === 1)
      const part = MessagePartSchema.parse(fake.events[0]!.parts[0])
      if (part.type !== 'rich') throw new Error('Expected forwarded content')
      expect(urls).toHaveLength(20)
      expect(richPartContextText(part)).toContain('图片下载失败')
      expect(richPartContextText(part)).toContain('嵌套转发暂时无法展开')
      expect(richPartContextText(part)).toContain('图片暂时不可下载')
      expect(richPartContextText(part)).toContain('图片未展开（已达附件数量上限）')
      expect(richPartContextText(part)).toContain('下载失败后仍保留的正文')
      expect(part.extension).toMatchObject({ truncated: true })
      expect(fake.events[0]?.assetOccurrences).toEqual([{ partIndex: 0, assetId: 'ast_TEST1' }])
    } finally {
      await runtime.stop()
    }
  })

  it.each(['界', 'a'])('retains a bounded prefix for %s text at the forward byte or node limit', async (letter) => {
    const protocol = await protocolEndpoint((request) =>
      request['action'] === 'get_forward_msg'
        ? {
            status: 'ok',
            retcode: 0,
            data: {
              messages: Array.from({ length: 80 }, (_, i) => ({
                content: [
                  { type: 'text', data: { text: `节点${i}：${letter.repeat(500)}` } },
                  { type: 'forward', data: { id: 'recursive' } },
                ],
              })),
            },
          }
        : undefined,
    )
    const fake = createFakeContext()
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: false },
    })
    try {
      await runtime.start()
      await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
      ;[...protocol.server.clients][0]!.send(
        JSON.stringify({
          post_type: 'message',
          message_type: 'private',
          user_id: '80001',
          message_id: 'bounded-forward-fixture',
          message: [{ type: 'forward', data: { id: 'root' } }],
        }),
      )
      await waitFor(() => fake.events.length === 1)
      const part = MessagePartSchema.parse(fake.events[0]!.parts[0])
      if (part.type !== 'rich') throw new Error('Expected forwarded content')
      expect(part.extension).toMatchObject({ truncated: true })
      expect(Buffer.byteLength(JSON.stringify(part.extension), 'utf8')).toBeLessThanOrEqual(64 * 1024)
      expect(richPartContextText(part)).toContain('节点0')
      expect(protocol.requests.filter((request) => request['action'] === 'get_forward_msg')).toHaveLength(3)
      expect(part.summary).toContain('部分内容未展开')
      if (letter === 'a') expect(part.summary).toContain('50 个节点')
    } finally {
      await runtime.stop()
    }
  })

  it('maps array messages and keeps poke while ordinary reactions are off by default', async () => {
    const protocol = await protocolEndpoint()
    const fake = createFakeContext()
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: false },
      transport: { reconnectDelaysMs: [5] },
    })
    await runtime.start()
    await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
    const socket = [...protocol.server.clients][0]!
    socket.send(
      JSON.stringify({
        time: 100,
        self_id: '91001',
        post_type: 'message',
        message_type: 'group',
        group_id: '70001',
        user_id: '80001',
        message_id: 'message-1',
        sender: { nickname: '成员甲' },
        message: [
          { type: 'text', data: { text: '你好' } },
          { type: 'at', data: { qq: '91001' } },
        ],
      }),
    )
    socket.send(
      JSON.stringify({
        time: 101,
        post_type: 'notice',
        notice_type: 'group_msg_emoji_like',
        sub_type: 'add',
        group_id: '70001',
        user_id: '80001',
        message_id: 'message-1',
        emoji_id: '66',
      }),
    )
    socket.send(
      JSON.stringify({
        time: 102,
        post_type: 'notice',
        notice_type: 'notify',
        sub_type: 'poke',
        group_id: '70001',
        user_id: '80001',
        target_id: '91001',
      }),
    )
    await waitFor(() => fake.events.length === 2)
    await runtime.stop()
    expect(fake.events.find(({ kind }) => kind === 'message-created')).toMatchObject({
      kind: 'message-created',
      facts: { mentionedBot: true },
      parts: [{ type: 'text', text: '你好' }, { type: 'mention' }],
    })
    expect(fake.events.find(({ activityKey }) => activityKey === 'member-poked')).toMatchObject({
      kind: 'control',
      activityKey: 'member-poked',
    })
  })

  it('does not parse CQ codes from string messages', async () => {
    const protocol = await protocolEndpoint()
    const fake = createFakeContext()
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: false },
    })
    await runtime.start()
    await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
    ;[...protocol.server.clients][0]!.send(
      JSON.stringify({
        time: 100,
        post_type: 'message',
        message_type: 'private',
        user_id: '80002',
        message_id: 'message-2',
        message: '[CQ:image,file=unsafe]',
      }),
    )
    await waitFor(() => fake.events.length === 1)
    expect(fake.events[0]?.parts).toEqual([expect.objectContaining({ type: 'rich', kind: 'invalid-message-format' })])
    expect(fake.events[0]?.parts).not.toContainEqual(expect.objectContaining({ type: 'image' }))
    await runtime.stop()
  })

  it('accepts synthetic SnowLuma, NapCat and LLBot notice field variations', async () => {
    const protocol = await protocolEndpoint()
    const fake = createFakeContext()
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: true },
    })
    await runtime.start()
    await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
    const names = ['snowluma-v1.9.13.notice.json', 'napcat-4.18.19.notice.json', 'llbot-8.1.9.notice.json']
    const socket = [...protocol.server.clients][0]!
    for (const name of names) {
      const content = await readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
      socket.send(content)
    }
    await waitFor(() => fake.events.length === 3)
    await runtime.stop()
    expect(fake.events.map(({ activityKey }) => activityKey).sort()).toEqual([
      'member-card-changed',
      'member-muted',
      'message-reaction-added',
    ])
  })

  it('sends mixed array segments with a leading Reply and Base64 Assets', async () => {
    const protocol = await protocolEndpoint()
    const fake = createFakeContext()
    Object.defineProperty(fake.context.messages, 'resolvePlatformMessageId', {
      value: () => Promise.resolve('quoted-platform-message'),
    })
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: false },
    })
    await runtime.start()
    await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
    const socket = [...protocol.server.clients][0]!
    socket.send(
      JSON.stringify({
        time: 100,
        post_type: 'message',
        message_type: 'group',
        group_id: 'fixture-group-outbound',
        user_id: 'fixture-member-outbound',
        message_id: 'fixture-message-outbound',
        message: [{ type: 'text', data: { text: '准备回复' } }],
      }),
    )
    await waitFor(() => fake.events.length === 1)
    const channelId = [...fake.channels.values()][0]!
    const memberId = [...fake.members.values()][0]!
    await expect(
      runtime.deliver(
        {
          deliveryId: PhysicalDeliveryIdSchema.parse('phy_TEST1'),
          logicalMessageId: LogicalMessageIdSchema.parse('msg_TEST1'),
          connectionId: fake.context.connectionId,
          channelId,
          replyTo: LogicalMessageIdSchema.parse('msg_QUOTE1'),
          parts: [
            { type: 'text', text: '收到' },
            { type: 'mention', memberId },
            { type: 'image', assetId: AssetIdSchema.parse('ast_IMAGE1') },
          ],
        },
        new AbortController().signal,
      ),
    ).resolves.toEqual({ status: 'sent', platformMessageId: 'sent-message-1' })
    const send = protocol.requests.find(({ action }) => action === 'send_group_msg')
    expect(send).toMatchObject({
      params: {
        group_id: 'fixture-group-outbound',
        message: [
          { type: 'reply', data: { id: 'quoted-platform-message' } },
          { type: 'text', data: { text: '收到' } },
          { type: 'at', data: { qq: 'fixture-member-outbound' } },
          { type: 'image', data: { file: 'base64://AQID' } },
        ],
      },
    })

    const voice = { type: 'audio' as const, assetId: AssetIdSchema.parse('ast_AUDIO1') }
    expect(await runtime.planOutbound({ parts: [{ type: 'text', text: '听这个' }, voice] })).toEqual([
      { parts: [{ type: 'text', text: '听这个' }] },
      { parts: [voice] },
    ])
    protocol.requests.length = 0
    await expect(
      runtime.deliver(
        {
          deliveryId: PhysicalDeliveryIdSchema.parse('phy_TEST2'),
          logicalMessageId: LogicalMessageIdSchema.parse('msg_TEST1'),
          connectionId: fake.context.connectionId,
          channelId,
          replyTo: LogicalMessageIdSchema.parse('msg_QUOTE1'),
          parts: [voice],
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ status: 'sent' })
    expect(protocol.requests.find(({ action }) => action === 'send_group_msg')?.['params']).toMatchObject({
      message: [{ type: 'record', data: { file: 'base64://AQID' } }],
    })
    await runtime.stop()
  })

  it('suppresses its own processing reaction loop and records lifecycle diagnostics only', async () => {
    const protocol = await protocolEndpoint()
    const fake = createFakeContext()
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: true },
    })
    await runtime.start()
    await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
    const socket = [...protocol.server.clients][0]!
    socket.send(
      JSON.stringify({
        time: 100,
        post_type: 'message',
        message_type: 'group',
        group_id: 'fixture-group-feedback',
        user_id: 'fixture-member-feedback',
        message_id: 'fixture-message-feedback',
        message: [{ type: 'text', data: { text: '开始处理' } }],
      }),
    )
    await waitFor(() => fake.events.length === 1)
    const channelId = [...fake.channels.values()][0]!
    await expect(
      runtime.interactions.startProcessingFeedback!({
        leaseId: 'lease-feedback',
        channelId,
        platformMessageId: 'fixture-message-feedback',
      }),
    ).resolves.toEqual({ status: 'succeeded' })
    await expect(
      runtime.interactions.retractOwnMessage!({
        channelId,
        platformMessageId: 'fixture-own-message',
        clientRequestId: 'fixture-retract-request',
      }),
    ).resolves.toEqual({ status: 'succeeded' })
    socket.send(
      JSON.stringify({
        time: 101,
        post_type: 'notice',
        notice_type: 'group_msg_emoji_like',
        sub_type: 'add',
        group_id: 'fixture-group-feedback',
        user_id: '91001',
        message_id: 'fixture-message-feedback',
        emoji_id: '212',
      }),
    )
    socket.send(JSON.stringify({ time: 102, post_type: 'meta_event', meta_event_type: 'heartbeat' }))
    socket.send(
      JSON.stringify({
        time: 103,
        post_type: 'notice',
        notice_type: 'group_recall',
        group_id: 'fixture-group-feedback',
        user_id: '91001',
        operator_id: '91001',
        message_id: 'fixture-own-message',
      }),
    )
    socket.send(JSON.stringify({ time: 104, post_type: 'notice', notice_type: 'bot_offline' }))
    await waitFor(() => fake.diagnostics.some(({ details }) => details?.['platformStatus'] === 'offline'))
    expect(fake.events).toHaveLength(1)
    expect(protocol.requests).toContainEqual(
      expect.objectContaining({
        action: 'set_msg_emoji_like',
        params: { message_id: 'fixture-message-feedback', emoji_id: '212', set: true },
      }),
    )
    await runtime.stop()
  })

  it('maps rich message segments, downloadable media, replies and safe fallbacks', async () => {
    const protocol = await protocolEndpoint((request) =>
      request['action'] === 'get_forward_msg'
        ? {
            status: 'ok',
            retcode: 0,
            data: {
              messages: [
                {
                  content: [
                    { type: 'text', data: { text: '转发正文' } },
                    { type: 'forward', data: { id: 'nested-forward' } },
                  ],
                },
              ],
            },
          }
        : undefined,
    )
    const fake = createFakeContext()
    Object.defineProperty(fake.context.messages, 'resolvePlatformMessage', {
      value: (_channelId: unknown, platformMessageId: string) =>
        Promise.resolve(
          platformMessageId === 'resolved-reply'
            ? { logicalMessageId: LogicalMessageIdSchema.parse('msg_RESOLVED'), authoredByAgent: false }
            : undefined,
        ),
    })
    const fetched: { readonly url: string; readonly allowHttp: boolean | undefined }[] = []
    Object.defineProperty(fake.context.assets, 'fetchRemoteBytes', {
      value: ({ url, allowHttp }: { readonly url: string; readonly allowHttp?: boolean }) => {
        fetched.push({ url, allowHttp })
        if (url.endsWith('/failed')) return Promise.reject(new Error('fixture download failure'))
        return Promise.resolve({ bytes: new Uint8Array([4, 5, 6]), declaredMediaType: 'image/png' })
      },
    })
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: true },
    })
    await runtime.start()
    await waitFor(
      () => runtime['capabilities'] !== undefined && fake.diagnostics.some(({ status }) => status === 'connected'),
    )
    const socket = [...protocol.server.clients][0]!
    socket.send(
      JSON.stringify({
        time: '123',
        post_type: 'message',
        message_type: 'group',
        group_id: 70002,
        group_name: '测试频道',
        sender: { user_id: 80002, card: '成员乙', nickname: '备用昵称' },
        message_id: 20002,
        message: [
          null,
          { type: 'text', data: { text: '' } },
          { type: 'at', data: { qq: 'all' } },
          { type: 'at', data: { qq: 80003 } },
          { type: 'reply', data: { id: 'resolved-reply' } },
          { type: 'reply', data: { id: 'missing-reply' } },
          { type: 'image', data: {} },
          { type: 'record', data: {} },
          { type: 'image', data: { url: 'http://media.example.test/image' } },
          { type: 'record', data: { url: 'https://media.example.test/failed' } },
          { type: 'forward', data: {} },
          { type: 'forward', data: { id: 'root-forward' } },
          { type: 'json', data: { data: '{"prompt":"卡片标题"}' } },
          { type: 'xml', data: { data: '<unsafe>' } },
          { type: 'file', data: { name: '资料.txt' } },
          { type: 'custom_fixture', data: {} },
        ],
      }),
    )
    socket.send(
      JSON.stringify({
        time: -1,
        post_type: 'message',
        message_type: 'private',
        group_id: 'source-group',
        user_id: 'private-user',
        message_id: 'empty-message',
        message: [{ nope: true }],
      }),
    )
    await waitFor(() => fake.events.length === 2)
    expect(fetched).toEqual([
      { url: 'http://media.example.test/image', allowHttp: true },
      { url: 'https://media.example.test/failed', allowHttp: true },
    ])
    expect(fake.events[0]).toMatchObject({
      platformMessageId: '20002',
      platformTimestamp: 123_000,
      assetOccurrences: [{ partIndex: 6, assetId: 'ast_TEST1' }],
    })
    expect(fake.events[0]!.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'rich', kind: 'mention-all' }),
        expect.objectContaining({ type: 'mention' }),
        { type: 'quote', messageId: 'msg_RESOLVED' },
        expect.objectContaining({ type: 'rich', kind: 'unresolved-reply' }),
        expect.objectContaining({ type: 'image', assetId: 'ast_TEST1' }),
        expect.objectContaining({ type: 'rich', kind: 'record', summary: '语音下载失败。' }),
        expect.objectContaining({ type: 'rich', kind: 'forward' }),
        expect.objectContaining({ type: 'rich', kind: 'json', summary: 'JSON 卡片：卡片标题' }),
        expect.objectContaining({ type: 'rich', kind: 'file', summary: '文件「资料.txt」：协议端没有提供下载地址。' }),
        expect.objectContaining({ type: 'rich', kind: 'segment-custom_fixture' }),
      ]),
    )
    expect(fake.events[1]!.parts).toEqual([expect.objectContaining({ type: 'rich', kind: 'empty-message' })])
    expect(fake.states.size).toBeGreaterThan(1)
    await runtime.stop()
  })

  it('names a file by its file field and fetches it through the endpoint when the segment has only an id', async () => {
    const actions: unknown[] = []
    const protocol = await protocolEndpoint((request) => {
      if (request['action'] !== 'get_private_file_url') return undefined
      actions.push(request['params'])
      return { status: 'ok', retcode: 0, data: { url: 'https://media.example.test/private-note' } }
    })
    const fake = createFakeContext()
    const fetched: string[] = []
    Object.defineProperty(fake.context.assets, 'fetchRemoteBytes', {
      value: ({ url }: { url: string }) => {
        fetched.push(url)
        return Promise.resolve({ bytes: new Uint8Array([35, 32, 49]), declaredMediaType: 'text/markdown' })
      },
    })
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: false },
    })
    try {
      await runtime.start()
      await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
      ;[...protocol.server.clients][0]!.send(
        JSON.stringify({
          post_type: 'message',
          message_type: 'private',
          user_id: '80001',
          message_id: 'file-by-id-fixture',
          message: [
            { type: 'file', data: { file: '笔记.md', file_id: 'fixture-file-id', file_size: '1024' } },
            { type: 'file', data: { file: '0123456789abcdef0123456789abcdef', file_size: '2048' } },
          ],
        }),
      )
      await waitFor(() => fake.events.length === 1)
      expect(actions).toEqual([{ file_id: 'fixture-file-id' }])
      expect(fetched).toEqual(['https://media.example.test/private-note'])
      expect(fake.events[0]!.parts).toEqual([
        { type: 'file', assetId: 'ast_TEST1', name: '笔记.md' },
        expect.objectContaining({ type: 'rich', kind: 'file', summary: '文件（2.0 KiB）：协议端没有提供下载地址。' }),
      ])
      expect(fake.events[0]!.assetOccurrences).toEqual([{ partIndex: 0, assetId: 'ast_TEST1' }])
    } finally {
      await runtime.stop()
    }
  })

  it('names private channels from the peer, including temporary sessions and notices, without naming groups after senders', async () => {
    const lookups: string[] = []
    const protocol = await protocolEndpoint((request) => {
      if (request['action'] !== 'get_stranger_info') return undefined
      const userId = String(RequestSchema.parse(request['params'])['user_id'])
      lookups.push(userId)
      if (['missing', 'card-fallback', 'mismatched'].includes(userId)) return { status: 'failed', retcode: 100 }
      return { status: 'ok', retcode: 0, data: { user_id: userId, nickname: '  来访者  ' } }
    })
    const fake = createFakeContext()
    const ensure = vi.spyOn(fake.context.channels, 'ensure')
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: false },
    })
    try {
      await runtime.start()
      await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
      const socket = [...protocol.server.clients][0]!
      const send = (userId: string, fields: Record<string, unknown>) =>
        socket.send(
          JSON.stringify({
            post_type: 'message',
            message_type: 'private',
            user_id: userId,
            message_id: `inbound-${userId}`,
            message: [{ type: 'text', data: { text: '你好' } }],
            ...fields,
          }),
        )
      send('peer', { sender: { nickname: '  小木  ' } })
      send('temporary', { group_id: 'group', group_name: '来源群', sender: { card: '群名片', nickname: '小林' } })
      send('card-only', { group_id: 'group', sender: { card: '群名片' } })
      send('card-fallback', { group_id: 'group', sender: { user_id: 'card-fallback', card: '  小岚  ' } })
      send('mismatched', { group_id: 'group', sender: { user_id: '91001', card: '机器人名片' } })
      send('lookup', { sender: { nickname: '　' } })
      send('missing', {})
      send('91001', { sender: { nickname: '机器人账号' } })
      send('other', { sender: { user_id: '91001', nickname: '机器人账号' } })
      send('member', { message_type: 'group', group_id: 'group', group_name: '讨论组', sender: { nickname: '小明' } })
      socket.send(
        JSON.stringify({ post_type: 'notice', notice_type: 'friend_recall', user_id: 'visitor', message_id: 'old' }),
      )
      socket.send(
        JSON.stringify({
          post_type: 'notice',
          notice_type: 'friend_recall',
          operator_id: 'operator',
          operator_nick: '操作者',
          message_id: 'other',
        }),
      )
      await waitFor(() => fake.events.length === 12)
      expect(ensure.mock.calls.map(([input]) => [input.platformChannelId, input.displayName])).toEqual([
        ['private:peer', '小木'],
        ['private:temporary', '小林'],
        ['private:card-only', '来访者'],
        ['private:card-fallback', '小岚'],
        ['private:mismatched', undefined],
        ['private:lookup', '来访者'],
        ['private:missing', undefined],
        ['private:91001', undefined],
        ['private:other', '来访者'],
        ['group:group', '讨论组'],
        ['private:visitor', '来访者'],
        ['private:operator', undefined],
      ])
      expect(lookups).toEqual(['card-only', 'card-fallback', 'mismatched', 'lookup', 'missing', 'other', 'visitor'])
    } finally {
      await runtime.stop()
    }
  })

  it('accepts messages from members whose card or group name is only whitespace', async () => {
    const protocol = await protocolEndpoint(() => undefined)
    const fake = createFakeContext()
    const channelNames: (string | undefined)[] = []
    const memberNames: (string | undefined)[] = []
    const ensureChannel = fake.context.channels.ensure.bind(fake.context.channels)
    const ensureMember = fake.context.members.ensure.bind(fake.context.members)
    // The host trims names and rejects empty ones, which would drop the whole message.
    const hostName = (name: string | undefined): string | undefined => {
      if (name !== undefined && name.trim().length === 0) throw new Error('displayName must not be blank')
      return name
    }
    Object.defineProperty(fake.context.channels, 'ensure', {
      value: (input: Parameters<typeof ensureChannel>[0]) => {
        channelNames.push(hostName(input.displayName))
        return ensureChannel(input)
      },
    })
    Object.defineProperty(fake.context.members, 'ensure', {
      value: (input: Parameters<typeof ensureMember>[0]) => {
        memberNames.push(hostName(input.displayName))
        return ensureMember(input)
      },
    })
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: false, captureMessageReactionEvents: false },
    })
    await runtime.start()
    await waitFor(
      () => runtime['capabilities'] !== undefined && fake.diagnostics.some(({ status }) => status === 'connected'),
    )
    const socket = [...protocol.server.clients][0]!
    const groupMessage = (messageId: number, groupName: string, sender: Record<string, unknown>) =>
      JSON.stringify({
        time: 123,
        post_type: 'message',
        message_type: 'group',
        group_id: 70005,
        group_name: groupName,
        sender: { user_id: 80005, ...sender },
        message_id: messageId,
        message: [{ type: 'text', data: { text: '你好' } }],
      })
    socket.send(groupMessage(20005, '　', { card: '　 ', nickname: '  成员戊  ' }))
    socket.send(groupMessage(20006, ' ', { card: ' ', nickname: ' ' }))
    await waitFor(() => fake.events.length === 2)
    expect(channelNames).toEqual([undefined, undefined])
    expect(memberNames).toEqual(['成员戊', undefined])
    await runtime.stop()
  })

  it('marks pictures the endpoint reports as stickers and leaves ordinary pictures unmarked', async () => {
    const protocol = await protocolEndpoint(() => undefined)
    const fake = createFakeContext()
    Object.defineProperty(fake.context.assets, 'fetchRemoteBytes', {
      value: () => Promise.resolve({ bytes: new Uint8Array([4, 5, 6]), declaredMediaType: 'image/png' }),
    })
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: false, captureMessageReactionEvents: false },
    })
    await runtime.start()
    await waitFor(
      () => runtime['capabilities'] !== undefined && fake.diagnostics.some(({ status }) => status === 'connected'),
    )
    const socket = [...protocol.server.clients][0]!
    socket.send(
      JSON.stringify({
        time: 123,
        post_type: 'message',
        message_type: 'group',
        group_id: 70004,
        sender: { user_id: 80004, nickname: '成员丁' },
        message_id: 20004,
        message: [
          { type: 'image', data: { url: 'https://media.example.test/photo.png', sub_type: 0 } },
          { type: 'image', data: { url: 'https://media.example.test/saved.gif', sub_type: '1' } },
          { type: 'image', data: { url: 'https://media.example.test/summary.gif', summary: '[动画表情]' } },
          { type: 'mface', data: { url: 'https://media.example.test/market.gif', summary: '[开心]' } },
        ],
      }),
    )
    await waitFor(() => fake.events.length === 1)
    expect(fake.events[0]!.parts.map((part) => (part.type === 'image' ? (part.sticker ?? false) : part.type))).toEqual([
      false,
      true,
      true,
      true,
    ])
    await runtime.stop()
  })

  it('normalizes the supported notice families and downloads uploaded group files', async () => {
    const protocol = await protocolEndpoint((request) => {
      if (request['action'] === 'get_group_file_url') {
        return { status: 'ok', retcode: 0, data: { url: 'https://files.example.test/group-file' } }
      }
      if (request['action'] === 'get_group_member_info') {
        const params = RequestSchema.parse(request['params'])
        return {
          status: 'ok',
          retcode: 0,
          data: { user_id: params['user_id'], nickname: `昵称${String(params['user_id'])}`, card: '' },
        }
      }
      if (request['action'] === 'get_stranger_info') {
        const params = RequestSchema.parse(request['params'])
        return {
          status: 'ok',
          retcode: 0,
          data: { user_id: params['user_id'], nickname: `昵称${String(params['user_id'])}` },
        }
      }
      return undefined
    })
    const fake = createFakeContext()
    const renamed: string[] = []
    Object.defineProperty(fake.context.channels, 'updateDisplayName', {
      value: (_channelId: unknown, name: string) => {
        renamed.push(name)
        return Promise.resolve()
      },
    })
    Object.defineProperty(fake.context.assets, 'fetchRemoteBytes', {
      value: () => Promise.resolve({ bytes: new Uint8Array([7, 8]), declaredMediaType: 'application/octet-stream' }),
    })
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: true },
    })
    await runtime.start()
    await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
    const socket = [...protocol.server.clients][0]!
    const notices = [
      { notice_type: 'friend_recall', user_id: 'friend-1', message_id: 'recall-1' },
      { notice_type: 'profile_like', operator_id: 'friend-1', operator_nick: '成员甲', times: 2 },
      {
        notice_type: 'group_increase',
        sub_type: 'invite',
        group_id: 'group-events',
        user_id: 'member-1',
        operator_id: 'inviter-1',
      },
      {
        notice_type: 'group_decrease',
        sub_type: 'kick',
        group_id: 'group-events',
        user_id: 'member-2',
        operator_id: 'admin-1',
      },
      {
        notice_type: 'group_ban',
        sub_type: 'ban',
        group_id: 'group-events',
        user_id: 'member-3',
        operator_id: 'admin-1',
        duration: '30',
      },
      {
        notice_type: 'group_ban',
        sub_type: 'lift_ban',
        group_id: 'group-events',
        user_id: 'member-3',
        operator_id: 'admin-1',
        duration: 0,
      },
      { notice_type: 'group_admin', sub_type: 'set', group_id: 'group-events', user_id: 'member-4' },
      { notice_type: 'group_admin', sub_type: 'unset', group_id: 'group-events', user_id: 'member-4' },
      {
        notice_type: 'group_card',
        group_id: 'group-events',
        user_id: 'member-4',
        card_old: '旧名片',
        card_new: '新名片',
      },
      { notice_type: 'notify', sub_type: 'title', group_id: 'group-events', user_id: 'member-5', title: '活跃成员' },
      {
        notice_type: 'notify',
        sub_type: 'group_name',
        group_id: 'group-events',
        user_id: 'admin-1',
        name_new: '新频道名',
      },
      {
        notice_type: 'group_upload',
        group_id: 'group-events',
        user_id: 'member-6',
        file: { id: 'file-1', busid: 2, name: '附件.bin', size: 1536 },
      },
      {
        notice_type: 'essence',
        sub_type: 'add',
        group_id: 'group-events',
        user_id: 'member-6',
        operator_id: 'admin-1',
        message_id: 'essence-1',
      },
      {
        notice_type: 'essence',
        sub_type: 'remove',
        group_id: 'group-events',
        user_id: 'member-6',
        operator_id: 'admin-1',
        message_id: 'essence-2',
      },
      { notice_type: 'friend_add', user_id: 'friend-2' },
    ]
    for (const [index, notice] of notices.entries()) {
      socket.send(JSON.stringify({ time: 200 + index, post_type: 'notice', ...notice }))
    }
    socket.send(JSON.stringify({ post_type: 'notice', notice_type: 'unknown_fixture', group_id: 'ignored' }))
    socket.send(JSON.stringify({ post_type: 'notice', notice_type: 'friend_add' }))
    await waitFor(() => fake.events.length + fake.connectionEvents.length === notices.length)
    expect(fake.events.map(({ activityKey }) => activityKey)).toEqual(
      expect.arrayContaining([
        'message-recalled',
        'member-joined',
        'member-left',
        'member-muted',
        'member-unmuted',
        'member-admin-set',
        'member-admin-unset',
        'member-card-changed',
        'member-title-changed',
        'channel-name-changed',
        'file-uploaded',
        'essence-added',
        'essence-removed',
      ]),
    )
    expect(fake.connectionEvents.map(({ activityKey }) => activityKey)).toEqual(['profile-liked', 'friend-added'])
    expect(fake.channels.has('private:friend-2')).toBe(false)
    expect(renamed).toEqual(['新频道名'])
    const joinedEvent = fake.events.find(({ activityKey }) => activityKey === 'member-joined')
    expect(joinedEvent).toMatchObject({
      facts: {
        subType: 'invite',
      },
      parts: [
        { type: 'mention' },
        { type: 'text', text: ' 受 ' },
        { type: 'mention' },
        { type: 'text', text: ' 邀请加入了频道。' },
      ],
    })
    const joinedSubjectMemberId = joinedEvent?.facts?.['subjectMemberId']
    const joinedOperatorMemberId = joinedEvent?.facts?.['operatorMemberId']
    expect(typeof joinedSubjectMemberId).toBe('string')
    expect(typeof joinedOperatorMemberId).toBe('string')
    if (typeof joinedSubjectMemberId === 'string') expect(joinedSubjectMemberId).toMatch(/^mbr_/u)
    if (typeof joinedOperatorMemberId === 'string') expect(joinedOperatorMemberId).toMatch(/^mbr_/u)
    expect(fake.events.find(({ activityKey }) => activityKey === 'member-left')?.parts).toEqual([
      expect.objectContaining({ type: 'mention' }),
      { type: 'text', text: ' 将 ' },
      expect.objectContaining({ type: 'mention' }),
      { type: 'text', text: ' 移出了频道。' },
    ])
    expect(fake.events.find(({ activityKey }) => activityKey === 'member-card-changed')?.parts).toEqual([
      expect.objectContaining({ type: 'mention' }),
      { type: 'text', text: ' 将群名片从「旧名片」改为「新名片」。' },
    ])
    expect(fake.events.find(({ activityKey }) => activityKey === 'channel-name-changed')?.parts).toEqual([
      expect.objectContaining({ type: 'mention' }),
      { type: 'text', text: ' 将频道名称改为「新频道名」。' },
    ])
    expect(fake.events.find(({ activityKey }) => activityKey === 'file-uploaded')).toMatchObject({
      facts: { fileSize: 1536 },
      parts: [
        { type: 'mention' },
        { type: 'text', text: ' 上传了文件：' },
        { type: 'file', assetId: 'ast_TEST1', name: '附件.bin' },
      ],
      assetOccurrences: [{ partIndex: 2, assetId: 'ast_TEST1' }],
    })
    expect(protocol.requests.some(({ action }) => action === 'get_group_member_info')).toBe(true)
    await runtime.stop()
  })

  it('sends files as uploads carrying the bytes, so the protocol endpoint can run on another machine', async () => {
    let uploadsSupported = true
    const protocol = await protocolEndpoint((request) =>
      !uploadsSupported && String(request['action']).startsWith('upload_')
        ? { status: 'failed', retcode: 1404, message: 'unsupported' }
        : undefined,
    )
    const fake = createFakeContext()
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: {
        endpoint: protocol.endpoint,
        accessTokenCredentialRef: 'credential:onebot',
        capturePokeEvents: true,
        captureMessageReactionEvents: false,
      },
    })
    await runtime.start()
    await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
    const socket = [...protocol.server.clients][0]!
    socket.send(
      JSON.stringify({
        post_type: 'message',
        message_type: 'group',
        group_id: 'file-group',
        user_id: 'file-member',
        message_id: 'file-anchor',
        message: [{ type: 'text', data: { text: '发个文件' } }],
      }),
    )
    await waitFor(() => fake.events.length === 1)
    const channelId = [...fake.channels.values()][0]!
    const file = { type: 'file' as const, assetId: AssetIdSchema.parse('ast_REPORTFILE'), name: '周报/草稿.pdf' }

    expect(
      await runtime.planOutbound({
        parts: [{ type: 'text', text: '给你' }, file, { type: 'text', text: '看完说一声' }],
      }),
    ).toEqual([
      { parts: [{ type: 'text', text: '给你' }] },
      { parts: [file] },
      { parts: [{ type: 'text', text: '看完说一声' }] },
    ])

    // A voice message goes alone, so the text beside it is not dropped by the platform.
    const voice = { type: 'audio' as const, assetId: AssetIdSchema.parse('ast_VOICE') }
    const quote = { type: 'quote' as const, messageId: LogicalMessageIdSchema.parse('msg_QUOTED') }
    expect(await runtime.planOutbound({ parts: [{ type: 'text', text: '念给你听' }, voice] })).toEqual([
      { parts: [{ type: 'text', text: '念给你听' }] },
      { parts: [voice] },
    ])
    expect(await runtime.planOutbound({ parts: [quote, voice] })).toEqual([{ parts: [voice] }])
    expect(await runtime.planOutbound({ parts: [quote] })).toEqual([{ parts: [quote] }])
    Object.defineProperty(fake.context.messages, 'resolvePlatformMessageId', {
      value: () => Promise.resolve('file-anchor'),
    })
    await expect(
      runtime.deliver(
        {
          deliveryId: PhysicalDeliveryIdSchema.parse('phy_VOICE'),
          logicalMessageId: LogicalMessageIdSchema.parse('msg_VOICE'),
          connectionId: fake.context.connectionId,
          channelId,
          replyTo: LogicalMessageIdSchema.parse('msg_QUOTED'),
          parts: [voice],
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ status: 'sent' })
    expect(protocol.requests.findLast(({ action }) => action === 'send_group_msg')?.['params']).toMatchObject({
      message: [{ type: 'record', data: { file: 'base64://AQID' } }],
    })

    const delivery = {
      deliveryId: PhysicalDeliveryIdSchema.parse('phy_FILE'),
      logicalMessageId: LogicalMessageIdSchema.parse('msg_FILE'),
      connectionId: fake.context.connectionId,
      channelId,
      parts: [file],
    }
    await expect(runtime.deliver(delivery, new AbortController().signal)).resolves.toEqual({ status: 'sent' })
    expect(protocol.requests.find(({ action }) => action === 'upload_group_file')?.['params']).toEqual({
      group_id: 'file-group',
      file: 'base64://AQID',
      name: '周报_草稿.pdf',
    })

    uploadsSupported = false
    const unsupported = await runtime.deliver(delivery, new AbortController().signal)
    expect(unsupported).toMatchObject({ status: 'failed', failure: { kind: 'permanent' } })
    expect(JSON.stringify(unsupported)).toContain('不支持上传文件')

    Object.defineProperty(fake.context.assets, 'read', {
      value: () =>
        Promise.resolve({ bytes: new Uint8Array(), mediaType: 'application/pdf', byteSize: 65 * 1024 * 1024 }),
    })
    const tooLarge = await runtime.deliver(delivery, new AbortController().signal)
    expect(tooLarge).toMatchObject({ status: 'failed', failure: { kind: 'invalid' } })
    expect(JSON.stringify(tooLarge)).toContain('64 MB')
    await runtime.stop()
  })

  it.each(['audio', 'file'] as const)(
    'keeps quoted %s attached to its accompanying text without mixing or duplicating the reply',
    async (mediaType) => {
      const protocol = await protocolEndpoint()
      const fake = createFakeContext()
      Object.defineProperty(fake.context.messages, 'resolvePlatformMessageId', {
        value: () => Promise.resolve('quoted-media-anchor'),
      })
      const runtime = new OneBot11Runtime({
        context: fake.context,
        config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: false },
      })
      await runtime.start()
      await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
      const channelId = await fake.context.channels.ensure({
        platformChannelId: 'group:quoted-media-group',
        kind: 'group',
        observedAt: Date.now(),
      })
      const quote = { type: 'quote' as const, messageId: LogicalMessageIdSchema.parse('msg_QUOTEDMEDIA') }
      const media =
        mediaType === 'audio'
          ? { type: 'audio' as const, assetId: AssetIdSchema.parse('ast_QUOTEDVOICE') }
          : { type: 'file' as const, assetId: AssetIdSchema.parse('ast_QUOTEDFILE'), name: '示例.txt' }
      const text = { type: 'text' as const, text: '这段媒体的说明' }
      let sequence = 0
      try {
        for (const quoteFirst of [true, false]) {
          for (const replyTo of [undefined, quote.messageId]) {
            const parts = quoteFirst ? [quote, media, text] : [text, media, quote]
            const plans = await runtime.planOutbound({ parts })
            expect(plans.flatMap(({ parts }) => parts).filter(({ type }) => type !== 'quote')).toEqual(
              parts.filter(({ type }) => type !== 'quote'),
            )
            const previousRequests = protocol.requests.length
            for (const plan of plans) {
              await expect(
                runtime.deliver(
                  {
                    deliveryId: PhysicalDeliveryIdSchema.parse(`phy_QUOTEDMEDIA${++sequence}`),
                    logicalMessageId: LogicalMessageIdSchema.parse('msg_MEDIAEXPLANATION'),
                    connectionId: fake.context.connectionId,
                    channelId,
                    parts: plan.parts,
                    ...(replyTo === undefined ? {} : { replyTo }),
                  },
                  new AbortController().signal,
                ),
              ).resolves.toMatchObject({ status: 'sent' })
            }
            const textRequest = {
              action: 'send_group_msg',
              params: {
                group_id: 'quoted-media-group',
                message: [
                  { type: 'reply', data: { id: 'quoted-media-anchor' } },
                  { type: 'text', data: { text: text.text } },
                ],
              },
            }
            const mediaRequest =
              mediaType === 'audio'
                ? {
                    action: 'send_group_msg',
                    params: {
                      group_id: 'quoted-media-group',
                      message: [{ type: 'record', data: { file: 'base64://AQID' } }],
                    },
                  }
                : {
                    action: 'upload_group_file',
                    params: { group_id: 'quoted-media-group', file: 'base64://AQID', name: '示例.txt' },
                  }
            expect(protocol.requests.slice(previousRequests).map(({ action, params }) => ({ action, params }))).toEqual(
              quoteFirst ? [mediaRequest, textRequest] : [textRequest, mediaRequest],
            )
          }
        }
      } finally {
        await runtime.stop()
      }
    },
  )

  it('maps the typed platform actions onto OneBot calls, with message ids translated and endpoint variants tried', async () => {
    const protocol = await protocolEndpoint((request) =>
      request['action'] === 'set_group_sign' ? { status: 'failed', retcode: 1404, message: 'unsupported' } : undefined,
    )
    const fake = createFakeContext()
    Object.defineProperty(fake.context.messages, 'resolvePlatformMessageId', {
      value: (_channelId: string, logicalMessageId: string) =>
        Promise.resolve(logicalMessageId === 'msg_KNOWN' ? 'platform-known' : undefined),
    })
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: {
        endpoint: protocol.endpoint,
        accessTokenCredentialRef: 'credential:onebot',
        capturePokeEvents: true,
        captureMessageReactionEvents: false,
      },
    })
    await runtime.start()
    await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
    const socket = [...protocol.server.clients][0]!
    socket.send(
      JSON.stringify({
        post_type: 'message',
        message_type: 'group',
        group_id: 'action-group',
        user_id: 'action-member',
        message_id: 'action-anchor',
        message: [{ type: 'text', data: { text: '锚点' } }],
      }),
    )
    await waitFor(() => fake.events.length === 1)
    const channelId = [...fake.channels.values()][0]!
    const memberId = [...fake.members.values()][0]!
    const invoke = (action: string, args: Record<string, unknown>) =>
      runtime.interactions.invokePlatformAction!({
        channelId,
        action,
        args: z.record(z.string(), z.json()).parse(args),
        clientRequestId: `action-${action}`,
      })
    const params = (action: string) => protocol.requests.findLast((request) => request['action'] === action)?.['params']

    await expect(invoke('set_essence_message', { messageId: 'msg_KNOWN' })).resolves.toMatchObject({
      status: 'succeeded',
    })
    expect(params('set_essence_msg')).toEqual({ message_id: 'platform-known' })
    await expect(invoke('remove_essence_message', { messageId: 'msg_UNKNOWN' })).resolves.toMatchObject({
      status: 'failed',
    })
    await invoke('react_to_message', { messageId: 'msg_KNOWN', emojiId: '76' })
    expect(params('set_msg_emoji_like')).toEqual({ message_id: 'platform-known', emoji_id: '76', set: true })
    await invoke('send_forward_message', { nodes: [{ name: '记录员', text: '第一段' }, { text: '第二段' }] })
    expect(params('send_group_forward_msg')).toEqual({
      group_id: 'action-group',
      messages: [
        { type: 'node', data: { name: '记录员', uin: '91001', content: [{ type: 'text', data: { text: '第一段' } }] } },
        { type: 'node', data: { name: '消息', uin: '91001', content: [{ type: 'text', data: { text: '第二段' } }] } },
      ],
    })
    await expect(invoke('send_forward_message', { nodes: [] })).resolves.toMatchObject({ status: 'failed' })
    await invoke('send_group_notice', { content: '周六停服维护' })
    expect(params('_send_group_notice')).toEqual({ group_id: 'action-group', content: '周六停服维护' })
    await expect(invoke('group_sign_in', {})).resolves.toMatchObject({ status: 'succeeded' })
    expect(params('send_group_sign')).toEqual({ group_id: 'action-group' })
    await invoke('mute_all', { enable: true })
    expect(params('set_group_whole_ban')).toEqual({ group_id: 'action-group', enable: true })
    await invoke('set_group_name', { name: ' 新群名 ' })
    expect(params('set_group_name')).toEqual({ group_id: 'action-group', group_name: '新群名' })
    await invoke('set_member_title', { memberId, title: '记录员' })
    expect(params('set_group_special_title')).toEqual({
      group_id: 'action-group',
      user_id: 'action-member',
      special_title: '记录员',
      duration: -1,
    })
    await invoke('set_member_admin', { memberId, enable: false })
    expect(params('set_group_admin')).toEqual({ group_id: 'action-group', user_id: 'action-member', enable: false })
    await runtime.stop()
  })

  it('returns stable failures for invalid outbound targets, unsupported parts and interaction errors', async () => {
    const protocol = await protocolEndpoint((request) => {
      const action = request['action']
      if (action === 'set_msg_emoji_like') return { status: 'failed', retcode: 1404, message: 'unsupported' }
      if (action === 'send_poke') return { status: 'failed', retcode: 1408, message: 'rate limited' }
      if (action === 'delete_msg') return { status: 'failed', retcode: 1, wording: 'temporary failure' }
      return undefined
    })
    const fake = createFakeContext()
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: {
        endpoint: protocol.endpoint,
        accessTokenCredentialRef: 'credential:onebot',
        capturePokeEvents: true,
        captureMessageReactionEvents: true,
      },
    })
    await runtime.start()
    await expect(runtime.start()).rejects.toThrow('already started')
    await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))
    const missingChannelId = ChannelIdSchema.parse('chn_MISSING')
    const request = {
      deliveryId: PhysicalDeliveryIdSchema.parse('phy_FAILURE'),
      logicalMessageId: LogicalMessageIdSchema.parse('msg_FAILURE'),
      connectionId: fake.context.connectionId,
      channelId: missingChannelId,
      parts: [{ type: 'text' as const, text: '测试' }],
    }
    const aborted = new AbortController()
    aborted.abort()
    await expect(runtime.deliver(request, aborted.signal)).resolves.toMatchObject({ status: 'failed' })
    await expect(runtime.deliver(request, new AbortController().signal)).resolves.toMatchObject({
      status: 'failed',
      failure: { kind: 'invalid' },
    })
    await expect(runtime.testSend(missingChannelId)).rejects.toMatchObject({ kind: 'invalid', submitted: false })
    await expect(
      runtime.interactions.startProcessingFeedback!({
        leaseId: 'lease-missing',
        channelId: missingChannelId,
        platformMessageId: 'missing',
      }),
    ).resolves.toMatchObject({ status: 'unsupported' })

    const socket = [...protocol.server.clients][0]!
    socket.send(
      JSON.stringify({
        post_type: 'message',
        message_type: 'group',
        group_id: 'failure-group',
        user_id: 'failure-member',
        message_id: 'failure-anchor',
        message: [{ type: 'text', data: { text: '锚点' } }],
      }),
    )
    await waitFor(() => fake.events.length === 1)
    const channelId = [...fake.channels.values()][0]!
    const memberId = [...fake.members.values()][0]!
    await expect(
      runtime.interactions.startProcessingFeedback!({
        leaseId: 'lease-failure',
        channelId,
        platformMessageId: 'failure-anchor',
      }),
    ).resolves.toMatchObject({ status: 'unsupported' })
    await expect(
      runtime.interactions.finishProcessingFeedback!({
        leaseId: 'lease-failure',
        channelId,
        platformMessageId: 'failure-anchor',
        reason: 'error',
      }),
    ).resolves.toMatchObject({ status: 'unsupported' })
    await expect(
      runtime.interactions.retractOwnMessage!({
        channelId,
        platformMessageId: 'own-message',
        clientRequestId: 'retract-failure',
      }),
    ).resolves.toMatchObject({ status: 'failed' })
    await expect(
      runtime.interactions.nudgeMember!({ channelId, memberId, clientRequestId: 'nudge-failure' }),
    ).resolves.toMatchObject({ status: 'failed' })

    Object.defineProperty(fake.context.members, 'resolvePlatformUserId', { value: () => Promise.resolve(undefined) })
    await expect(
      runtime.interactions.nudgeMember!({ channelId, memberId, clientRequestId: 'nudge-missing-member' }),
    ).resolves.toMatchObject({ status: 'failed' })

    Object.defineProperty(fake.context.assets, 'read', {
      value: () => Promise.resolve({ bytes: new Uint8Array(), mediaType: 'image/png', byteSize: 21 * 1024 * 1024 }),
    })
    await expect(
      runtime.deliver(
        { ...request, channelId, parts: [{ type: 'image', assetId: AssetIdSchema.parse('ast_TOOLARGE') }] },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ status: 'failed', failure: { kind: 'invalid' } })
    await expect(
      runtime.deliver(
        {
          ...request,
          channelId,
          parts: [{ type: 'rich', adapterKey: 'fixture', kind: 'card', summary: '卡片' }],
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ status: 'failed', failure: { kind: 'invalid' } })
    await runtime.stop()
    await runtime.stop()
    await expect(
      runtime.interactions.retractOwnMessage!({
        channelId,
        platformMessageId: 'after-stop',
        clientRequestId: 'retract-after-stop',
      }),
    ).resolves.toMatchObject({ status: 'failed' })
  })

  it('invokes platform actions with parameter validation', async () => {
    const protocol = await protocolEndpoint()
    const fake = createFakeContext()
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: false },
      transport: { reconnectDelaysMs: [5] },
    })
    await runtime.start()
    await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))

    const socket = [...protocol.server.clients][0]!
    socket.send(
      JSON.stringify({
        post_type: 'message',
        message_type: 'group',
        group_id: '12001',
        user_id: '13001',
        message_id: 'test-anchor',
        message: [{ type: 'text', data: { text: 'test' } }],
      }),
    )
    await waitFor(() => fake.events.length === 1)
    const channelId = [...fake.channels.values()][0]!
    const memberId = [...fake.members.values()][0]!

    // Test like_member action
    await expect(
      runtime.interactions.invokePlatformAction!({
        channelId,
        action: 'like_member',
        args: { memberId, times: 5 },
        clientRequestId: 'like-1',
      }),
    ).resolves.toMatchObject({ status: 'succeeded' })

    // Test like_member with invalid times
    const invalidTimesResult = await runtime.interactions.invokePlatformAction!({
      channelId,
      action: 'like_member',
      args: { memberId, times: 15 },
      clientRequestId: 'like-invalid',
    })
    expect(invalidTimesResult.status).toBe('failed')
    if (invalidTimesResult.status !== 'succeeded') {
      expect((invalidTimesResult as { message?: string }).message).toContain('1-10')
    }

    // Test mute_member action
    await expect(
      runtime.interactions.invokePlatformAction!({
        channelId,
        action: 'mute_member',
        args: { memberId, seconds: 600 },
        clientRequestId: 'mute-1',
      }),
    ).resolves.toMatchObject({ status: 'succeeded' })

    // Test kick_member action
    await expect(
      runtime.interactions.invokePlatformAction!({
        channelId,
        action: 'kick_member',
        args: { memberId, rejectRejoin: true },
        clientRequestId: 'kick-1',
      }),
    ).resolves.toMatchObject({ status: 'succeeded' })

    // Test set_member_card action
    await expect(
      runtime.interactions.invokePlatformAction!({
        channelId,
        action: 'set_member_card',
        args: { memberId, card: '新名片' },
        clientRequestId: 'card-1',
      }),
    ).resolves.toMatchObject({ status: 'succeeded' })

    // Extensions name messages by logical id; a platform id is not accepted
    await expect(
      runtime.interactions.invokePlatformAction!({
        channelId,
        action: 'set_essence_message',
        args: { messageId: 'test-anchor' },
        clientRequestId: 'essence-1',
      }),
    ).resolves.toMatchObject({ status: 'failed' })

    // Test unknown action
    await expect(
      runtime.interactions.invokePlatformAction!({
        channelId,
        action: 'unknown_action',
        args: {},
        clientRequestId: 'unknown-1',
      }),
    ).resolves.toMatchObject({ status: 'unsupported' })

    // Test member resolution failure
    Object.defineProperty(fake.context.members, 'resolvePlatformUserId', {
      value: () => Promise.resolve(undefined),
    })
    const missingMemberResult = await runtime.interactions.invokePlatformAction!({
      channelId,
      action: 'like_member',
      args: { memberId, times: 1 },
      clientRequestId: 'like-missing-member',
    })
    expect(missingMemberResult.status).toBe('failed')
    if (missingMemberResult.status !== 'succeeded') {
      expect((missingMemberResult as { message?: string }).message).toContain('找不到')
    }

    await runtime.stop()
  })

  it('invokes raw API with blacklist and auto-fill group_id', async () => {
    const protocol = await protocolEndpoint()
    const fake = createFakeContext()
    const runtime = new OneBot11Runtime({
      context: fake.context,
      config: { endpoint: protocol.endpoint, capturePokeEvents: true, captureMessageReactionEvents: false },
      transport: { reconnectDelaysMs: [5] },
    })
    await runtime.start()
    await waitFor(() => fake.diagnostics.some(({ status }) => status === 'connected'))

    const socket = [...protocol.server.clients][0]!
    socket.send(
      JSON.stringify({
        post_type: 'message',
        message_type: 'group',
        group_id: '22001',
        user_id: '23001',
        message_id: 'raw-anchor',
        message: [{ type: 'text', data: { text: 'raw' } }],
      }),
    )
    await waitFor(() => fake.events.length === 1)
    const channelId = [...fake.channels.values()][0]!

    // Test raw API call with auto-filled group_id
    await expect(
      runtime.interactions.invokeRawApi!({
        channelId,
        api: 'send_msg',
        params: { message: 'hello' },
        clientRequestId: 'raw-1',
      }),
    ).resolves.toMatchObject({ status: 'succeeded' })

    // Verify group_id was auto-filled
    const sendMsgRequest = protocol.requests.find(({ action }) => action === 'send_msg')
    expect(sendMsgRequest).toBeDefined()
    expect(sendMsgRequest).toHaveProperty('params.group_id', '22001')

    // Test blacklisted API
    const blacklistResult = await runtime.interactions.invokeRawApi!({
      channelId,
      api: 'set_restart',
      params: {},
      clientRequestId: 'raw-blacklist',
    })
    expect(blacklistResult.status).toBe('failed')
    if (blacklistResult.status !== 'succeeded') {
      expect((blacklistResult as { message?: string }).message).toContain('禁止')
    }

    // Test another blacklisted API
    const blacklistResult2 = await runtime.interactions.invokeRawApi!({
      channelId,
      api: 'set_login_info',
      params: {},
      clientRequestId: 'raw-blacklist-2',
    })
    expect(blacklistResult2.status).toBe('failed')
    if (blacklistResult2.status !== 'succeeded') {
      expect((blacklistResult2 as { message?: string }).message).toContain('禁止')
    }

    // Test raw API with explicit group_id (should not be overridden)
    await expect(
      runtime.interactions.invokeRawApi!({
        channelId,
        api: 'send_msg',
        params: { message: 'test', group_id: '33001' },
        clientRequestId: 'raw-explicit-id',
      }),
    ).resolves.toMatchObject({ status: 'succeeded' })

    await runtime.stop()
  })
})

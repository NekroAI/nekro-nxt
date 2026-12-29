import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { assertObjectJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { createFakeLocalChannelConnection } from '@nekro-nxt/test-harness'
import { ChannelRuntime, type AgentSessionDriver } from '@nekro-nxt/channel-runtime'
import { AssetService, CoreService } from '@nekro-nxt/core'
import { AssetIdSchema, ChannelIdSchema, EpisodeIdSchema, LogicalMessageIdSchema } from '@nekro-nxt/contracts'
import { openMigratedCoreDatabase, SqliteCoreRepository } from '@nekro-nxt/storage-sqlite'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MODEL_ASSET_MAX_BYTES,
  assertChannelAssetAccess,
  assetCreateTool,
  assetInspectImagesTool,
  channelCommunicationTool,
  createChannelAsset,
  createChannelAssetFromWorkspace,
  normalizeChannelMessageParts,
} from '../src/index.ts'
import { NekroAssetAttachmentStore } from '../src/session-image-context.ts'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

const createFixture = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-channel-asset-'))
  directories.push(directory)
  const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
  const repository = new SqliteCoreRepository(database)
  let sequence = 0
  const core = new CoreService(repository, { now: () => 100, nextUlid: () => `A${++sequence}` })
  const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
  const currentChannel = core.createChannel({
    connectionId: connection.id,
    platformChannelId: 'current',
    kind: 'internal',
  })
  const otherChannel = core.createChannel({
    connectionId: connection.id,
    platformChannelId: 'other',
    kind: 'internal',
  })
  const assetService = new AssetService(repository, path.join(directory, 'assets'), {
    now: () => 200,
    nextUlid: () => `CONTENT${++sequence}`,
  })
  return { database, repository, core, connection, currentChannel, otherChannel, assetService }
}

const executeAssetCreate = async (
  fixture: Awaited<ReturnType<typeof createFixture>>,
  args: { readonly encoding: 'utf8' | 'base64'; readonly content: string },
) =>
  createChannelAsset({
    channelId: fixture.currentChannel.id,
    encoding: args.encoding,
    content: args.content,
    assets: fixture.repository,
    assetService: fixture.assetService,
    grantedAt: 300,
  })

describe('model-created channel Assets', () => {
  it('normalizes only the unambiguous text shorthand and keeps the MessagePart contract strict', () => {
    expect(normalizeChannelMessageParts([{ text: '你好' }])).toEqual([{ type: 'text', text: '你好' }])
    expect(normalizeChannelMessageParts([{ type: 'text', text: '已声明类型' }])).toEqual([
      { type: 'text', text: '已声明类型' },
    ])
    expect(() => normalizeChannelMessageParts([{ assetId: 'ast_MEDIAONLY' }])).toThrow('omits type')
    expect(() => normalizeChannelMessageParts([{ text: '含歧义字段', assetId: 'ast_AMBIGUOUS' }])).toThrow(
      'only the unambiguous',
    )
    expect(() => normalizeChannelMessageParts([{}])).toThrow('omits type')
  })

  it('advertises disjoint message shapes and strips only unused empty fields before DSH validation', async () => {
    const sent: unknown[] = []
    const tool = channelCommunicationTool(
      EpisodeIdSchema.parse('eps_SEND'),
      ChannelIdSchema.parse('chn_SEND'),
      { canAccessAsset: () => true },
      {
        sendMessage: ({ parts }) => {
          sent.push(parts)
          return Promise.resolve({
            status: 'sent' as const,
            receipts: [],
            logicalMessageId: LogicalMessageIdSchema.parse('msg_SENT'),
          })
        },
      },
    )
    const schema = tool.parameters
    assertObjectJsonSchema(schema)
    const validate = (part: unknown) => validateJsonSchemaValue(schema, { target: { type: 'current' }, parts: [part] })
    expect(validate({ text: '示例' })).toEqual([])
    expect(validate({ type: 'text', text: '示例', assetId: '' })).not.toEqual([])
    expect(validate({ type: 'image' })).not.toEqual([])
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Only the agent marker, call ID and signal are read.
    const exec = { agent: {}, callId: 'call', signal: new AbortController().signal } as unknown as Parameters<
      typeof tool.execute
    >[1]
    const send = (parts: unknown[]) => tool.execute({ target: { type: 'current' }, parts }, exec)
    await send([
      { type: 'text', text: '示例', memberId: '', assetId: null, alt: '', name: '', messageId: '' },
      { text: '简写', assetId: '' },
      { type: 'image', assetId: 'ast_SAMPLE', alt: '示例图', text: '', name: null },
      { type: 'mention', memberId: 'mbr_SAMPLE' },
      { type: 'file', assetId: 'ast_SAMPLE', name: '示例.txt' },
      { type: 'audio', assetId: 'ast_SAMPLE' },
      { type: 'quote', messageId: 'msg_SAMPLE' },
    ])
    expect(sent).toEqual([
      [
        { type: 'text', text: '示例' },
        { type: 'text', text: '简写' },
        { type: 'image', assetId: 'ast_SAMPLE', alt: '示例图' },
        { type: 'mention', memberId: 'mbr_SAMPLE' },
        { type: 'file', assetId: 'ast_SAMPLE', name: '示例.txt' },
        { type: 'audio', assetId: 'ast_SAMPLE' },
        { type: 'quote', messageId: 'msg_SAMPLE' },
      ],
    ])
    await expect(send([{ text: '示例' }, { type: 'text', text: '冲突', assetId: 'ast_SAMPLE' }])).rejects.toThrow(
      'parts[1] 按 text 处理，多了 assetId',
    )
    await expect(send([{ type: 'file', name: '示例.txt' }])).rejects.toThrow('缺少 assetId')
    await expect(send([{ text: '示例', unknown: '' }])).rejects.toThrow('多了 unknown')
    expect(sent).toHaveLength(1)
  })

  it('creates UTF-8 and base64 Assets, returns detected metadata, and grants only the current Channel', async () => {
    const fixture = await createFixture()
    try {
      const utf8Content = '生成的 UTF-8 内容：你好，频道。'
      const utf8 = await executeAssetCreate(fixture, { encoding: 'utf8', content: utf8Content })
      expect(utf8).toMatchObject({
        byteSize: new TextEncoder().encode(utf8Content).byteLength,
      })
      expect(utf8.assetId).toMatch(/^ast_/u)
      expect(utf8.mediaType).toEqual(expect.any(String))
      const utf8AssetId = AssetIdSchema.parse(utf8.assetId)
      expect(fixture.repository.canAccessAsset(utf8AssetId, fixture.currentChannel.id)).toBe(true)
      expect(fixture.repository.canAccessAsset(utf8AssetId, fixture.otherChannel.id)).toBe(false)
      expect(fixture.repository.listChannelEvents(fixture.currentChannel.id)).toHaveLength(0)

      const png = await executeAssetCreate(fixture, {
        encoding: 'base64',
        content: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZQAAAABJRU5ErkJggg==',
      })
      expect(png).toMatchObject({ byteSize: 67, mediaType: 'image/png' })
      const pngAssetId = AssetIdSchema.parse(png.assetId)
      expect(fixture.repository.canAccessAsset(pngAssetId, fixture.currentChannel.id)).toBe(true)
      expect(fixture.repository.canAccessAsset(pngAssetId, fixture.otherChannel.id)).toBe(false)
    } finally {
      fixture.database.close()
    }
  })

  it('rejects oversized UTF-8 and malformed or unsupported base64 input with explicit errors', async () => {
    const fixture = await createFixture()
    try {
      await expect(
        executeAssetCreate(fixture, { encoding: 'utf8', content: 'x'.repeat(MODEL_ASSET_MAX_BYTES + 1) }),
      ).rejects.toThrow(`asset_create UTF-8 content exceeds ${MODEL_ASSET_MAX_BYTES} bytes.`)
      await expect(executeAssetCreate(fixture, { encoding: 'base64', content: 'not valid base64!' })).rejects.toThrow(
        'asset_create base64 content is invalid',
      )
      await expect(
        createChannelAsset({
          channelId: fixture.currentChannel.id,
          encoding: 'hex',
          content: '00',
          assets: fixture.repository,
          assetService: fixture.assetService,
          grantedAt: 300,
        }),
      ).rejects.toThrow('encoding')
    } finally {
      fixture.database.close()
    }
  })

  it('rejects a file part when the Asset belongs to another Channel', async () => {
    const fixture = await createFixture()
    try {
      const created = await executeAssetCreate(fixture, { encoding: 'utf8', content: 'private current channel' })
      expect(() =>
        assertChannelAssetAccess(
          [{ type: 'file', assetId: AssetIdSchema.parse(created.assetId) }],
          fixture.otherChannel.id,
          fixture.repository,
        ),
      ).toThrow('current Channel')
    } finally {
      fixture.database.close()
    }
  })

  it('passes a created Asset through the authorized Channel Runtime path to the Adapter', async () => {
    const fixture = await createFixture()
    const agent = fixture.core.createAgent({
      displayName: '资源发送智能体',
      persona: '',
      model: { provider: 'test', model: 'test' },
    })
    const opened = fixture.core.appendInbound({
      connectionId: fixture.connection.id,
      channelId: fixture.currentChannel.id,
      adapterKey: 'fixture-alpha',
      kind: 'control',
      parts: [],
      platformTimestamp: 400,
      receivedAt: 400,
      dedupeKey: 'asset-test-open',
    }).event
    const episodeId = EpisodeIdSchema.parse('eps_ASSETDELIVERY')
    fixture.repository.createEpisode({
      id: episodeId,
      channelId: fixture.currentChannel.id,
      agentId: agent.definition.id,
      agentRevisionId: agent.revision.id,
      status: 'opening',
      openedAtEventId: opened.id,
      createdAt: 401,
    })
    fixture.repository.activateEpisode(episodeId, 'dsh-asset-test')

    const runtimeRef: { current?: ChannelRuntime } = {}
    const web = createFakeLocalChannelConnection(
      fixture.connection.id,
      () => {
        if (!runtimeRef.current) return Promise.reject(new Error('Channel Runtime is not ready.'))
        return Promise.reject(new Error('Inbound is not used by this test.'))
      },
      () => 500,
    )
    const adapterParts: unknown[] = []
    web.subscribe(({ request }) => {
      adapterParts.push(...request.parts)
    })
    let deliverySequence = 0
    const sessionDriver: AgentSessionDriver = {
      createSession: () => Promise.reject(new Error('not used')),
      applyCompatibleRevision: () => Promise.reject(new Error('not used')),
      sessionStatus: () => 'idle',
      findAdmissionMessage: () => undefined,
      createHandoffSummary: () => Promise.reject(new Error('not used')),
      cancelSession: () => Promise.reject(new Error('not used')),
      interruptTurn: () => Promise.reject(new Error('not used')),
      listPendingAdmissions: () => [],
      admit: () => Promise.reject(new Error('not used')),
      notifyConsoleOutbound: () => Promise.reject(new Error('not used')),
    }
    const runtime = new ChannelRuntime(fixture.core, fixture.repository, fixture.repository, sessionDriver, {
      now: () => 500,
      nextUlid: () => `DELIVERY${++deliverySequence}`,
      resolveAdapter: (connectionId) => (connectionId === fixture.connection.id ? web : undefined),
    })
    runtimeRef.current = runtime
    try {
      await web.start()
      const created = await executeAssetCreate(fixture, { encoding: 'utf8', content: 'file body' })
      const parts = [{ type: 'file' as const, assetId: created.assetId, name: 'generated.txt' }]
      assertChannelAssetAccess(parts, fixture.currentChannel.id, fixture.repository)
      const result = await runtime.sendMessage({
        episodeId,
        parts,
        sourceTurnId: 'call_asset_test',
        clientRequestId: 'asset-test-send',
      })
      expect(result).toMatchObject({ status: 'sent' })
      expect(adapterParts).toEqual([{ type: 'file', assetId: created.assetId, name: 'generated.txt' }])

      // The agent can withdraw only what it made here and has not sent.
      expect(fixture.repository.revokeUnusedAgentAsset(created.assetId, fixture.currentChannel.id)).toBe('in-use')
      const mistake = await executeAssetCreate(fixture, { encoding: 'utf8', content: 'wrong draft' })
      expect(fixture.repository.revokeUnusedAgentAsset(mistake.assetId, fixture.otherChannel.id)).toBe('not-granted')
      expect(fixture.repository.revokeUnusedAgentAsset(mistake.assetId, fixture.currentChannel.id)).toBe('revoked')
      expect(fixture.repository.canAccessAsset(mistake.assetId, fixture.currentChannel.id)).toBe(false)
      expect(fixture.repository.revokeUnusedAgentAsset(mistake.assetId, fixture.currentChannel.id)).toBe('not-granted')
    } finally {
      await web.stop()
      fixture.database.close()
    }
  })

  it('turns a file in the agent workspace into a channel Asset without the bytes passing through the model', async () => {
    const fixture = await createFixture()
    try {
      const outside = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-outside-'))
      directories.push(outside)
      const workspace = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-workspace-'))
      directories.push(workspace)
      await mkdir(path.join(workspace, 'out'))
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      )
      await writeFile(path.join(workspace, 'out', 'card.png'), png)
      await writeFile(path.join(outside, 'secret.txt'), '不能被读到')
      await symlink(path.join(outside, 'secret.txt'), path.join(workspace, 'escape.txt'))
      const create = (filePath: string) =>
        createChannelAssetFromWorkspace({
          channelId: fixture.currentChannel.id,
          workspace,
          path: filePath,
          assets: fixture.repository,
          assetService: fixture.assetService,
          grantedAt: 300,
        })

      const relative = await create('out/card.png')
      expect(relative).toMatchObject({ byteSize: png.byteLength, mediaType: 'image/png', name: 'card.png' })
      expect(fixture.repository.canAccessAsset(relative.assetId, fixture.currentChannel.id)).toBe(true)
      expect(fixture.repository.canAccessAsset(relative.assetId, fixture.otherChannel.id)).toBe(false)
      await expect(create(path.join(workspace, 'out', 'card.png'))).resolves.toMatchObject({ name: 'card.png' })

      await expect(create('../' + path.basename(outside) + '/secret.txt')).rejects.toThrow('工作区')
      await expect(create('../' + path.basename(outside) + '/missing.txt')).rejects.toThrow('工作区')
      await expect(create(path.join(outside, 'secret.txt'))).rejects.toThrow('工作区')
      await expect(create('escape.txt')).rejects.toThrow('工作区')
      await expect(create('out')).rejects.toThrow('不是文件')
      await expect(create('missing.png')).rejects.toThrow('找不到')
    } finally {
      fixture.database.close()
    }
  })

  it('creates sendable GIF Assets from path with empty content and encoding placeholders while rejecting conflicts', async () => {
    const fixture = await createFixture()
    try {
      const workspace = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-asset-tool-ws-'))
      const outside = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-asset-tool-out-'))
      directories.push(workspace, outside)
      const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
      await writeFile(path.join(workspace, 'sample.gif'), gif)
      await writeFile(path.join(outside, 'secret.gif'), gif)
      await symlink(path.join(outside, 'secret.gif'), path.join(workspace, 'escape.gif'))

      const tool = assetCreateTool(fixture.currentChannel.id, fixture.repository, fixture.assetService, {
        now: () => 300,
        workspace,
      })
      assertObjectJsonSchema(tool.parameters)
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Only agent/signal/callId are required by defineTool.
      const exec = {
        agent: {},
        callId: 'asset-create-call',
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof tool.execute>[1]

      const cases: readonly Record<string, unknown>[] = [
        { path: 'sample.gif' },
        { path: 'sample.gif', content: '', encoding: '' },
        { path: 'sample.gif', content: '', encoding: 'utf8' },
        { path: 'sample.gif', content: '', encoding: 'base64' },
        { path: 'sample.gif', content: null, encoding: null },
        { path: 'sample.gif', encoding: 'utf8' },
      ]
      let gifAssetId: ReturnType<typeof AssetIdSchema.parse> | undefined
      for (const args of cases) {
        const created = await tool.execute(args, exec)
        expect(created).toMatchObject({ byteSize: gif.byteLength, mediaType: 'image/gif', name: 'sample.gif' })
        const rawAssetId =
          typeof created === 'object' && created !== null && 'assetId' in created ? created.assetId : undefined
        gifAssetId = AssetIdSchema.parse(rawAssetId)
        expect(fixture.repository.canAccessAsset(gifAssetId, fixture.currentChannel.id)).toBe(true)
        expect(fixture.repository.canAccessAsset(gifAssetId, fixture.otherChannel.id)).toBe(false)
      }

      // The created GIF Asset passes channel communication authorization and stays denied on other channels.
      const sent: unknown[] = []
      const sendTool = channelCommunicationTool(
        EpisodeIdSchema.parse('eps_GIFSEND'),
        fixture.currentChannel.id,
        fixture.repository,
        {
          sendMessage: ({ parts }) => {
            sent.push(parts)
            return Promise.resolve({
              status: 'sent' as const,
              receipts: [],
              logicalMessageId: LogicalMessageIdSchema.parse('msg_GIFSENT'),
            })
          },
        },
      )
      await sendTool.execute(
        { target: { type: 'current' }, parts: [{ type: 'image', assetId: gifAssetId!, text: '' }] },
        exec,
      )
      expect(sent).toEqual([[{ type: 'image', assetId: gifAssetId }]])
      expect(() =>
        assertChannelAssetAccess(
          [{ type: 'image', assetId: gifAssetId! }],
          fixture.otherChannel.id,
          fixture.repository,
        ),
      ).toThrow('current Channel')

      // Content mode accepts an empty path placeholder.
      const textAsset = await tool.execute({ path: '', content: '文字正文', encoding: 'utf8' }, exec)
      expect(textAsset).toMatchObject({ byteSize: new TextEncoder().encode('文字正文').byteLength })
      await expect(tool.execute({ path: null, content: '空路径占位', encoding: 'utf8' }, exec)).resolves.toMatchObject({
        byteSize: new TextEncoder().encode('空路径占位').byteLength,
      })

      // Non-empty conflicts, invalid encodings, missing fields, unknown fields and workspace escapes are rejected.
      await expect(
        tool.execute({ path: 'sample.gif', content: '冲突内容', encoding: 'utf8' }, exec),
      ).rejects.toMatchObject({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
      await expect(tool.execute({ path: 'sample.gif', content: '   ' }, exec)).rejects.toMatchObject({
        name: 'ToolArgsError',
        code: 'INVALID_ARGS',
      })
      await expect(tool.execute({ path: 'sample.gif', content: '', encoding: 'hex' }, exec)).rejects.toMatchObject({
        name: 'ToolArgsError',
        code: 'INVALID_ARGS',
      })
      await expect(tool.execute({ path: '', content: '', encoding: '' }, exec)).rejects.toMatchObject({
        name: 'ToolArgsError',
        code: 'INVALID_ARGS',
      })
      await expect(tool.execute({}, exec)).rejects.toMatchObject({ name: 'ToolArgsError', code: 'INVALID_ARGS' })
      await expect(tool.execute({ content: '缺编码' }, exec)).rejects.toMatchObject({
        name: 'ToolArgsError',
        code: 'INVALID_ARGS',
      })
      await expect(tool.execute({ encoding: 'utf8' }, exec)).rejects.toMatchObject({
        name: 'ToolArgsError',
        code: 'INVALID_ARGS',
      })
      await expect(tool.execute({ path: 'sample.gif', extra: '' }, exec)).rejects.toMatchObject({
        name: 'ToolArgsError',
        code: 'INVALID_ARGS',
      })
      await expect(tool.execute({ path: 'escape.gif', content: '', encoding: '' }, exec)).rejects.toThrow('工作区')

      // Without a workspace, path is neither advertised nor accepted.
      const noWorkspaceTool = assetCreateTool(fixture.currentChannel.id, fixture.repository, fixture.assetService, {
        now: () => 300,
      })
      assertObjectJsonSchema(noWorkspaceTool.parameters)
      expect(Object.keys(noWorkspaceTool.parameters.properties ?? {})).not.toContain('path')
      await expect(noWorkspaceTool.execute({ path: 'sample.gif' }, exec)).rejects.toThrow('没有工作区')
      await expect(noWorkspaceTool.execute({ path: 'sample.gif', content: '', encoding: '' }, exec)).rejects.toThrow(
        '没有工作区',
      )
      await expect(
        noWorkspaceTool.execute({ path: '', content: '无工作区正文', encoding: 'utf8' }, exec),
      ).resolves.toMatchObject({
        byteSize: new TextEncoder().encode('无工作区正文').byteLength,
      })
    } finally {
      fixture.database.close()
    }
  })

  it('advertises disjoint inspection selectors and rejects conflicts or unauthorized path usage', async () => {
    const fixture = await createFixture()
    try {
      const root = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-inspect-schema-'))
      directories.push(root)
      const ctx = new Context()
      const attachments = new NekroAssetAttachmentStore(ctx, {
        assets: fixture.repository,
        assetService: fixture.assetService,
        requestImageRoot: path.join(root, 'request-images'),
      })
      const llm = new LlmRuntime(ctx)
      const withWorkspace = assetInspectImagesTool({
        channelId: fixture.currentChannel.id,
        assets: fixture.repository,
        assetService: fixture.assetService,
        workspace: root,
        attachments,
        llm,
        supportsImage: true,
        defaultDetail: 'low',
      })
      const withoutWorkspace = assetInspectImagesTool({
        channelId: fixture.currentChannel.id,
        assets: fixture.repository,
        assetService: fixture.assetService,
        attachments,
        llm,
        supportsImage: true,
        defaultDetail: 'low',
      })
      assertObjectJsonSchema(withWorkspace.parameters)
      assertObjectJsonSchema(withoutWorkspace.parameters)
      expect(validateJsonSchemaValue(withWorkspace.parameters, { images: [{ assetId: 'ast_SAMPLE' }] })).toEqual([])
      expect(validateJsonSchemaValue(withWorkspace.parameters, { images: [{ path: 'preview.png' }] })).toEqual([])
      expect(
        validateJsonSchemaValue(withWorkspace.parameters, {
          images: [{ assetId: 'ast_SAMPLE', path: 'preview.png' }],
        }),
      ).not.toEqual([])
      expect(validateJsonSchemaValue(withoutWorkspace.parameters, { images: [{ path: 'preview.png' }] })).not.toEqual(
        [],
      )

      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- Wrapper argument validation runs before exec.agent.
      const exec = { callId: 'inspect-call', signal: new AbortController().signal } as unknown as Parameters<
        typeof withWorkspace.execute
      >[1]
      await expect(
        withWorkspace.execute({ images: [{ assetId: 'ast_SAMPLE', path: 'preview.png' }] }, exec),
      ).rejects.toThrow('不能同时填写 assetId 和 path')
      await expect(withWorkspace.execute({ images: [{ assetId: '', path: '' }] }, exec)).rejects.toThrow(
        '缺少 assetId 或 path',
      )
      await expect(withWorkspace.execute({ images: [{ assetId: 'ast_SAMPLE', extra: '' }] }, exec)).rejects.toThrow(
        '多了未知字段 extra',
      )
      await expect(withoutWorkspace.execute({ images: [{ path: 'preview.png', assetId: '' }] }, exec)).rejects.toThrow(
        '没有工作区',
      )
      await expect(
        withoutWorkspace.execute({ images: [{ assetId: 'ast_SAMPLE', path: 'preview.png' }] }, exec),
      ).rejects.toThrow('没有工作区')
    } finally {
      fixture.database.close()
    }
  })
})

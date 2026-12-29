import { type Context } from '@deepseek-ai/cordis'
import {
  credentialRef,
  CredentialProvider,
  type CredentialInfo,
  type CredentialKey,
  type CredentialRecord,
  type CredentialRecordEntry,
  type CredentialRecordInfo,
  type CredentialRef,
  type ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'
import * as DeepSeekApiKey from '@deepseek-ai/dsh-llm-deepseek-api-key'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { AdmissionIdSchema, EpisodeIdSchema, LogicalMessageIdSchema } from '@nekro-nxt/contracts'
import { AssetService, CoreService } from '@nekro-nxt/core'
import { openMigratedCoreDatabase, SqliteCoreRepository } from '@nekro-nxt/storage-sqlite'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { DshHostRuntime } from '../src/index.ts'

const SYNTHETIC_OPENAI_CRED = credentialRef('SYNTHETIC_OPENAI_TEST_KEY')
const SYNTHETIC_DEEPSEEK_CRED = credentialRef('SYNTHETIC_DEEPSEEK_TEST_KEY')

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const SAMPLE_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')

class SyntheticCredentialProvider extends CredentialProvider {
  override async resolve(ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    await Promise.resolve()
    if (ref === SYNTHETIC_OPENAI_CRED) return { value: 'synthetic-openai-fixture', source: 'synthetic-test' }
    if (ref === SYNTHETIC_DEEPSEEK_CRED) return { value: 'synthetic-deepseek-fixture', source: 'synthetic-test' }
    return undefined
  }

  override async describe(ref: CredentialRef): Promise<CredentialInfo> {
    await Promise.resolve()
    const configured = ref === SYNTHETIC_OPENAI_CRED || ref === SYNTHETIC_DEEPSEEK_CRED
    return { configured, source: 'synthetic-test', writable: false }
  }

  override set(): Promise<void> {
    return Promise.reject(new Error('Synthetic credentials are read-only.'))
  }

  override unset(): Promise<void> {
    return Promise.reject(new Error('Synthetic credentials are read-only.'))
  }

  override async readRecord(): Promise<CredentialRecord | undefined> {
    await Promise.resolve()
    return undefined
  }

  override async describeRecord(): Promise<CredentialRecordInfo> {
    await Promise.resolve()
    return { configured: false, writable: false }
  }

  override async listRecords(): Promise<readonly CredentialRecordEntry[]> {
    await Promise.resolve()
    return []
  }

  override modifyRecord(
    key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined> {
    void key
    void mutate
    return Promise.reject(new Error('Synthetic credentials do not store grants.'))
  }

  override async deleteRecord(): Promise<void> {
    await Promise.resolve()
  }
}

const sseResponse = (events: readonly string[]): Response =>
  new Response(events.join('\n\n') + '\n\n', {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })

const openAiResponsesToolCallSse = (id: string, callId: string, name: string, args: unknown): Response => {
  const argsJson = JSON.stringify(args)
  const item = { type: 'function_call', id: `fc_${id}`, call_id: callId, name, arguments: argsJson }
  const event = (payload: Record<string, unknown>) =>
    `event: ${String(payload['type'])}\ndata: ${JSON.stringify(payload)}`
  return sseResponse([
    event({ type: 'response.created', response: { id: `resp_${id}`, status: 'in_progress', output: [] } }),
    event({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } }),
    event({ type: 'response.function_call_arguments.delta', output_index: 0, delta: argsJson }),
    event({ type: 'response.output_item.done', output_index: 0, item }),
    event({
      type: 'response.completed',
      response: {
        id: `resp_${id}`,
        status: 'completed',
        output: [item],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    }),
  ])
}

const openAiResponsesTextSse = (id: string, text: string): Response => {
  const item = {
    type: 'message',
    id: `msg_${id}`,
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  }
  const event = (payload: Record<string, unknown>) =>
    `event: ${String(payload['type'])}\ndata: ${JSON.stringify(payload)}`
  return sseResponse([
    event({ type: 'response.created', response: { id: `resp_${id}`, status: 'in_progress', output: [] } }),
    event({
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'message', id: `msg_${id}`, role: 'assistant', status: 'in_progress', content: [] },
    }),
    event({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text }),
    event({ type: 'response.output_item.done', output_index: 0, item }),
    event({
      type: 'response.completed',
      response: {
        id: `resp_${id}`,
        status: 'completed',
        output: [item],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    }),
  ])
}

const deepSeekToolCallSse = (id: string, name: string, input: unknown): Response => {
  const inputJson = JSON.stringify(input)
  const event = (type: string, payload: Record<string, unknown>) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}`
  return sseResponse([
    event('message_start', {
      message: {
        id: `msg_${id}`,
        type: 'message',
        role: 'assistant',
        model: 'deepseek-synthetic',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    }),
    event('content_block_start', {
      index: 0,
      content_block: { type: 'tool_use', id: `toolu_${id}`, name, input: {} },
    }),
    event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: inputJson } }),
    event('content_block_stop', { index: 0 }),
    event('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } }),
    event('message_stop', {}),
  ])
}

const deepSeekTextSse = (id: string, text: string): Response => {
  const event = (type: string, payload: Record<string, unknown>) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}`
  return sseResponse([
    event('message_start', {
      message: {
        id: `msg_${id}`,
        type: 'message',
        role: 'assistant',
        model: 'deepseek-synthetic',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    }),
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }),
    event('content_block_stop', { index: 0 }),
    event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }),
    event('message_stop', {}),
  ])
}

interface CapturedWireRequest {
  readonly url: string
  readonly body: Record<string, unknown>
}

const temporaryDirectories: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

const runWireScenario = async (input: {
  readonly providerKind: 'openai-responses' | 'deepseek'
  readonly supportsStrictMode?: boolean
  readonly codeRun: boolean
  readonly planStep: (stepIndex: number, body: Record<string, unknown>) => Response
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), `nekro-nxt-wire-${input.providerKind}-`))
  temporaryDirectories.push(directory)
  const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
  const repository = new SqliteCoreRepository(database)
  const assetService = new AssetService(repository, path.join(directory, 'assets'))
  let seq = 0
  const core = new CoreService(repository, { now: () => 1_700_000_000_000, nextUlid: () => `W${++seq}` })

  const provider = input.providerKind === 'openai-responses' ? 'openai-synthetic' : 'deepseek-official'
  const model = input.providerKind === 'openai-responses' ? 'gpt-synthetic' : 'deepseek-synthetic'
  const definition = core.createAgent({
    displayName: '线协议测试智能体',
    persona: '测试工具与图片能力。',
    model: { provider, model },
    capabilities: {
      fileTools: true,
      developmentShell: input.codeRun,
      codeRun: input.codeRun,
      scheduledTasks: true,
      subagents: true,
      dynamicCreation: true,
      webSearch: false,
      unrestrictedFileAccess: false,
    },
  })
  const workspace = path.join(directory, 'workspaces', definition.revision.agentId)
  await mkdir(workspace, { recursive: true })
  const previewPng = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#2d7' } })
    .png()
    .toBuffer()
  await writeFile(path.join(workspace, 'preview.png'), previewPng)
  await writeFile(path.join(workspace, 'sample.gif'), SAMPLE_GIF)

  const connection = core.createConnection({ adapterKey: 'fixture-wire', config: {} })
  const channel = core.createChannel({ connectionId: connection.id, platformChannelId: 'wire-chn', kind: 'internal' })
  const inbound = core.appendInbound({
    connectionId: connection.id,
    channelId: channel.id,
    adapterKey: 'fixture-wire',
    platformEventId: 'wire-evt-1',
    kind: 'message-created',
    parts: [{ type: 'text', text: '查看工作区图片并发送 sample.gif' }],
    platformTimestamp: 1_700_000_000_000,
    receivedAt: 1_700_000_000_000,
    dedupeKey: 'wire-evt-1',
  }).event

  const capturedRequests: CapturedWireRequest[] = []
  const uploadedFiles: string[] = []
  const sentMessages: unknown[] = []
  let llmStep = 0

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (rawUrl, init) => {
    await Promise.resolve()
    const url = typeof rawUrl === 'string' ? rawUrl : rawUrl instanceof URL ? rawUrl.toString() : rawUrl.url
    if (url.endsWith('/files')) {
      uploadedFiles.push(url)
      return new Response(
        JSON.stringify({
          id: `file_synthetic_${uploadedFiles.length}`,
          type: 'file',
          mime_type: 'image/png',
          size_bytes: 128,
          created_at: '2026-12-18T00:00:00Z',
          filename: `upload-${uploadedFiles.length}.png`,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    const rawBody = typeof init?.body === 'string' ? init.body : ''
    const parsed: unknown = JSON.parse(rawBody)
    const body = isRecord(parsed) ? parsed : {}
    capturedRequests.push({ url, body })
    return input.planStep(llmStep++, body)
  })

  const host = await DshHostRuntime.create({
    sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
    developmentWorkspaceRoot: path.join(directory, 'workspaces'),
    codeRunNode: () => ({}),
    communication: {
      sendMessage: (payload) => {
        sentMessages.push(payload)
        return Promise.resolve({
          status: 'sent' as const,
          receipts: [],
          logicalMessageId: LogicalMessageIdSchema.parse(`msg_OUT${sentMessages.length}`),
        })
      },
    },
    history: repository,
    assets: repository,
    assetService,
    resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
    configureLlm: async (context: Context) => {
      await context.plugin(SyntheticCredentialProvider)
      if (input.providerKind === 'openai-responses') {
        await context.plugin(LlmPiAi, {
          providers: {
            'openai-synthetic': {
              api: 'openai-responses',
              baseURL: 'http://127.0.0.1:1/v1',
              apiKeyEnv: SYNTHETIC_OPENAI_CRED,
              models: [
                {
                  id: 'gpt-synthetic',
                  name: 'Synthetic OpenAI Vision',
                  input: ['text', 'image'],
                  contextWindow: 128_000,
                  maxTokens: 4096,
                  ...(input.supportsStrictMode === undefined
                    ? {}
                    : { compat: { supportsStrictMode: input.supportsStrictMode } }),
                },
              ],
            },
          },
        })
      } else {
        await context.plugin(DeepSeekApiKey, {
          baseURL: 'http://127.0.0.1:1',
          apiKeyEnv: SYNTHETIC_DEEPSEEK_CRED,
          models: [
            {
              id: 'deepseek-synthetic',
              name: 'Synthetic DeepSeek Vision',
              inputModalities: ['text', 'image'],
              contextWindow: 128_000,
              maxTokens: 4096,
            },
          ],
        })
      }
    },
  })

  try {
    const episodeId = EpisodeIdSchema.parse('eps_WIRE')
    const sessionId = await host.createSession({
      episodeId,
      channelId: channel.id,
      agentId: definition.definition.id,
      agentRevisionId: definition.revision.id,
    })
    await host.admit({
      dshSessionId: sessionId,
      admissionId: AdmissionIdSchema.parse('adm_WIRE'),
      events: [inbound],
      mode: 'followup',
      replyRequired: true,
    })
    await host.whenIdle(sessionId)
    return { capturedRequests, uploadedFiles, sentMessages }
  } finally {
    await host.dispose()
    database.close()
  }
}

const findWireTool = (body: Record<string, unknown>, name: string): Record<string, unknown> | undefined => {
  const tools = body['tools']
  if (!Array.isArray(tools)) return undefined
  return tools.find((item): item is Record<string, unknown> => isRecord(item) && item['name'] === name)
}

const SentImageMessageSchema = z.object({
  parts: z.array(z.object({ type: z.literal('image'), assetId: z.string().regex(/^ast_/u) })),
})

const extractCreatedAssetId = (body: Record<string, unknown>): string | undefined => {
  const matches = [...JSON.stringify(body).matchAll(/ast_[0-9A-Za-z]+/gu)]
  return matches.at(-1)?.[0]
}

describe('provider wire JSON schemas and real execution (normal & PTC modes)', () => {
  it.each([false, true])(
    'captures OpenAI Responses wire JSON schemas (supportsStrictMode=%s) and executes R-907 + send_channel_message',
    async (supportsStrictMode) => {
      const { capturedRequests, sentMessages } = await runWireScenario({
        providerKind: 'openai-responses',
        supportsStrictMode,
        codeRun: false,
        planStep: (step, body) => {
          if (step === 0) {
            return openAiResponsesToolCallSse('1', 'call_1', 'read_image', { file_path: 'preview.png' })
          }
          if (step === 1) {
            return openAiResponsesToolCallSse('2', 'call_2', 'asset_inspect_images', {
              images: [{ path: 'preview.png', assetId: '', focus: '核对工作区图' }],
              question: '',
              detail: null,
            })
          }
          if (step === 2) {
            return openAiResponsesToolCallSse('3', 'call_3', 'asset_create', {
              path: 'sample.gif',
              encoding: 'utf8',
              content: '',
            })
          }
          if (step === 3) {
            const gifAssetId = extractCreatedAssetId(body)
            expect(gifAssetId).toBeDefined()
            return openAiResponsesToolCallSse('4', 'call_4', 'send_channel_message', {
              target: { type: 'current' },
              replyTo: '',
              clientRequestId: null,
              parts: [{ type: 'image', assetId: gifAssetId, text: '', alt: null }],
            })
          }
          return openAiResponsesTextSse('5', '已发送动图。')
        },
      })

      expect(capturedRequests.length).toBeGreaterThanOrEqual(5)
      expect(capturedRequests[0]!.url).toBe('http://127.0.0.1:1/v1/responses')

      const sendTool = findWireTool(capturedRequests[0]!.body, 'send_channel_message')!
      const inspectTool = findWireTool(capturedRequests[0]!.body, 'asset_inspect_images')!
      const createTool = findWireTool(capturedRequests[0]!.body, 'asset_create')!
      const readImageTool = findWireTool(capturedRequests[0]!.body, 'read_image')!
      const cordisDefineTool = findWireTool(capturedRequests[0]!.body, 'cordis_define')!

      expect(sendTool['type']).toBe('function')
      expect(supportsStrictMode ? sendTool['strict'] : Object.hasOwn(sendTool, 'strict')).toBe(false)
      const sendParams = z
        .object({
          type: z.literal('object'),
          required: z.array(z.string()),
          properties: z.object({
            parts: z.object({ type: z.literal('array'), items: z.object({ oneOf: z.array(z.unknown()) }) }),
          }),
        })
        .parse(sendTool['parameters'])
      expect(sendParams.required).toEqual(['target', 'parts'])
      expect(sendParams.properties.parts.items.oneOf.length).toBe(6)

      const inspectParams = z
        .object({
          type: z.literal('object'),
          required: z.array(z.string()),
          properties: z.object({
            images: z.object({ type: z.literal('array'), items: z.object({ oneOf: z.array(z.unknown()) }) }),
          }),
        })
        .parse(inspectTool['parameters'])
      expect(inspectParams.required).toEqual(['images'])
      expect(inspectParams.properties.images.items.oneOf.length).toBe(2)

      expect(createTool['parameters']).toMatchObject({
        type: 'object',
        properties: {
          path: { type: 'string' },
          encoding: { type: 'string', enum: ['utf8', 'base64'] },
          content: { type: 'string' },
        },
      })
      expect(readImageTool['parameters']).toMatchObject({
        type: 'object',
        required: ['file_path'],
      })
      const cordisParams = z
        .object({
          type: z.literal('object'),
          required: z.array(z.string()),
          properties: z.object({
            plugin: z.object({ oneOf: z.array(z.unknown()) }),
            code: z.object({ type: z.literal('object'), additionalProperties: z.literal(false) }),
          }),
        })
        .parse(cordisDefineTool['parameters'])
      expect(cordisParams.required).toEqual(['plugin', 'name', 'purpose', 'code'])
      expect(cordisParams.properties.plugin.oneOf.length).toBe(2)

      // Step 1 & 2 carry real `input_image` blocks back over OpenAI Responses wire format.
      expect(JSON.stringify(capturedRequests[1]!.body['input'])).toContain('"type":"input_image"')
      expect(JSON.stringify(capturedRequests[2]!.body['input'])).toContain('关注：核对工作区图')
      expect(sentMessages).toHaveLength(1)
      expect(SentImageMessageSchema.safeParse(sentMessages[0]).success).toBe(true)
    },
  )

  it('captures DeepSeek Messages wire JSON schemas and executes R-907 + send_channel_message', async () => {
    const { capturedRequests, sentMessages } = await runWireScenario({
      providerKind: 'deepseek',
      codeRun: false,
      planStep: (step, body) => {
        if (step === 0) {
          return deepSeekToolCallSse('1', 'read_image', { file_path: 'preview.png' })
        }
        if (step === 1) {
          return deepSeekToolCallSse('2', 'asset_inspect_images', {
            images: [{ path: 'preview.png', assetId: '', focus: '检查动图前预览' }],
            question: '',
            detail: null,
          })
        }
        if (step === 2) {
          return deepSeekToolCallSse('3', 'asset_create', {
            path: 'sample.gif',
            encoding: 'utf8',
            content: '',
          })
        }
        if (step === 3) {
          const gifAssetId = extractCreatedAssetId(body)
          expect(gifAssetId).toBeDefined()
          return deepSeekToolCallSse('4', 'send_channel_message', {
            target: { type: 'current' },
            replyTo: '',
            parts: [{ type: 'image', assetId: gifAssetId, text: '', alt: null }],
          })
        }
        return deepSeekTextSse('5', '已通过 DeepSeek 路径完成。')
      },
    })

    expect(capturedRequests.length).toBeGreaterThanOrEqual(5)
    expect(capturedRequests[0]!.url).toBe('http://127.0.0.1:1/v1/messages')

    const sendTool = findWireTool(capturedRequests[0]!.body, 'send_channel_message')!
    const inspectTool = findWireTool(capturedRequests[0]!.body, 'asset_inspect_images')!
    const createTool = findWireTool(capturedRequests[0]!.body, 'asset_create')!
    const readImageTool = findWireTool(capturedRequests[0]!.body, 'read_image')!

    const sendSchema = z
      .object({
        type: z.literal('object'),
        required: z.array(z.string()),
        properties: z.object({
          parts: z.object({ type: z.literal('array'), items: z.object({ oneOf: z.array(z.unknown()) }) }),
        }),
      })
      .parse(sendTool['input_schema'])
    expect(sendSchema.required).toEqual(['target', 'parts'])
    expect(sendSchema.properties.parts.items.oneOf.length).toBe(6)

    const inspectSchema = z
      .object({
        type: z.literal('object'),
        required: z.array(z.string()),
        properties: z.object({
          images: z.object({ type: z.literal('array'), items: z.object({ oneOf: z.array(z.unknown()) }) }),
        }),
      })
      .parse(inspectTool['input_schema'])
    expect(inspectSchema.required).toEqual(['images'])
    expect(inspectSchema.properties.images.items.oneOf.length).toBe(2)

    expect(createTool['input_schema']).toMatchObject({
      type: 'object',
      properties: {
        path: { type: 'string' },
        encoding: { type: 'string', enum: ['utf8', 'base64'] },
        content: { type: 'string' },
      },
    })
    expect(readImageTool['input_schema']).toMatchObject({
      type: 'object',
      required: ['file_path'],
    })

    // DeepSeek Messages wire request carries real image blocks back to the model.
    expect(JSON.stringify(capturedRequests[1]!.body['messages'])).toContain('"type":"image"')
    expect(sentMessages).toHaveLength(1)
    expect(SentImageMessageSchema.safeParse(sentMessages[0]).success).toBe(true)
  })

  it.each(['openai-responses', 'deepseek'] as const)(
    'verifies PTC orchestration mode type visibility and real run_code execution over %s',
    async (providerKind) => {
      const program = `
const readResult = await tools.read_image({ file_path: 'preview.png' })
const previewResult = await tools.asset_inspect_images({
  images: [{ path: 'preview.png', assetId: '', focus: 'PTC预览' }],
  question: '',
  detail: null,
})
let conflictMessage = ''
try {
  await tools.asset_create({ path: 'sample.gif', content: 'conflict', encoding: 'utf8' })
} catch (error) {
  conflictMessage = error instanceof ToolCallError ? error.toolName + ':' + error.message : String(error)
}
const created = await tools.asset_create({ path: 'sample.gif', encoding: 'utf8', content: '' })
await tools.send_channel_message({
  target: { type: 'current' },
  replyTo: '',
  parts: [{ type: 'image', assetId: created.assetId, text: '', alt: null }],
})
return { readPath: readResult.path, previewMode: previewResult.mode, mediaType: created.mediaType, conflictMessage }
`
      const { capturedRequests, sentMessages } = await runWireScenario({
        providerKind,
        codeRun: true,
        planStep: (step) => {
          if (step === 0) {
            return providerKind === 'openai-responses'
              ? openAiResponsesToolCallSse('ptc1', 'call_ptc_1', 'run_code', {
                  description: '预览工作区图片并发送GIF',
                  code: program,
                })
              : deepSeekToolCallSse('ptc1', 'run_code', {
                  description: '预览工作区图片并发送GIF',
                  code: program,
                })
          }
          return providerKind === 'openai-responses'
            ? openAiResponsesTextSse('ptc2', 'PTC 执行完成。')
            : deepSeekTextSse('ptc2', 'PTC 执行完成。')
        },
      })

      expect(capturedRequests.length).toBeGreaterThanOrEqual(2)
      const firstTools = z.array(z.object({ name: z.string() }).passthrough()).parse(capturedRequests[0]!.body['tools'])
      expect(firstTools.map((tool) => tool.name)).toEqual(['run_code'])

      // Inspect the TypeScript SDK text sent to the model (`tools:sdk` in system/developer instructions).
      const promptText =
        providerKind === 'openai-responses'
          ? z
              .array(z.object({ role: z.string().optional(), content: z.unknown() }).passthrough())
              .parse(capturedRequests[0]!.body['input'])
              .filter((item) => item.role === 'system' || item.role === 'developer')
              .map((item) => (typeof item.content === 'string' ? item.content : ''))
              .join('\n')
          : typeof capturedRequests[0]!.body['system'] === 'string'
            ? capturedRequests[0]!.body['system']
            : ''
      expect(promptText).toContain('interface ToolArgsMap')
      expect(promptText).not.toContain(': unknown;')
      expect(promptText).toContain('read_image:')
      expect(promptText).toContain('asset_inspect_images:')
      expect(promptText).toContain('asset_create:')
      expect(promptText).toContain('send_channel_message:')
      expect(promptText).toContain('type?: "text";')
      expect(promptText).toContain('assetId: string;')
      expect(promptText).toContain('path: string;')

      // Second request receives run_code output (including caught ToolCallError and GIF mediaType) + attached image blocks.
      const secondWire = JSON.stringify(
        providerKind === 'openai-responses'
          ? capturedRequests[1]!.body['input']
          : capturedRequests[1]!.body['messages'],
      )
      expect(secondWire).toContain('image/gif')
      expect(secondWire).toContain('asset_create:')
      expect(secondWire).toContain('已有文件只传 path')
      expect(secondWire).toContain(providerKind === 'openai-responses' ? 'input_image' : '"type":"image"')

      expect(sentMessages).toHaveLength(1)
      expect(SentImageMessageSchema.safeParse(sentMessages[0]).success).toBe(true)
    },
  )
})

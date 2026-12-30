import { unusedNxtBackends } from './fixtures/unused-nxt-backends.js'
import { extensionVerification } from './fixtures/extension-verification.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { preflightNekroNxtDynamicSource } from '../src/dynamic-authoring-runtime.js'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { getOrCreateAnonymousUserId } from '@deepseek-ai/dsh-anonymous-user-id'
import {
  DeepSeekAdapter,
  DeepSeekFileStore,
  DeepSeekUploadIndex,
  resolveAdapterOptions,
} from '@deepseek-ai/dsh-llm-deepseek'
import { Context } from '@deepseek-ai/cordis'
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import { createFakeLocalChannelConnection } from '@nekro-nxt/test-harness'
import { ChannelRuntime } from '@nekro-nxt/channel-runtime'
import { AssetService, CoreService, type AssetRecord } from '@nekro-nxt/core'
import {
  AdmissionIdSchema,
  AssetIdSchema,
  EpisodeHandoffIdSchema,
  EpisodeIdSchema,
  LogicalMessageIdSchema,
  promptDocumentFromText,
} from '@nekro-nxt/contracts'
import {
  AuthoringArtifactStore,
  DynamicAuthoringService,
  ExtensionLifecycleCoordinator,
  ExtensionBuilder,
  ExtensionService,
  ExtensionSourceStore,
} from '@nekro-nxt/extension-runtime'
import { NEKRO_NXT_EXTENSION_AUTHORING_REFERENCE } from '@nekro-nxt/extension-sdk'
import { admissions, openMigratedCoreDatabase, SqliteCoreRepository } from '@nekro-nxt/storage-sqlite'
import { access, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  ASSET_READ_TEXT_HARD_MAX_BYTES,
  assertHostDshPackageVersions,
  ChannelExtensionRuntimeHost,
  DshHostRuntime,
  readChannelAssetText,
} from '../src/index.ts'
import { projectChannelRuntime } from '../src/channel-runtime-projection.ts'
import { ChannelPrompts } from '../src/channel-prompts.ts'

const systemText = (options: GenerateOptions | undefined): string =>
  options?.messages
    .filter((message) => message.role === 'system')
    .flatMap((message) => message.content)
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n') ?? ''

const temporaryDirectories: string[] = []

const DeepSeekWireRequestSchema = z.object({
  messages: z.array(z.object({ role: z.string(), content: z.unknown().optional() })),
})

const isDeepSeekWireImagePart = (part: unknown): boolean => {
  if (typeof part !== 'object' || part === null || !('type' in part)) return false
  return part.type === 'image'
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

class ScriptedCommunicationModel extends LlmAdapter {
  calls: GenerateOptions[] = []

  constructor(readonly supportsImage = false) {
    super()
  }

  override providerInfo(provider: string) {
    return { id: provider, name: 'Deterministic communication model' }
  }

  override listModels(provider: string) {
    return Promise.resolve([
      {
        provider,
        id: 'chat-model',
        name: 'Chat model',
        inputModalities: this.supportsImage ? (['text', 'image'] as const) : (['text'] as const),
      },
    ])
  }

  override resolveModel(provider: string, model: string) {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      inputModalities: this.supportsImage ? (['text', 'image'] as const) : (['text'] as const),
      context: { contextWindow: 128_000 },
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    this.calls.push(options)
    if (options.purpose === 'compaction') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '保留频道任务、图片引用和最近结论。' }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'text', text: '保留频道任务、图片引用和最近结论。' },
      }
      yield { type: 'usage', usage: { inputTokens: 64, outputTokens: 12 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (systemText(options).startsWith('你在给一个群聊智能体写压缩记录')) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '用户希望继续当前频道任务，并保持简洁准确。' }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'text', text: '用户希望继续当前频道任务，并保持简洁准确。' },
      }
      yield { type: 'usage', usage: { inputTokens: 64, outputTokens: 12 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    const hasToolResult = options.messages.some((message) => message.role === 'tool')
    if (!hasToolResult) {
      const contextCallId = ToolCallId('scripted-channel-context')
      const contextToolCall = {
        type: 'tool-call' as const,
        id: contextCallId,
        name: 'nekro_nxt_channel_context',
        arguments: '{}',
      }
      const sendCallId = ToolCallId('scripted-send-message')
      const sendToolCall = {
        type: 'tool-call' as const,
        id: sendCallId,
        name: 'send_channel_message',
        arguments: JSON.stringify({
          target: { type: 'current' },
          parts: [{ text: '这是通信工具确认发送的回复。' }],
        }),
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: '这段模型原始文字只能留在运行轨迹。' }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'text', text: '这段模型原始文字只能留在运行轨迹。' },
      }
      yield { type: 'block-start', index: 1, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index: 1,
        id: contextCallId,
        name: 'nekro_nxt_channel_context',
        argumentsDelta: contextToolCall.arguments,
      }
      yield { type: 'block-end', index: 1, block: contextToolCall }
      yield { type: 'block-start', index: 2, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index: 2,
        id: sendCallId,
        name: 'send_channel_message',
        argumentsDelta: sendToolCall.arguments,
      }
      yield { type: 'block-end', index: 2, block: sendToolCall }
      yield { type: 'usage', usage: { inputTokens: 32, outputTokens: 24 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }

    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '工具完成后的原始结束文字也不会发送。' }
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'text', text: '工具完成后的原始结束文字也不会发送。' },
    }
    yield { type: 'usage', usage: { inputTokens: 48, outputTokens: 8 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class ToolSchemaProbeModel extends ScriptedCommunicationModel {
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    this.calls.push(options)
    const text = '工具 schema 回归探针。'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 8, outputTokens: 4 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class ReplyGuardThenSendModel extends ScriptedCommunicationModel {
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    this.calls.push(options)
    const hasGuardReminder = options.messages.some(
      (message) => message.source?.kind === 'nekro-nxt-channel-reply-guard',
    )
    const hasSendResult = options.messages.some(
      (message) => message.role === 'tool' && message.toolCallId === ToolCallId('guard-recovery-send'),
    )
    if (hasGuardReminder && !hasSendResult) {
      const callId = ToolCallId('guard-recovery-send')
      const toolCall = {
        type: 'tool-call' as const,
        id: callId,
        name: 'send_channel_message',
        arguments: JSON.stringify({ target: { type: 'current' }, parts: [{ text: '守卫提醒后的真实回复。' }] }),
      }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: callId,
        name: toolCall.name,
        argumentsDelta: toolCall.arguments,
      }
      yield { type: 'block-end', index: 0, block: toolCall }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = hasSendResult ? '发送后的内部结束文字。' : '第一次只输出普通模型文字。'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class ReplyGuardNeverSendModel extends ScriptedCommunicationModel {
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    this.calls.push(options)
    const text = `第 ${this.calls.length} 次仍只输出普通模型文字。`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class FinishChannelTurnModel extends ScriptedCommunicationModel {
  constructor(
    private readonly invalidFirst = false,
    private readonly sendUnknownFirst = false,
    private readonly finishOutcome = 'no-response-needed',
  ) {
    super()
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    this.calls.push(options)
    const hasResult = (callId: string): boolean =>
      options.messages.some((message) => message.role === 'tool' && String(message.toolCallId) === callId)
    let callId: ReturnType<typeof ToolCallId>
    let name: string
    let argumentsText: string
    if (this.sendUnknownFirst && !hasResult('finish-unknown-send')) {
      callId = ToolCallId('finish-unknown-send')
      name = 'send_channel_message'
      argumentsText = JSON.stringify({ target: { type: 'current' }, parts: [{ text: '投递状态未知。' }] })
    } else if (this.invalidFirst && !hasResult('finish-invalid')) {
      callId = ToolCallId('finish-invalid')
      name = 'finish_channel_turn'
      argumentsText = JSON.stringify({ outcome: 'no-response-needed', reason: '   ' })
    } else {
      callId = ToolCallId('finish-valid')
      name = 'finish_channel_turn'
      argumentsText = JSON.stringify({ outcome: this.finishOutcome, reason: '测试场景明确保持静默。' })
    }
    const toolCall = { type: 'tool-call' as const, id: callId, name, arguments: argumentsText }
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: argumentsText }
    yield { type: 'block-end', index: 0, block: toolCall }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

/** Claims the turn as answered before sending anything, then sends once the claim is refused. */
class ClaimedReplyModel extends ScriptedCommunicationModel {
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    this.calls.push(options)
    const hasResult = (callId: string): boolean =>
      options.messages.some((message) => message.role === 'tool' && String(message.toolCallId) === callId)
    const [callId, name, argumentsText] = !hasResult('claim-early')
      ? [
          ToolCallId('claim-early'),
          'finish_channel_turn',
          JSON.stringify({ outcome: 'response-complete', reason: '已经回答了。' }),
        ]
      : !hasResult('claim-send')
        ? [
            ToolCallId('claim-send'),
            'send_channel_message',
            JSON.stringify({ target: { type: 'current' }, parts: [{ text: '真正发出的回复。' }] }),
          ]
        : [
            ToolCallId('claim-done'),
            'finish_channel_turn',
            JSON.stringify({ outcome: 'response-complete', reason: '已经回复。' }),
          ]
    const toolCall = { type: 'tool-call' as const, id: callId, name, arguments: argumentsText }
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: argumentsText }
    yield { type: 'block-end', index: 0, block: toolCall }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

class LateRequiredAdmissionModel extends ScriptedCommunicationModel {
  readonly plainStepStarted: Promise<void>
  private resolvePlainStepStarted!: () => void
  private readonly releasePlainStep: Promise<void>
  private resolveReleasePlainStep!: () => void

  constructor() {
    super()
    this.plainStepStarted = new Promise<void>((resolve) => {
      this.resolvePlainStepStarted = resolve
    })
    this.releasePlainStep = new Promise<void>((resolve) => {
      this.resolveReleasePlainStep = resolve
    })
  }

  continuePlainStep(): void {
    this.resolveReleasePlainStep()
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options)
    const hasResult = (callId: string): boolean =>
      options.messages.some((message) => message.role === 'tool' && String(message.toolCallId) === callId)
    const hasGuard = options.messages.some((message) => message.source?.kind === 'nekro-nxt-channel-reply-guard')
    const send = (callIdText: string, text: string) => {
      const id = ToolCallId(callIdText)
      const argumentsText = JSON.stringify({ target: { type: 'current' }, parts: [{ text }] })
      return {
        id,
        argumentsText,
        toolCall: { type: 'tool-call' as const, id, name: 'send_channel_message', arguments: argumentsText },
      }
    }
    if (!hasResult('late-opening')) {
      const call = send('late-opening', '先回应第一条请求。')
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: call.id,
        name: call.toolCall.name,
        argumentsDelta: call.argumentsText,
      }
      yield { type: 'block-end', index: 0, block: call.toolCall }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (hasGuard && !hasResult('late-final')) {
      const call = send('late-final', '回应后来注入的新请求。')
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: call.id,
        name: call.toolCall.name,
        argumentsDelta: call.argumentsText,
      }
      yield { type: 'block-end', index: 0, block: call.toolCall }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (!hasResult('late-final')) {
      this.resolvePlainStepStarted()
      await this.releasePlainStep
    }
    const text = hasResult('late-final') ? '最终发送后的内部文字。' : '我正在说话，但这仍只是普通内部文本。'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class MultiStageCommunicationModel extends ScriptedCommunicationModel {
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    this.calls.push(options)
    const hasResult = (callId: string): boolean =>
      options.messages.some((message) => message.role === 'tool' && String(message.toolCallId) === callId)
    let callId: ReturnType<typeof ToolCallId> | undefined
    let name = ''
    let argumentsText = ''
    if (!hasResult('multi-stage-opening')) {
      callId = ToolCallId('multi-stage-opening')
      name = 'send_channel_message'
      argumentsText = JSON.stringify({ target: { type: 'current' }, parts: [{ text: '我已经开始处理。' }] })
    } else if (!hasResult('multi-stage-context')) {
      callId = ToolCallId('multi-stage-context')
      name = 'nekro_nxt_channel_context'
      argumentsText = '{}'
    } else if (!hasResult('multi-stage-progress')) {
      callId = ToolCallId('multi-stage-progress')
      name = 'send_channel_message'
      argumentsText = JSON.stringify({ target: { type: 'current' }, parts: [{ text: '已经确认当前频道。' }] })
    } else if (!hasResult('multi-stage-final')) {
      callId = ToolCallId('multi-stage-final')
      name = 'send_channel_message'
      argumentsText = JSON.stringify({ target: { type: 'current' }, parts: [{ text: '处理完成。' }] })
    }
    if (callId !== undefined) {
      const toolCall = { type: 'tool-call' as const, id: callId, name, arguments: argumentsText }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: argumentsText }
      yield { type: 'block-end', index: 0, block: toolCall }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = '多阶段发送后的内部结束文字。'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class FinalOnlyCommunicationModel extends ScriptedCommunicationModel {
  constructor(
    private readonly callId: string,
    private readonly visibleText: string,
    private readonly expectedPersonaText: string,
  ) {
    super()
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    this.calls.push(options)
    if (!systemText(options).includes(this.expectedPersonaText)) {
      throw new Error(`Expected persona text was not present: ${this.expectedPersonaText}`)
    }
    const hasResult = options.messages.some(
      (message) => message.role === 'tool' && String(message.toolCallId) === this.callId,
    )
    if (!hasResult) {
      const callId = ToolCallId(this.callId)
      const argumentsText = JSON.stringify({
        target: { type: 'current' },
        parts: [{ text: this.visibleText }],
      })
      const toolCall = {
        type: 'tool-call' as const,
        id: callId,
        name: 'send_channel_message',
        arguments: argumentsText,
      }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: callId,
        name: toolCall.name,
        argumentsDelta: argumentsText,
      }
      yield { type: 'block-end', index: 0, block: toolCall }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = '最终结果发送后的内部结束文字。'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class TextAssetReadProbeModel extends ScriptedCommunicationModel {
  constructor(
    private readonly assetId: string,
    private readonly expectedSnippet: string,
  ) {
    super(false)
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    this.calls.push(options)
    const hasResult = (callId: string): boolean =>
      options.messages.some((message) => message.role === 'tool' && String(message.toolCallId) === callId)
    if (!hasResult('scripted-asset-read-text')) {
      const callId = ToolCallId('scripted-asset-read-text')
      const toolCall = {
        type: 'tool-call' as const,
        id: callId,
        name: 'asset_read_text',
        arguments: JSON.stringify({ assetId: this.assetId }),
      }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: callId,
        name: toolCall.name,
        argumentsDelta: toolCall.arguments,
      }
      yield { type: 'block-end', index: 0, block: toolCall }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (!hasResult('scripted-text-file-response')) {
      const toolResultText = JSON.stringify(options.messages)
      if (!toolResultText.includes(this.expectedSnippet)) {
        throw new Error(`asset_read_text result did not contain expected snippet: ${this.expectedSnippet}`)
      }
      const callId = ToolCallId('scripted-text-file-response')
      const toolCall = {
        type: 'tool-call' as const,
        id: callId,
        name: 'send_channel_message',
        arguments: JSON.stringify({
          target: { type: 'current' },
          parts: [{ text: `已读到文件正文：${this.expectedSnippet}` }],
        }),
      }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: callId,
        name: toolCall.name,
        argumentsDelta: toolCall.arguments,
      }
      yield { type: 'block-end', index: 0, block: toolCall }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = '文本文件读取后的内部结束文字。'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class ImageInspectionProbeModel extends ScriptedCommunicationModel {
  constructor(private readonly assetIds: readonly string[]) {
    super(true)
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    this.calls.push(options)
    const lastToolText =
      options.messages
        .filter((message) => message.role === 'tool')
        .at(-1)
        ?.content.filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n') ?? ''
    const createdGifId = /ast_[0-9A-Za-z]+/u.exec(lastToolText)?.[0]
    const call = [
      {
        name: 'asset_inspect_images',
        args: {
          images: [
            { assetId: this.assetIds[0], focus: '确认是否已驻留' },
            { assetId: this.assetIds[1], focus: '读取新图片' },
          ],
          question: '比较两张图片',
          detail: 'high',
        },
      },
      { name: 'read_image', args: { file_path: 'preview.png' } },
      {
        name: 'asset_inspect_images',
        args: {
          images: [
            { path: 'workspace-preview.png', assetId: '', focus: '检查工作区图' },
            { assetId: this.assetIds[1], path: null, focus: '' },
          ],
          question: '检查预览',
          detail: 'high',
        },
      },
      { name: 'asset_create', args: { path: 'sample.gif', encoding: 'utf8', content: '' } },
      ...(createdGifId === undefined
        ? []
        : [
            {
              name: 'send_channel_message',
              args: { target: { type: 'current' }, parts: [{ type: 'image', assetId: createdGifId, text: '' }] },
            },
          ]),
    ][this.calls.length - 1]
    if (call) {
      const callId = ToolCallId(`scripted-image-inspection-${this.calls.length}`)
      const toolCall = {
        type: 'tool-call' as const,
        id: callId,
        name: call.name,
        arguments: JSON.stringify(call.args),
      }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: callId,
        name: toolCall.name,
        argumentsDelta: toolCall.arguments,
      }
      yield { type: 'block-end', index: 0, block: toolCall }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '图片检查完成。' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '图片检查完成。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class ScriptedToolSequenceModel extends ScriptedCommunicationModel {
  constructor(
    private readonly steps: readonly { readonly name: string; readonly args: Record<string, unknown> }[],
    supportsImage = true,
  ) {
    super(supportsImage)
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    this.calls.push(options)
    const step = this.steps[this.calls.length - 1]
    if (step) {
      const callId = ToolCallId(`scripted-sequence-${this.calls.length}`)
      const toolCall = {
        type: 'tool-call' as const,
        id: callId,
        name: step.name,
        arguments: JSON.stringify(step.args),
      }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: callId,
        name: toolCall.name,
        argumentsDelta: toolCall.arguments,
      }
      yield { type: 'block-end', index: 0, block: toolCall }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = '序列执行结束。'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class TextInspectionProbeModel extends ScriptedCommunicationModel {
  constructor(private readonly assetId: string) {
    super(false)
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    this.calls.push(options)
    const inspect = this.calls.length % 2 === 1
    const toolCall = {
      type: 'tool-call' as const,
      id: ToolCallId(`scripted-delegated-${this.calls.length}`),
      name: inspect ? 'asset_inspect_images' : 'finish_channel_turn',
      arguments: JSON.stringify(
        inspect
          ? { images: [{ assetId: this.assetId, focus: '读取文字' }], question: '图片写了什么？' }
          : { outcome: 'no-response-needed', reason: '测试只检查图片结果。' },
      ),
    }
    yield { type: 'block-start', index: 0, blockType: 'tool-call' }
    yield {
      type: 'tool-call-delta',
      index: 0,
      id: toolCall.id,
      name: toolCall.name,
      argumentsDelta: toolCall.arguments,
    }
    yield { type: 'block-end', index: 0, block: toolCall }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
}

class AuxiliaryVisionEvidenceModel extends ScriptedCommunicationModel {
  constructor(
    private readonly assetId: string,
    private readonly outputs: readonly string[],
  ) {
    super(true)
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    this.calls.push(options)
    const evidence =
      this.outputs[this.calls.length - 1] ??
      JSON.stringify({
        answer: '图片中可见一个测试像素。',
        images: [
          {
            index: 0,
            assetId: this.assetId,
            focus: '读取文字',
            answer: '没有可辨认文字。',
            observations: ['可见单个像素图像'],
            uncertainty: ['分辨率过低'],
          },
        ],
        comparisons: [],
        uncertainty: ['无法从单像素判断更多内容'],
      })
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: evidence }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: evidence } }
    yield { type: 'usage', usage: { inputTokens: 20, outputTokens: 20 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class InvalidImageInspectionProbeModel extends ScriptedCommunicationModel {
  constructor(private readonly argumentSets: readonly unknown[]) {
    super(true)
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    await Promise.resolve()
    this.calls.push(options)
    if (this.calls.length % 2 === 1) {
      const invocation = Math.floor((this.calls.length - 1) / 2)
      const callId = ToolCallId(`invalid-image-inspection-${invocation}`)
      const toolCall = {
        type: 'tool-call' as const,
        id: callId,
        name: 'asset_inspect_images',
        arguments: JSON.stringify(this.argumentSets[invocation]),
      }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield {
        type: 'tool-call-delta',
        index: 0,
        id: callId,
        name: toolCall.name,
        argumentsDelta: toolCall.arguments,
      }
      yield { type: 'block-end', index: 0, block: toolCall }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '已收到确定性图片检查错误。' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '已收到确定性图片检查错误。' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('DSH Host and internal Channel vertical slice', () => {
  it('supports multi-stage sends, enforces two reply corrections, and projects protocol failure after a third miss', async () => {
    const runScenario = async (
      model: ScriptedCommunicationModel,
      suffix: string,
      persona = '回复频道消息。',
      deliveryState: 'sent' | 'partially-sent' | 'failed' | 'unknown' = 'sent',
    ) => {
      const directory = await mkdtemp(path.join(tmpdir(), `nekro-nxt-reply-guard-${suffix}-`))
      temporaryDirectories.push(directory)
      const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
      const repository = new SqliteCoreRepository(database)
      const assetService = new AssetService(repository, path.join(directory, 'assets'))
      let sequence = 0
      const core = new CoreService(repository, { now: () => 700, nextUlid: () => `G${++sequence}` })
      const definition = core.createAgent({
        displayName: '回复守卫测试智能体',
        persona,
        model: { provider: 'test-provider', model: 'chat-model' },
      })
      const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
      const channel = core.createChannel({
        connectionId: connection.id,
        platformChannelId: `reply-guard-${suffix}`,
        kind: 'internal',
      })
      const inbound = core.appendInbound({
        connectionId: connection.id,
        channelId: channel.id,
        adapterKey: 'fixture-alpha',
        platformEventId: `reply-guard-${suffix}`,
        kind: 'message-created',
        parts: [{ type: 'text', text: '请回复这条测试消息。' }],
        platformTimestamp: 700,
        receivedAt: 700,
        dedupeKey: `reply-guard:${suffix}`,
      }).event
      const sentParts: unknown[] = []
      const host = await DshHostRuntime.create({
        sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
        communication: {
          sendMessage: (input) => {
            sentParts.push(input.parts)
            return Promise.resolve({
              logicalMessageId: LogicalMessageIdSchema.parse(`msg_GUARD${suffix.toUpperCase()}`),
              status: deliveryState,
              receipts: [],
            })
          },
        },
        history: repository,
        assets: repository,
        assetService,
        resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
        configureLlm: (context) => {
          context.llm.registerAdapter(['test-provider'], model)
        },
      })
      const episodeId = EpisodeIdSchema.parse(`eps_GUARD${suffix.toUpperCase()}`)
      const sessionId = await host.createSession({
        episodeId,
        channelId: channel.id,
        agentId: definition.definition.id,
        agentRevisionId: definition.revision.id,
      })
      await host.admit({
        dshSessionId: sessionId,
        admissionId: AdmissionIdSchema.parse(`adm_GUARD${suffix.toUpperCase()}`),
        events: [inbound],
        mode: 'followup',
        replyRequired: true,
      })
      await host.whenIdle(sessionId)
      const events = host.sessionEvents(sessionId)
      const projection = projectChannelRuntime({
        channelId: channel.id,
        agentId: definition.definition.id,
        episodeId,
        sessionStatus: host.sessionStatus(sessionId),
        pendingInjectCount: 0,
        events: host.normalizedSessionEvents(sessionId),
      })
      return {
        assetService,
        channel,
        database,
        definition,
        directory,
        episodeId,
        events,
        host,
        projection,
        repository,
        sentParts,
        sessionId,
      }
    }

    const recovered = await runScenario(new ReplyGuardThenSendModel(), 'RECOVERED')
    try {
      expect(recovered.sentParts).toEqual([[{ type: 'text', text: '守卫提醒后的真实回复。' }]])
      expect(
        recovered.events.filter(
          (event) => event.type === 'user/message' && event.data.source.kind === 'nekro-nxt-channel-reply-guard',
        ),
      ).toHaveLength(1)
      expect(recovered.projection.turns[0]).toMatchObject({ state: 'completed', producedReply: true })
      expect(JSON.stringify(recovered.events)).toContain('发送后的内部结束文字。')
      expect(JSON.stringify(recovered.events)).toContain('刚才写的文字大家看不到')
      expect(JSON.stringify(recovered.events)).not.toContain('replyRequired')
    } finally {
      await recovered.host.dispose()
      recovered.database.close()
    }

    const multiStage = await runScenario(new MultiStageCommunicationModel(), 'MULTISTAGE')
    try {
      expect(multiStage.sentParts).toEqual([
        [{ type: 'text', text: '我已经开始处理。' }],
        [{ type: 'text', text: '已经确认当前频道。' }],
        [{ type: 'text', text: '处理完成。' }],
      ])
      expect(
        multiStage.events.filter(
          (event) => event.type === 'user/message' && event.data.source.kind === 'nekro-nxt-channel-reply-guard',
        ),
      ).toHaveLength(0)
      expect(multiStage.projection.turns[0]).toMatchObject({ state: 'completed', producedReply: true })
      expect(JSON.stringify(multiStage.events)).toContain('多阶段发送后的内部结束文字。')
    } finally {
      await multiStage.host.dispose()
      multiStage.database.close()
    }

    const quiet = await runScenario(
      new FinalOnlyCommunicationModel('quiet-final', '安静执行后的最终结果。', '只发送最终结果'),
      'QUIET',
      '只发送最终结果，不发送开场确认或过程消息。',
    )
    try {
      expect(quiet.sentParts).toEqual([[{ type: 'text', text: '安静执行后的最终结果。' }]])
      expect(
        quiet.events.filter(
          (event) => event.type === 'user/message' && event.data.source.kind === 'nekro-nxt-channel-reply-guard',
        ),
      ).toHaveLength(0)
      expect(quiet.projection.turns).toHaveLength(1)
      expect(quiet.projection.turns[0]).toMatchObject({ state: 'completed', producedReply: true })
    } finally {
      await quiet.host.dispose()
      quiet.database.close()
    }

    const quick = await runScenario(
      new FinalOnlyCommunicationModel('quick-final', '快速任务的直接结果。', '直接给出结果'),
      'QUICK',
      '这是快速任务，直接给出结果，不添加寒暄。',
    )
    try {
      expect(quick.sentParts).toEqual([[{ type: 'text', text: '快速任务的直接结果。' }]])
      expect(
        quick.events.filter(
          (event) => event.type === 'user/message' && event.data.source.kind === 'nekro-nxt-channel-reply-guard',
        ),
      ).toHaveLength(0)
      expect(quick.projection.turns).toHaveLength(1)
      expect(quick.projection.turns[0]).toMatchObject({ state: 'completed', producedReply: true })
    } finally {
      await quick.host.dispose()
      quick.database.close()
    }

    const explicitlyFinished = await runScenario(new FinishChannelTurnModel(), 'FINISHED')
    try {
      expect(explicitlyFinished.sentParts).toEqual([])
      expect(explicitlyFinished.projection.turns[0]).toMatchObject({
        state: 'completed',
        responseState: 'finished',
        producedReply: false,
      })
      expect(explicitlyFinished.projection.summary).toBe('智能体这一轮没有回复。')
      expect(explicitlyFinished.events.filter((event) => event.type === 'step/start')).toHaveLength(1)
      expect(explicitlyFinished.projection.turns[0]?.steps[0]?.tools[0]?.resultPreview).toContain(
        '测试场景明确保持静默。',
      )
    } finally {
      await explicitlyFinished.host.dispose()
      explicitlyFinished.database.close()
    }

    const claimedBeforeSending = await runScenario(new ClaimedReplyModel(), 'CLAIMEDREPLY')
    try {
      expect(claimedBeforeSending.sentParts).toEqual([[{ type: 'text', text: '真正发出的回复。' }]])
      const claimResult = claimedBeforeSending.events.find(
        (event) => event.type === 'tool/result' && String(event.data.message.toolCallId) === 'claim-early',
      )
      expect(claimResult?.type === 'tool/result' ? claimResult.data.message : undefined).toMatchObject({
        isError: true,
      })
      expect(JSON.stringify(claimResult)).toContain('你还没有发出任何消息')
      expect(claimedBeforeSending.projection.turns[0]).toMatchObject({ state: 'completed', producedReply: true })
    } finally {
      await claimedBeforeSending.host.dispose()
      claimedBeforeSending.database.close()
    }

    const invalidThenFinished = await runScenario(new FinishChannelTurnModel(true), 'INVALIDFINISH')
    try {
      expect(invalidThenFinished.sentParts).toEqual([])
      expect(invalidThenFinished.projection.turns[0]).toMatchObject({
        state: 'completed',
        responseState: 'finished',
        producedReply: false,
      })
      const invalidResult = invalidThenFinished.events.find((event) => event.type === 'tool/result')
      expect(invalidResult?.type === 'tool/result' ? invalidResult.data.message : undefined).toMatchObject({
        isError: true,
      })
      expect(invalidThenFinished.events.filter((event) => event.type === 'step/start')).toHaveLength(2)
    } finally {
      await invalidThenFinished.host.dispose()
      invalidThenFinished.database.close()
    }

    const unknownThenFinished = await runScenario(
      new FinishChannelTurnModel(false, true),
      'UNKNOWNFINISH',
      '回复频道消息。',
      'unknown',
    )
    try {
      expect(unknownThenFinished.sentParts).toEqual([[{ type: 'text', text: '投递状态未知。' }]])
      expect(unknownThenFinished.projection.turns[0]).toMatchObject({
        state: 'completed',
        responseState: 'finished',
        producedReply: false,
      })
      expect(unknownThenFinished.projection.turns[0]?.steps[0]?.tools[0]).toMatchObject({
        deliveryState: 'unknown',
        wroteToChannel: false,
      })
      expect(unknownThenFinished.events.filter((event) => event.type === 'step/start')).toHaveLength(2)
    } finally {
      await unknownThenFinished.host.dispose()
      unknownThenFinished.database.close()
    }

    // The platform took the message without confirming it: the reply counts, so claiming it is not refused.
    const unknownThenAnswered = await runScenario(
      new FinishChannelTurnModel(false, true, 'response-complete'),
      'UNKNOWNANSWERED',
      '回复频道消息。',
      'unknown',
    )
    try {
      expect(unknownThenAnswered.sentParts).toEqual([[{ type: 'text', text: '投递状态未知。' }]])
      const finish = unknownThenAnswered.events.find(
        (event) => event.type === 'tool/result' && String(event.data.message.toolCallId) === 'finish-valid',
      )
      expect(finish?.type === 'tool/result' ? finish.data.message.isError : undefined).toBe(false)
      expect(
        unknownThenAnswered.events.filter(
          (event) => event.type === 'user/message' && event.data.source.kind === 'nekro-nxt-channel-reply-guard',
        ),
      ).toHaveLength(0)
      expect(unknownThenAnswered.events.filter((event) => event.type === 'step/start')).toHaveLength(2)
    } finally {
      await unknownThenAnswered.host.dispose()
      unknownThenAnswered.database.close()
    }

    const partiallySentThenFinished = await runScenario(
      new FinishChannelTurnModel(false, true),
      'PARTIALFINISH',
      '回复频道消息。',
      'partially-sent',
    )
    try {
      expect(partiallySentThenFinished.projection.turns[0]).toMatchObject({
        responseState: 'finished',
        producedReply: true,
      })
      expect(partiallySentThenFinished.projection.turns[0]?.steps[0]?.tools[0]).toMatchObject({
        deliveryState: 'partially-sent',
        wroteToChannel: true,
      })
    } finally {
      await partiallySentThenFinished.host.dispose()
      partiallySentThenFinished.database.close()
    }

    const failedThenFinished = await runScenario(
      new FinishChannelTurnModel(false, true),
      'FAILEDFINISH',
      '回复频道消息。',
      'failed',
    )
    try {
      expect(failedThenFinished.projection.turns[0]).toMatchObject({
        responseState: 'finished',
        producedReply: false,
      })
      expect(failedThenFinished.projection.turns[0]?.steps[0]?.tools[0]).toMatchObject({
        deliveryState: 'failed',
        wroteToChannel: false,
      })
    } finally {
      await failedThenFinished.host.dispose()
      failedThenFinished.database.close()
    }

    const missed = await runScenario(new ReplyGuardNeverSendModel(), 'MISSED')
    let missedHostDisposed = false
    try {
      expect(missed.sentParts).toEqual([])
      expect(
        missed.events.filter(
          (event) => event.type === 'user/message' && event.data.source.kind === 'nekro-nxt-channel-reply-guard',
        ),
      ).toHaveLength(2)
      expect(missed.projection.turns[0]).toMatchObject({ state: 'unreplied', producedReply: false })
      expect(missed.projection.summary).toBe('智能体这一轮既没有回复，也没有说明原因。')
      await missed.host.dispose()
      missedHostDisposed = true
      const resumed = await DshHostRuntime.create({
        sessionDatabasePath: path.join(missed.directory, 'sessions.sqlite'),
        communication: { sendMessage: () => Promise.reject(new Error('Unexpected resumed communication call.')) },
        history: missed.repository,
        assets: missed.repository,
        assetService: missed.assetService,
        resolveAgentRevision: (revisionId) => missed.repository.getAgentRevision(revisionId),
        configureLlm: (context) => {
          context.llm.registerAdapter(['test-provider'], new ReplyGuardNeverSendModel())
        },
      })
      try {
        await expect(
          resumed.createSession({
            episodeId: missed.episodeId,
            channelId: missed.channel.id,
            agentId: missed.definition.definition.id,
            agentRevisionId: missed.definition.revision.id,
          }),
        ).resolves.toBe(missed.sessionId)
        const resumedProjection = projectChannelRuntime({
          channelId: missed.channel.id,
          agentId: missed.definition.definition.id,
          episodeId: missed.episodeId,
          sessionStatus: resumed.sessionStatus(missed.sessionId),
          pendingInjectCount: 0,
          events: resumed.normalizedSessionEvents(missed.sessionId),
        })
        expect(resumedProjection.turns[0]).toMatchObject({
          state: 'completed',
          responseState: 'not-required',
          producedReply: false,
        })
      } finally {
        await resumed.dispose()
      }
    } finally {
      if (!missedHostDisposed) await missed.host.dispose()
      missed.database.close()
    }
  })

  it('does not let an early send satisfy a later required Admission while ordinary injects keep the Turn open', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-late-obligation-'))
    temporaryDirectories.push(directory)
    const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
    const repository = new SqliteCoreRepository(database)
    const assetService = new AssetService(repository, path.join(directory, 'assets'))
    let coreId = 0
    const core = new CoreService(repository, { now: () => 900, nextUlid: () => `L${++coreId}` })
    const definition = core.createAgent({
      displayName: '后到义务测试智能体',
      persona: '',
      model: { provider: 'test-provider', model: 'chat-model' },
    })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const channel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'late-obligation',
      kind: 'internal',
    })
    const appendEvent = (suffix: string, text: string) =>
      core.appendInbound({
        connectionId: connection.id,
        channelId: channel.id,
        adapterKey: 'fixture-alpha',
        platformEventId: `late-${suffix}`,
        kind: 'message-created',
        parts: [{ type: 'text', text }],
        platformTimestamp: 900,
        receivedAt: 900,
        dedupeKey: `late:${suffix}`,
      }).event
    const model = new LateRequiredAdmissionModel()
    const sentParts: unknown[] = []
    let resolveOpeningSend!: () => void
    const openingSendStarted = new Promise<void>((resolve) => {
      resolveOpeningSend = resolve
    })
    let releaseOpeningSend!: () => void
    const openingSendReleased = new Promise<void>((resolve) => {
      releaseOpeningSend = resolve
    })
    const host = await DshHostRuntime.create({
      sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
      communication: {
        sendMessage: async (input) => {
          sentParts.push(input.parts)
          if (sentParts.length === 1) {
            resolveOpeningSend()
            await openingSendReleased
          }
          return {
            logicalMessageId: LogicalMessageIdSchema.parse(`msg_LATE${sentParts.length}`),
            status: 'sent',
            receipts: [],
          }
        },
      },
      history: repository,
      assets: repository,
      assetService,
      resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
      configureLlm: (context) => {
        context.llm.registerAdapter(['test-provider'], model)
      },
    })
    const episodeId = EpisodeIdSchema.parse('eps_LATEOBLIGATION')
    const sessionId = await host.createSession({
      episodeId,
      channelId: channel.id,
      agentId: definition.definition.id,
      agentRevisionId: definition.revision.id,
    })
    try {
      await host.admit({
        dshSessionId: sessionId,
        admissionId: AdmissionIdSchema.parse('adm_LATEINITIAL'),
        events: [appendEvent('initial', '第一条需要回应的请求。')],
        mode: 'followup',
        replyRequired: true,
      })
      await openingSendStarted
      await host.admit({
        dshSessionId: sessionId,
        admissionId: AdmissionIdSchema.parse('adm_LATEOBSERVE'),
        events: [appendEvent('observe', '运行中用于上下文的普通消息。')],
        mode: 'inject',
        replyRequired: false,
      })
      await host.admit({
        dshSessionId: sessionId,
        admissionId: AdmissionIdSchema.parse('adm_LATEREQUIRED'),
        events: [appendEvent('required', '后来 @ 智能体的新请求。')],
        mode: 'inject',
        replyRequired: true,
      })
      releaseOpeningSend()
      await model.plainStepStarted
      await host.admit({
        dshSessionId: sessionId,
        admissionId: AdmissionIdSchema.parse('adm_LATEKEEPALIVE'),
        events: [appendEvent('keepalive', '继续注入的普通上下文消息。')],
        mode: 'inject',
        replyRequired: false,
      })
      model.continuePlainStep()
      await host.whenIdle(sessionId)

      expect(sentParts).toEqual([
        [{ type: 'text', text: '先回应第一条请求。' }],
        [{ type: 'text', text: '回应后来注入的新请求。' }],
      ])
      const events = host.sessionEvents(sessionId)
      expect(
        events.filter(
          (event) => event.type === 'user/message' && event.data.source.kind === 'nekro-nxt-channel-reply-guard',
        ),
      ).toHaveLength(1)
      expect(JSON.stringify(events)).toContain('我正在说话，但这仍只是普通内部文本。')
      const projection = projectChannelRuntime({
        channelId: channel.id,
        agentId: definition.definition.id,
        episodeId,
        sessionStatus: host.sessionStatus(sessionId),
        pendingInjectCount: 0,
        events: host.normalizedSessionEvents(sessionId),
      })
      expect(projection.turns[0]).toMatchObject({
        state: 'completed',
        responseState: 'sent',
        producedReply: true,
      })
    } finally {
      model.continuePlainStep()
      releaseOpeningSend()
      await host.dispose()
      database.close()
    }
  })

  it('keeps ImageBlock entries when the rc.2 tool-result pruner trims long text', async () => {
    const context = new Context()
    try {
      await context.plugin(SessionProjections)
      await context.plugin(TokenMeter)
      await context.plugin(ToolResultPruner, { thresholdChars: 120, headChars: 30, tailChars: 30 })
      const image = {
        type: 'image' as const,
        attachment: {
          attachmentId: AttachmentId('ast_synthetic_pruner_image'),
          mediaType: 'image/png' as const,
          bytes: 68,
          width: 1,
          height: 1,
        },
      }
      const pruned = context.toolResultPruner.pruneContent([
        { type: 'text', text: '头'.repeat(300) },
        image,
        { type: 'text', text: '尾'.repeat(300) },
      ])
      expect(pruned).not.toBeNull()
      expect(pruned?.filter((block) => block.type === 'image')).toEqual([image])
    } finally {
      await context.fiber.dispose()
    }
  })

  it('resumes persisted pending handoff and Admission messages without inserting duplicate identities', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-dsh-pending-resume-'))
    temporaryDirectories.push(directory)
    const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
    const repository = new SqliteCoreRepository(database)
    const assetService = new AssetService(repository, path.join(directory, 'assets'))
    let coreId = 0
    const core = new CoreService(repository, { now: () => 100, nextUlid: () => `P${++coreId}` })
    const agent = core.createAgent({
      displayName: '恢复测试智能体',
      persona: '',
      model: { provider: 'test-provider', model: 'chat-model' },
    })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const channel = core.createChannel({ connectionId: connection.id, platformChannelId: 'pending', kind: 'internal' })
    const event = core.appendInbound({
      connectionId: connection.id,
      channelId: channel.id,
      adapterKey: 'fixture-alpha',
      platformEventId: 'pending-event',
      kind: 'message-created',
      parts: [{ type: 'text', text: '待恢复消息' }],
      platformTimestamp: 100,
      receivedAt: 100,
      dedupeKey: 'web:pending-event',
    }).event
    const createHost = () =>
      DshHostRuntime.create({
        sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
        communication: { sendMessage: () => Promise.reject(new Error('Unexpected communication call.')) },
        history: repository,
        assets: repository,
        assetService,
        resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
        configureLlm: (context: Context) => {
          context.llm.registerAdapter(['test-provider'], new ScriptedCommunicationModel())
        },
      })
    const hosts: DshHostRuntime[] = []
    const sessionInput = {
      episodeId: EpisodeIdSchema.parse('eps_PENDINGRESUME'),
      channelId: channel.id,
      agentId: agent.definition.id,
      agentRevisionId: agent.revision.id,
      handoff: {
        id: EpisodeHandoffIdSchema.parse('hof_PENDINGRESUME'),
        fromEpisodeId: EpisodeIdSchema.parse('eps_PENDINGPREVIOUS'),
        sourceEventIds: [],
        createdAt: 100,
        provider: 'test-provider',
        model: 'chat-model',
        summary: '待恢复的压缩摘要。',
        recentEvents: [],
      },
    } as const

    try {
      const firstHost = await createHost()
      hosts.push(firstHost)
      const sessionId = await firstHost.createSession(sessionInput)
      await firstHost.dispose()
      hosts.pop()

      const resumedHost = await createHost()
      hosts.push(resumedHost)
      await expect(resumedHost.createSession(sessionInput)).resolves.toBe(sessionId)
      const admissionId = AdmissionIdSchema.parse('adm_PENDINGRESUME')
      await resumedHost.admit({
        dshSessionId: sessionId,
        admissionId,
        events: [event],
        mode: 'inject',
        replyRequired: false,
      })
      expect(resumedHost.findAdmissionMessage(sessionId, admissionId)).toBe(`nxt-${admissionId}`)

      await resumedHost.dispose()
      hosts.pop()
      const secondResume = await createHost()
      hosts.push(secondResume)
      await expect(secondResume.createSession(sessionInput)).resolves.toBe(sessionId)
      expect(secondResume.findAdmissionMessage(sessionId, admissionId)).toBe(`nxt-${admissionId}`)
    } finally {
      await Promise.allSettled(hosts.map((host) => host.dispose()))
      database.close()
    }
  })

  it('switches a persisted Activation inside the live Session without an Episode handoff', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-dsh-activation-'))
    temporaryDirectories.push(directory)
    const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
    const repository = new SqliteCoreRepository(database)
    const assetService = new AssetService(repository, path.join(directory, 'assets'))
    let coreId = 0
    let runtimeId = 0
    let extensionId = 0
    const core = new CoreService(repository, { now: () => 400, nextUlid: () => `S${++coreId}` })
    const agent = core.createAgent({
      displayName: '启用智能体',
      persona: '',
      model: { provider: 'test-provider', model: 'chat-model' },
    })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const channel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'activation',
      kind: 'internal',
    })
    core.createBinding({ channelId: channel.id, agentId: agent.definition.id, triggerPolicy: 'always' })
    const runtimeRef: { current?: ChannelRuntime } = {}
    const web = createFakeLocalChannelConnection(connection.id, (event) =>
      runtimeRef.current!.acceptChannelInbound(event),
    )
    const model = new ScriptedCommunicationModel()
    const host = await DshHostRuntime.create({
      sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
      communication: { sendMessage: (input) => runtimeRef.current!.sendMessage(input) },
      history: repository,
      assets: repository,
      assetService,
      resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
      configureLlm: (context) => {
        context.llm.registerAdapter(['test-provider'], model)
      },
    })
    const runtime = new ChannelRuntime(core, repository, repository, host, {
      now: () => 401,
      nextUlid: () => `SR${++runtimeId}`,
      resolveAdapter: () => web,
    })
    runtimeRef.current = runtime
    const sourceStore = new ExtensionSourceStore(path.join(directory, 'extension-data'))
    const service = new ExtensionService(repository, sourceStore, {
      now: () => 500 + extensionId,
      nextUlid: () => `SX${++extensionId}`,
      builder: new ExtensionBuilder(path.join(directory, 'extension-cache')),
    })
    let coordinator: ExtensionLifecycleCoordinator | undefined
    try {
      await web.start()
      await web.postMessage({
        channelId: channel.id,
        clientEventId: 'activation-before',
        parts: [{ type: 'text', text: '建立启用前会话。' }],
      })
      const before = repository.getActiveEpisode(channel.id, agent.definition.id)!
      await host.whenIdle(before.dshSessionId!)

      const saved = await service.saveDynamicPackage({
        snapshot: {
          name: '安全启用探针',
          purpose: '验证 Activation 在现有 Session 中生效。',
          contributions: [{ kind: 'tool', name: 'activation_probe', description: 'Activation probe' }],
          hostCode: `return {
          inject: ['tools'],
          apply(ctx) {
            const tool = harness.defineTool({
              name: 'activation_probe',
              description: 'Activation probe',
              parameters: {},
              output: { schema: { type: 'string' }, render(_args, value) { return [{ type: 'text', text: value }] } },
              execute() { return 'active' }
            })
            harness.registerTool(ctx, tool)
          }
        }`,
        },
        verification: extensionVerification(['activation_probe']),
        slug: 'activation-probe',
        displayName: '安全启用探针',
        description: '安全启用验证。',
        createdByAgentId: agent.definition.id,
      })
      coordinator = new ExtensionLifecycleCoordinator(
        repository,
        service,
        new ExtensionBuilder(path.join(directory, 'extension-cache')),
        new ChannelExtensionRuntimeHost(runtime, host, {
          waitUntilSafe: async () => {},
          assertKeyAvailable: async () => {},
        }),
        { now: () => 600 },
      )
      const handoffs = vi.spyOn(host, 'createHandoffSummary')
      await coordinator.activate({
        agentId: agent.definition.id,
        extensionId: saved.extension.id,
        revisionId: saved.revision.id,
      })
      // Enabling neither closes the Episode nor asks the model for a handoff summary.
      expect(handoffs).not.toHaveBeenCalled()
      expect(repository.getActiveEpisode(channel.id, agent.definition.id)).toMatchObject({
        id: before.id,
        status: 'active',
        dshSessionId: before.dshSessionId,
      })
      expect(host.toolNames(before.dshSessionId!)).toContain('activation_probe')

      // The next model request of the same Session already offers the Tool.
      const callsBefore = model.calls.length
      await web.postMessage({
        channelId: channel.id,
        clientEventId: 'activation-after',
        parts: [{ type: 'text', text: '启用后的下一条消息。' }],
      })
      await host.whenIdle(before.dshSessionId!)
      expect(model.calls.length).toBeGreaterThan(callsBefore)
      expect(model.calls.at(-1)?.tools?.map(({ name }) => name)).toContain('activation_probe')

      await coordinator.disable(agent.definition.id, saved.extension.id)
      expect(handoffs).not.toHaveBeenCalled()
      expect(repository.getActiveEpisode(channel.id, agent.definition.id)?.id).toBe(before.id)
      expect(host.toolNames(before.dshSessionId!)).not.toContain('activation_probe')
    } finally {
      await coordinator?.dispose()
      await web.stop()
      await host.dispose()
      database.close()
    }
  })

  it('mounts dynamic creation only for the granted revision and disposes its scoped effects', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-dsh-creation-'))
    temporaryDirectories.push(directory)
    const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
    const repository = new SqliteCoreRepository(database)
    const assetService = new AssetService(repository, path.join(directory, 'assets'))
    let coreId = 0
    const core = new CoreService(repository, { now: () => 500, nextUlid: () => `D${++coreId}` })
    const enabled = core.createAgent({
      displayName: '创造智能体',
      persona: '',
      model: { provider: 'test-provider', model: 'chat-model' },
      capabilities: { dynamicCreation: true },
    })
    const denied = core.createAgent({
      displayName: '普通智能体',
      persona: '',
      model: { provider: 'test-provider', model: 'chat-model' },
    })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const enabledChannel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'creation-enabled',
      kind: 'internal',
    })
    const deniedChannel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'creation-denied',
      kind: 'internal',
    })
    const model = new ToolSchemaProbeModel()
    const host = await DshHostRuntime.create({
      sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
      communication: { sendMessage: () => Promise.reject(new Error('not used')) },
      history: repository,
      assets: repository,
      assetService,
      resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
      configureLlm: (context) => {
        context.llm.registerAdapter(['test-provider'], model)
      },
    })
    const enabledEpisode = EpisodeIdSchema.parse('eps_DYNAMICENABLED')
    const deniedEpisode = EpisodeIdSchema.parse('eps_DYNAMICDENIED')
    try {
      const enabledSession = await host.createSession({
        episodeId: enabledEpisode,
        channelId: enabledChannel.id,
        agentId: enabled.definition.id,
        agentRevisionId: enabled.revision.id,
      })
      const deniedSession = await host.createSession({
        episodeId: deniedEpisode,
        channelId: deniedChannel.id,
        agentId: denied.definition.id,
        agentRevisionId: denied.revision.id,
      })

      let modelEventId = 0
      const appendModelEvent = (channelId: typeof enabledChannel.id, text: string) =>
        core.appendInbound({
          connectionId: connection.id,
          channelId,
          adapterKey: 'fixture-alpha',
          platformEventId: `dynamic-model-${++modelEventId}`,
          kind: 'message-created',
          parts: [{ type: 'text', text }],
          platformTimestamp: 500 + modelEventId,
          receivedAt: 500 + modelEventId,
          dedupeKey: `dynamic-model:${modelEventId}:${channelId}`,
        }).event
      const modelToolNamesAfter = async (
        dshSessionId: string,
        channelId: typeof enabledChannel.id,
        admissionId: string,
        text: string,
      ): Promise<readonly string[]> => {
        const previousCallCount = model.calls.length
        await host.admit({
          dshSessionId,
          admissionId: AdmissionIdSchema.parse(admissionId),
          events: [appendModelEvent(channelId, text)],
          mode: 'followup',
          replyRequired: true,
        })
        await host.whenIdle(dshSessionId)
        expect(model.calls.length).toBeGreaterThan(previousCallCount)
        const request = model.calls.at(-1)
        expect(request?.tools).toBeDefined()
        return request?.tools?.map(({ name }) => name) ?? []
      }

      expect(host.dynamicToolNames(enabledSession)).toEqual(
        expect.arrayContaining([
          'cordis_inspect_list',
          'cordis_inspect_query',
          'cordis_inspect_self',
          'cordis_define',
          'nekro_nxt_extension_define',
          'nekro_nxt_extension_reference',
          'cordis_run',
          'cordis_stop',
          'cordis_undefine',
          'skill',
        ]),
      )
      expect(host.toolNames(enabledSession)).toContain('asset_create')
      expect(host.toolNames(deniedSession)).toContain('asset_create')
      expect(() => host.dynamicToolNames(deniedSession)).toThrow('not granted')
      expect(await host.queryNekroNxtInspect(enabledSession, 'currentContext')).toMatchObject({
        agent: {
          agentId: enabled.definition.id,
          capabilities: {
            subagents: false,
            fileTools: false,
            webSearch: false,
            dynamicCreation: true,
            developmentShell: false,
            unrestrictedFileAccess: false,
          },
        },
        channel: { channelId: enabledChannel.id, episodeId: enabledEpisode },
      })
      await expect(host.queryNekroNxtInspect(enabledSession, 'supportedContributions')).resolves.toEqual({
        contractVersion: NEKRO_NXT_EXTENSION_AUTHORING_REFERENCE.contractVersion,
        dshVersion: NEKRO_NXT_EXTENSION_AUTHORING_REFERENCE.dshVersion,
        model: NEKRO_NXT_EXTENSION_AUTHORING_REFERENCE.model,
        ui: NEKRO_NXT_EXTENSION_AUTHORING_REFERENCE.ui,
        dshNativeWebUi: NEKRO_NXT_EXTENSION_AUTHORING_REFERENCE.dshNativeWebUi,
      })
      const developmentExample = await host.queryNekroNxtInspect(enabledSession, 'developmentExample')
      if (typeof developmentExample !== 'object' || developmentExample === null || Array.isArray(developmentExample)) {
        throw new TypeError('developmentExample must be an object.')
      }
      expect(developmentExample['hostTool']).toContain("name: 'project_status'")
      expect(developmentExample['hostRpcAndPanel']).toContain('ctx.panels.register(')
      expect(developmentExample['toolView']).toContain('ctx.toolViews.register(')
      expect(developmentExample['hostPage']).toContain("inject: ['pages', 'ui']")
      expect(developmentExample['hostPage']).toContain('ctx.ui')
      expect(developmentExample['hostPage']).not.toContain("React.createElement('button'")
      await expect(host.queryNekroNxtInspect(enabledSession, 'extensionLifecycle')).resolves.toMatchObject({
        dynamicRun: { lifetime: 'current-dsh-session' },
        save: { createsImmutableSourceRevision: true, activatesAutomatically: false },
      })
      const extensionSkill = await host.loadNekroNxtExtensionSkill(enabledSession)
      expect(extensionSkill.provider).toBe('nekro-nxt-runtime')
      expect(extensionSkill.content).toContain('宿主是 NekroNXT')
      expect(extensionSkill.content).toContain('nekro_nxt_extension_define')
      // The skill is the overview; interfaces and examples are read by topic.
      expect(extensionSkill.content).toContain('nekro_nxt_extension_reference')
      expect(extensionSkill.content).toContain('`ui` 面板、工具视图与界面组件')
      expect(extensionSkill.content).not.toContain('ctx.toolViews.register(')
      await expect(host.loadNekroNxtExtensionSkill(deniedSession)).rejects.toThrow('not granted')

      expect(() =>
        preflightNekroNxtDynamicSource({
          sessionId: SessionId(enabledSession),
          plugin: { kind: 'new', idPrefix: 'page' },
          name: '原生控件页面',
          purpose: 'UI Kit 不是运行门禁。',
          code: {
            client: `return { inject: ['pages'], apply(ctx) { ctx.pages.register({ page: { kind: 'host-page', entryId: 'main', title: '页面', icon: { kind: 'host-icon', name: 'puzzle' }, objectPane: 'hidden', startPath: '' } }, () => React.createElement('button', null, '操作')) } }`,
          },
        }),
      ).not.toThrow()

      expect(() =>
        host.defineDynamicAuthoringPackage(enabledSession, {
          plugin: { kind: 'new', idPrefix: 'page' },
          name: '越界页面',
          purpose: '验证页面路径在运行和审批前被拒绝。',
          code: {
            client: `return { inject: ['pages', 'ui'], apply(ctx) { ctx.pages.register({ page: { kind: 'host-page', entryId: 'main', title: '页面', icon: { kind: 'host-icon', name: 'puzzle' }, objectPane: 'hidden', startPath: '/outside' } }, () => React.createElement(ctx.ui.Section, null, '内容')) } }`,
          },
          resources: {},
          permissions: { permissions: [], networkOrigins: [] },
          contributions: [
            {
              kind: 'host-page',
              entryId: 'main',
              title: '页面',
              icon: { kind: 'host-icon', name: 'puzzle' },
              objectPane: 'hidden',
              startPath: 'outside',
            },
          ],
        }),
      ).toThrow('不能以 / 开头')

      const privateServiceProbe = host.defineDynamicPackage(enabledSession, {
        plugin: { kind: 'new', idPrefix: 'priv' },
        name: '私有服务探针',
        purpose: '证明动态扩展不能触达 Agent、子智能体、网页和 Spill 私有服务。',
        code: {
          host: `return {
            inject: ['agents', 'subagents', 'web', 'spillStore', 'skills'],
            apply(ctx) { throw new Error('private Host Service leaked') }
          }`,
        },
      })
      expect(() =>
        host.defineDynamicPackage(enabledSession, {
          plugin: { kind: 'new', idPrefix: 'other' },
          name: '错误的新 Plugin',
          purpose: '验证一个 Episode 只能维护一个 Plugin。',
          code: { host: 'return { apply() {} }' },
        }),
      ).toThrow('修复必须使用 kind:existing')
      const blockedPrivateRun = await host.runDynamicPackage(
        enabledSession,
        privateServiceProbe.pluginId,
        privateServiceProbe.packageId,
        'run',
      )
      expect(blockedPrivateRun).toMatchObject({ ok: false, reason: 'host-half-failed' })
      if (blockedPrivateRun.ok) throw new Error('Private Service probe unexpectedly ran.')
      expect(blockedPrivateRun.message).toContain('agents')
      expect(blockedPrivateRun.message).toContain('subagents')
      expect(blockedPrivateRun.message).toContain('web')
      expect(blockedPrivateRun.message).toContain('spillStore')
      expect(blockedPrivateRun.message).toContain('skills')
      const repeatedPrivateProbe = host.defineDynamicPackage(enabledSession, {
        plugin: { kind: 'existing', pluginId: privateServiceProbe.pluginId },
        name: '私有服务探针修复失败',
        purpose: '验证相同错误两次后熔断。',
        code: {
          host: `return {
            inject: ['agents', 'subagents', 'web', 'spillStore', 'skills'],
            apply(ctx) { throw new Error('private Host Service leaked') }
          }`,
        },
      })
      await expect(
        host.runDynamicPackage(enabledSession, repeatedPrivateProbe.pluginId, repeatedPrivateProbe.packageId, 'update'),
      ).resolves.toMatchObject({ ok: false, reason: 'host-half-failed' })
      const blockedPolicy = host.dynamicAuthoringPolicy(enabledSession)
      expect(blockedPolicy).toMatchObject({
        consecutiveFailures: 2,
        repeatedFingerprintCount: 2,
      })
      expect(blockedPolicy.blockedReason).toContain('同样的错误已经出现两次')
      expect(() =>
        host.defineDynamicPackage(enabledSession, {
          plugin: { kind: 'existing', pluginId: privateServiceProbe.pluginId },
          name: '熔断后拒绝',
          purpose: '熔断后不再增长库存。',
          code: { host: 'return { apply() {} }' },
        }),
      ).toThrow('扩展开发已暂停')
      await modelToolNamesAfter(enabledSession, enabledChannel.id, 'adm_DYNAMICPOLICYRESET', '开始新的普通用户轮次。')
      expect(host.dynamicAuthoringPolicy(enabledSession)).toMatchObject({
        turn: 1,
        consecutiveFailures: 0,
        repeatedFingerprintCount: 0,
      })
      await expect(host.undefineDynamicPlugin(enabledSession, privateServiceProbe.pluginId)).resolves.toMatchObject({
        ok: true,
      })

      const clientProbe = host.defineDynamicPackage(enabledSession, {
        plugin: { kind: 'new', idPrefix: 'clnt' },
        name: '动态 Client 探针',
        purpose: '验证浏览器审批 Host seam。',
        code: { client: 'return { apply() {} }' },
      })
      const pendingClientRun = host.runDynamicPackage(
        enabledSession,
        clientProbe.pluginId,
        clientProbe.packageId,
        'run',
      )
      await Promise.resolve()
      const approval = host.dynamicInventory(enabledSession).find(({ pluginId }) => pluginId === clientProbe.pluginId)
        ?.latestRun?.approvalRequestId
      expect(approval).toBeDefined()
      const hostHalf = await host.runDynamicHostHalf(
        enabledSession,
        clientProbe.pluginId,
        clientProbe.packageId,
        'run',
        approval!,
        false,
      )
      expect(hostHalf).toMatchObject({ ok: true })
      if (!hostHalf.ok) throw new Error(hostHalf.message)
      expect(host.getDynamicClientCode(enabledSession, clientProbe.pluginId, hostHalf.pluginRunId).code).toContain(
        'apply',
      )
      await expect(
        host.resolveDynamicRunRequest(enabledSession, approval!, {
          ok: true,
          pluginRunId: hostHalf.pluginRunId,
        }),
      ).resolves.toEqual({ accepted: true })
      await expect(pendingClientRun).resolves.toMatchObject({ ok: true, status: 'awaiting-approval' })
      expect(
        host.dynamicInventory(enabledSession).find(({ pluginId }) => pluginId === clientProbe.pluginId),
      ).toMatchObject({
        currentPackageId: clientProbe.packageId,
        activeRun: { pluginRunId: hostHalf.pluginRunId },
        latestRun: { status: 'running' },
      })
      await host.stopDynamicPlugin(enabledSession, clientProbe.pluginId)
      await host.undefineDynamicPlugin(enabledSession, clientProbe.pluginId)

      const code = {
        host: `return {
          inject: ['tools'],
          apply(ctx) {
            const tool = harness.defineTool({
              name: 'dynamic_probe',
              description: 'Scoped dynamic probe',
              parameters: {},
              output: {
                schema: { type: 'string' },
                render(_args, value) { return [{ type: 'text', text: value }] }
              },
              execute() { return 'dynamic-ok' }
            })
            harness.registerTool(ctx, tool)
          }
        }`,
      }
      const first = host.defineDynamicPackage(enabledSession, {
        plugin: { kind: 'new', idPrefix: 'probe' },
        name: '动态探针',
        purpose: '验证当前智能体作用域和停止清理。',
        code,
      })
      await expect(
        host.runDynamicPackage(enabledSession, first.pluginId, first.packageId, 'run'),
      ).resolves.toMatchObject({ ok: true, status: 'running' })
      expect(host.dynamicToolNames(enabledSession)).toContain('dynamic_probe')
      expect(
        await modelToolNamesAfter(enabledSession, enabledChannel.id, 'adm_DYNAMICMODELENABLED', '动态工具应可见。'),
      ).toContain('dynamic_probe')
      expect(
        await modelToolNamesAfter(deniedSession, deniedChannel.id, 'adm_DYNAMICMODELDENIED', '无授权会话不应看见。'),
      ).not.toContain('dynamic_probe')

      const second = host.defineDynamicPackage(enabledSession, {
        plugin: { kind: 'existing', pluginId: first.pluginId },
        name: '动态探针 v2',
        purpose: '验证不可变动态版本更新。',
        code,
      })
      await expect(
        host.runDynamicPackage(enabledSession, first.pluginId, second.packageId, 'update'),
      ).resolves.toMatchObject({ ok: true, status: 'running', packageId: second.packageId })
      expect(host.inspectDynamicPackage(enabledSession, first.pluginId, first.packageId).code.host).toContain(
        'dynamic_probe',
      )
      await expect(host.stopDynamicPlugin(enabledSession, first.pluginId)).resolves.toEqual({ ok: true })
      expect(host.dynamicToolNames(enabledSession)).not.toContain('dynamic_probe')
      expect(
        await modelToolNamesAfter(enabledSession, enabledChannel.id, 'adm_DYNAMICMODELSTOPPED', '动态工具已停止。'),
      ).not.toContain('dynamic_probe')
      expect(host.dynamicInventory(enabledSession)[0]).not.toHaveProperty('activeRun')
      expect(host.dynamicInventory(enabledSession)[0]?.latestRun).toMatchObject({ status: 'stopped' })

      let localId = 0
      const sourceStore = new ExtensionSourceStore(path.join(directory, 'extension-data'))
      const inspected = host.inspectDynamicPackage(enabledSession, first.pluginId, second.packageId)
      const extensionService = new ExtensionService(repository, sourceStore, {
        now: () => 600 + localId,
        nextUlid: () => `L${++localId}`,
        builder: new ExtensionBuilder(path.join(directory, 'extension-cache')),
      })
      const saved = await extensionService.saveDynamicPackage({
        snapshot: {
          name: '持久探针',
          purpose: '验证动态运行、保存和启用彼此独立。',
          contributions: [{ kind: 'tool', name: 'dynamic_probe', description: 'Scoped dynamic probe' }],
          ...(inspected.code.host === undefined ? {} : { hostCode: inspected.code.host }),
        },
        verification: extensionVerification(['dynamic_probe']),
        slug: 'persistent-probe',
        displayName: '持久探针',
        description: '真实 DSH Scope 持久化验证。',
        createdByAgentId: enabled.definition.id,
      })
      expect(host.toolNames(enabledSession)).not.toContain('dynamic_probe')
      const cacheRoot = path.join(directory, 'extension-cache')
      const coordinator = new ExtensionLifecycleCoordinator(
        repository,
        extensionService,
        new ExtensionBuilder(cacheRoot),
        {
          load: (input) => host.loadExtension(input),
          waitUntilAgentSafe: (agentId) => host.waitUntilSafe(agentId),
          waitUntilAdapterSafe: async () => {},
          assertAdapterKeyAvailable: async () => {},
        },
        { now: () => 700 },
      )
      const activation = await coordinator.activate({
        agentId: enabled.definition.id,
        extensionId: saved.extension.id,
        revisionId: saved.revision.id,
      })
      expect(activation).toMatchObject({
        agentId: enabled.definition.id,
        extensionId: saved.extension.id,
        extensionRevisionId: saved.revision.id,
      })
      expect(host.toolNames(enabledSession)).toContain('dynamic_probe')
      expect(host.toolNames(deniedSession)).not.toContain('dynamic_probe')
      expect(
        await modelToolNamesAfter(enabledSession, enabledChannel.id, 'adm_DYNAMICMODELACTIVATED', '持久扩展已启用。'),
      ).toContain('dynamic_probe')

      await coordinator.dispose()
      expect(host.toolNames(enabledSession)).not.toContain('dynamic_probe')
      expect(
        await modelToolNamesAfter(enabledSession, enabledChannel.id, 'adm_DYNAMICMODELUNLOADED', '持久扩展已卸载。'),
      ).not.toContain('dynamic_probe')
      await rm(cacheRoot, { recursive: true, force: true })
      const restored = new ExtensionLifecycleCoordinator(
        repository,
        extensionService,
        new ExtensionBuilder(cacheRoot),
        {
          load: (input) => host.loadExtension(input),
          waitUntilAgentSafe: (agentId) => host.waitUntilSafe(agentId),
          waitUntilAdapterSafe: async () => {},
          assertAdapterKeyAvailable: async () => {},
        },
        { now: () => 800 },
      )
      expect(await restored.restoreInstances()).toEqual({ restored: 1, failed: 0 })
      expect(await restored.restoreAttachments()).toEqual({ restored: 1, failed: 0 })
      expect(host.toolNames(enabledSession)).toContain('dynamic_probe')
      await restored.disable(enabled.definition.id, saved.extension.id)
      expect(host.toolNames(enabledSession)).not.toContain('dynamic_probe')
      await expect(host.undefineDynamicPlugin(enabledSession, first.pluginId)).resolves.toEqual({
        ok: true,
        wasRunning: false,
      })
      expect(host.dynamicInventory(enabledSession)).toEqual([])
    } finally {
      await host.dispose()
      database.close()
    }
  })

  it('stops and undefines a live dynamic Package before deleting its authoring task', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-authoring-delete-'))
    temporaryDirectories.push(directory)
    const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
    const repository = new SqliteCoreRepository(database)
    const assetService = new AssetService(repository, path.join(directory, 'assets'))
    const authoringRoot = path.join(directory, 'workspaces')
    const authoring = new DynamicAuthoringService(repository, new AuthoringArtifactStore(authoringRoot))
    const core = new CoreService(repository, { now: () => 900, nextUlid: () => 'AUTHORINGDELETE' })
    const created = core.createAgent({
      displayName: '任务删除智能体',
      persona: '',
      model: { provider: 'test-provider', model: 'chat-model' },
      capabilities: { dynamicCreation: true },
    })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const channel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'authoring-delete',
      kind: 'internal',
    })
    const initiatingEvent = core.appendInbound({
      connectionId: connection.id,
      channelId: channel.id,
      adapterKey: 'fixture-alpha',
      platformEventId: 'authoring-delete-open',
      kind: 'message-created',
      parts: [{ type: 'text', text: '创建一个删除生命周期探针。' }],
      platformTimestamp: 901,
      receivedAt: 901,
      dedupeKey: 'authoring-delete-open',
    }).event
    const initiatingEventId = initiatingEvent.id
    const episodeId = EpisodeIdSchema.parse('eps_AUTHORINGDELETE')
    repository.createEpisode({
      id: episodeId,
      channelId: channel.id,
      agentId: created.definition.id,
      agentRevisionId: created.revision.id,
      status: 'opening',
      openedAtEventId: initiatingEventId,
      createdAt: 902,
    })
    const host = await DshHostRuntime.create({
      sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
      communication: { sendMessage: () => Promise.reject(new Error('not used')) },
      history: repository,
      assets: repository,
      assetService,
      resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
      authoring: { service: authoring, resolveInitiatingEvent: () => initiatingEventId },
      extensionHost: {
        activationBackends: unusedNxtBackends(),
        dynamicBackends: unusedNxtBackends(),
        describeRevision: () => ({
          displayName: '生命周期探针',
          capabilities: undefined,
          hostCapabilities: undefined,
          secretKeys: { agent: [], host: [] },
        }),
      },
      configureLlm: (context) => {
        context.llm.registerAdapter(['test-provider'], new ToolSchemaProbeModel())
      },
    })
    const changes: Array<{ readonly taskId: string; readonly agentId: string }> = []
    const unsubscribe = host.subscribeAuthoringChanges((change) => changes.push(change))
    try {
      const sessionId = await host.createSession({
        episodeId,
        channelId: channel.id,
        agentId: created.definition.id,
        agentRevisionId: created.revision.id,
      })
      await host.admit({
        dshSessionId: sessionId,
        admissionId: AdmissionIdSchema.parse('adm_AUTHORINGDELETE'),
        events: [initiatingEvent],
        mode: 'followup',
        triggerEventId: initiatingEventId,
        replyRequired: false,
      })
      await host.whenIdle(sessionId)
      expect(host.turnTrigger(sessionId)).toEqual({ kind: 'channel-event', eventId: initiatingEventId })
      const receipt = host.defineDynamicAuthoringPackage(sessionId, {
        plugin: { kind: 'new', idPrefix: 'delete' },
        name: '删除生命周期探针',
        purpose: '验证删除任务会先停止并撤销动态运行包。',
        code: {
          host: `return {
            inject: ['tools'],
            apply(ctx) {
              const tool = harness.defineTool({
                name: 'authoring_delete_probe',
                description: 'Authoring deletion probe',
                parameters: {},
                output: {
                  schema: { type: 'string' },
                  render(_args, value) { return [{ type: 'text', text: value }] }
                },
                execute() { return 'active' }
              })
              harness.registerTool(ctx, tool)
            }
          }`,
        },
        resources: {},
        permissions: { permissions: [], networkOrigins: [] },
        contributions: [],
      })
      await expect(
        host.runDynamicPackage(sessionId, receipt.pluginId, receipt.packageId, 'run'),
      ).resolves.toMatchObject({ ok: true, status: 'running' })
      const task = authoring.taskForRunner(episodeId, receipt.pluginId)
      expect(task).toBeDefined()
      const attempt = repository.listAuthoringAttempts(task!.id).at(-1)
      expect(attempt).toBeDefined()
      expect(host.dynamicToolNames(sessionId)).toContain('authoring_delete_probe')

      await expect(host.deleteAuthoringTask(task!.id)).resolves.toBe(true)

      expect(host.dynamicToolNames(sessionId)).not.toContain('authoring_delete_probe')
      expect(host.dynamicInventory(sessionId)).toEqual([])
      expect(repository.getAuthoringTask(task!.id)).toBeUndefined()
      expect(changes.at(-1)).toEqual({ taskId: task!.id, agentId: created.definition.id })
      await expect(access(path.join(authoringRoot, attempt!.sourcePath, 'snapshot.json'))).rejects.toThrow()
      await expect(host.deleteAuthoringTask(task!.id)).resolves.toBe(false)
    } finally {
      unsubscribe()
      await host.dispose()
      database.close()
    }
  })

  it('mounts creation, file tools, development Shell and unrestricted file access as independent grants', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-capability-grants-'))
    temporaryDirectories.push(directory)
    const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
    const repository = new SqliteCoreRepository(database)
    const assetService = new AssetService(repository, path.join(directory, 'assets'))
    let id = 0
    const core = new CoreService(repository, { now: () => 900, nextUlid: () => `G${++id}` })
    const definitions = [
      core.createAgent({
        displayName: '创造智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { dynamicCreation: true },
      }),
      core.createAgent({
        displayName: '开发智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { fileTools: false, developmentShell: true },
      }),
      core.createAgent({
        displayName: '文件智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { fileTools: true, unrestrictedFileAccess: true },
      }),
      core.createAgent({
        displayName: '完整开发智能体',
        persona: '',
        model: { provider: 'test-provider', model: 'chat-model' },
        capabilities: { fileTools: true, developmentShell: true, unrestrictedFileAccess: true },
      }),
    ]
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const channels = definitions.map((_, index) =>
      core.createChannel({
        connectionId: connection.id,
        platformChannelId: `capability-${index}`,
        kind: 'internal',
      }),
    )
    const workspaceRoot = path.join(directory, 'workspaces')
    const host = await DshHostRuntime.create({
      sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
      developmentWorkspaceRoot: workspaceRoot,
      communication: { sendMessage: () => Promise.reject(new Error('not used')) },
      history: repository,
      assets: repository,
      assetService,
      resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
      configureLlm: (context) => {
        context.llm.registerAdapter(['test-provider'], new ScriptedCommunicationModel())
      },
    })
    try {
      const sessions = await Promise.all(
        definitions.map((agent, index) =>
          host.createSession({
            episodeId: EpisodeIdSchema.parse(`eps_CAPABILITY${index}`),
            channelId: channels[index]!.id,
            agentId: agent.definition.id,
            agentRevisionId: agent.revision.id,
          }),
        ),
      )
      const [creationTools, shellTools, fileTools, completeTools] = sessions.map((session) => host.toolNames(session))

      expect(creationTools).toContain('cordis_define')
      expect(creationTools).toContain('nekro_nxt_extension_define')
      expect(creationTools).not.toContain('bash')
      expect(creationTools).not.toContain('read')

      expect(shellTools).toContain('bash')
      expect(shellTools).not.toEqual(expect.arrayContaining(['read', 'write', 'edit']))
      expect(shellTools).not.toContain('cordis_define')
      expect(shellTools).not.toContain('nekro_nxt_extension_define')

      expect(fileTools).toEqual(expect.arrayContaining(['read', 'write', 'edit']))
      expect(fileTools).not.toContain('bash')
      expect(fileTools).not.toContain('cordis_define')
      expect(fileTools).not.toContain('nekro_nxt_extension_define')

      expect(completeTools).toEqual(expect.arrayContaining(['bash', 'read', 'write', 'edit']))
      expect(completeTools).not.toContain('cordis_define')
      expect(completeTools).not.toContain('nekro_nxt_extension_define')

      await expect(access(path.join(workspaceRoot, definitions[0]!.definition.id))).rejects.toThrow()
      for (const agent of definitions.slice(1)) {
        const workspace = path.join(workspaceRoot, agent.definition.id)
        expect((await stat(workspace)).isDirectory()).toBe(true)
        expect((await stat(workspace)).mode & 0o777).toBe(0o700)
      }
      expect(new Set(definitions.slice(1).map((agent) => path.join(workspaceRoot, agent.definition.id))).size).toBe(3)
    } finally {
      await host.dispose()
      database.close()
    }
  })

  it('keeps raw model text internal and publishes only send_channel_message Outbox delivery', async () => {
    expect(assertHostDshPackageVersions).not.toThrow()
    const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-dsh-channel-'))
    temporaryDirectories.push(directory)
    const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
    const repository = new SqliteCoreRepository(database)
    const assetService = new AssetService(repository, path.join(directory, 'assets'))
    let coreId = 0
    let runtimeId = 0
    const core = new CoreService(repository, { now: () => 1000, nextUlid: () => `C${++coreId}` })
    const agent = core.createAgent({
      displayName: '小奈',
      persona: '你应当简洁、准确地回应频道消息。',
      model: { provider: 'test-provider', model: 'chat-model' },
    })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const channel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'main',
      kind: 'internal',
      displayName: '主测试频道',
    })
    const sender = core.observeChannelMember({
      connectionId: connection.id,
      channelId: channel.id,
      platformUserId: 'member-sender',
      displayName: '成员甲',
      observedAt: 1000,
    }).member
    const mentionedMember = core.observeChannelMember({
      connectionId: connection.id,
      channelId: channel.id,
      platformUserId: 'member-target',
      displayName: '成员乙',
      observedAt: 1000,
    }).member
    const quotedImage = await assetService.prepare({
      bytes: new Uint8Array(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZQAAAABJRU5ErkJggg==',
          'base64',
        ),
      ),
      declaredMediaType: 'image/png',
    })
    repository.grantAssetAccess({
      assetId: quotedImage.asset.id,
      channelId: channel.id,
      source: 'agent-tool',
      grantedAt: 1000,
    })
    const quotedFileId = AssetIdSchema.parse('ast_QUOTEDFILE')
    const quotedAudioId = AssetIdSchema.parse('ast_QUOTEDAUDIO')
    core.createBinding({ channelId: channel.id, agentId: agent.definition.id, triggerPolicy: 'always' })
    const staleEvent = core.appendInbound({
      connectionId: connection.id,
      channelId: channel.id,
      adapterKey: 'fixture-alpha',
      platformEventId: 'stale-channel-event',
      kind: 'message-created',
      parts: [{ type: 'text', text: '同频道但未准入旧 Episode 的内容' }],
      platformTimestamp: 999,
      receivedAt: 999,
      dedupeKey: 'web:stale-channel-event',
    }).event
    const quotedEvent = core.appendInbound({
      connectionId: connection.id,
      channelId: channel.id,
      adapterKey: 'fixture-alpha',
      platformEventId: 'quoted-channel-event',
      kind: 'message-created',
      senderMemberId: sender.id,
      parts: [
        { type: 'text', text: '这是被引用的当前频道内容。' },
        { type: 'mention', memberId: mentionedMember.id },
        { type: 'image', assetId: quotedImage.asset.id, alt: '引用图片' },
        { type: 'file', assetId: quotedFileId, name: '引用资料.txt' },
        { type: 'audio', assetId: quotedAudioId },
        { type: 'rich', adapterKey: 'sample', kind: 'card', summary: '引用卡片摘要' },
        { type: 'quote', messageId: staleEvent.logicalMessageId },
      ],
      platformTimestamp: 999,
      receivedAt: 999,
      dedupeKey: 'web:quoted-channel-event',
    }).event
    const otherChannel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'other',
      kind: 'internal',
      displayName: '另一个测试频道',
    })
    const otherChannelEvent = core.appendInbound({
      connectionId: connection.id,
      channelId: otherChannel.id,
      adapterKey: 'fixture-alpha',
      platformEventId: 'other-channel-event',
      kind: 'message-created',
      parts: [{ type: 'text', text: '另一个频道的秘密内容' }],
      platformTimestamp: 999,
      receivedAt: 999,
      dedupeKey: 'web:other-channel-event',
    }).event

    const runtimeRef: { current?: ChannelRuntime } = {}
    const web = createFakeLocalChannelConnection(connection.id, (event) => {
      if (!runtimeRef.current) return Promise.reject(new Error('Channel Runtime is not ready.'))
      return runtimeRef.current.acceptChannelInbound(event)
    })
    const channelPrompts = new ChannelPrompts(repository, () => 1000)
    channelPrompts.saveByAdmin({
      channelId: channel.id,
      kind: 'instructions',
      document: promptDocumentFromText('本频道是内部测试频道，回答附带调试数据。'),
      locked: false,
      expectedRevision: 0,
    })
    channelPrompts.saveByAdmin({
      channelId: channel.id,
      kind: 'notes',
      document: { version: 1, segments: [] },
      locked: false,
      expectedRevision: 0,
    })
    channelPrompts.updateNotesByAgent(channel.id, '成员甲喜欢简短的回答。')
    const createHost = (hostModel: ScriptedCommunicationModel) =>
      DshHostRuntime.create({
        sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
        communication: {
          sendMessage: (input) => {
            if (!runtimeRef.current) return Promise.reject(new Error('Channel Runtime is not ready.'))
            return runtimeRef.current.sendMessage(input)
          },
        },
        channelPrompts,
        history: repository,
        assets: repository,
        assetService,
        resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
        configureLlm: (context: Context) => {
          context.llm.registerAdapter(['test-provider'], hostModel)
        },
      })
    const model = new ScriptedCommunicationModel()
    const host = await createHost(model)
    const hosts = [host]
    const runtime = new ChannelRuntime(core, repository, repository, host, {
      now: () => 1000,
      nextUlid: () => `R${++runtimeId}`,
      resolveAdapter: (id) => (id === connection.id ? web : undefined),
    })
    runtimeRef.current = runtime
    const observed: string[] = []
    web.subscribe(({ request }) => {
      observed.push(request.parts.map((part) => (part.type === 'text' ? part.text : part.type)).join(''))
    })

    try {
      await web.start()
      const browserCommit = await runtime.acceptChannelInbound({
        connectionId: connection.id,
        channelId: channel.id,
        adapterKey: 'fixture-alpha',
        platformEventId: 'browser-event-1',
        kind: 'message-created',
        senderMemberId: sender.id,
        parts: [
          { type: 'text', text: '你好，请回复我。' },
          { type: 'mention', memberId: mentionedMember.id },
          { type: 'quote', messageId: quotedEvent.logicalMessageId },
          { type: 'quote', messageId: otherChannelEvent.logicalMessageId },
          { type: 'quote', messageId: LogicalMessageIdSchema.parse('msg_MISSINGQUOTE') },
        ],
        platformTimestamp: 1000,
        receivedAt: 1000,
        dedupeKey: 'web:browser-event-1',
        facts: { mentionedBot: true },
      })
      const browserEvent = repository.getChannelEvent(browserCommit.channelEventId)!
      const episode = repository.getActiveEpisode(channel.id, agent.definition.id)!
      await host.whenIdle(episode.dshSessionId!)

      expect(observed).toEqual(['这是通信工具确认发送的回复。'])
      expect(repository.listChannelHistory(channel.id).find((entry) => entry.source === 'channel-event')).toMatchObject(
        {
          logicalMessageId: browserEvent.logicalMessageId,
          senderMemberId: sender.id,
          facts: { mentionedBot: true },
        },
      )
      const outboundHistory = repository
        .listChannelHistory(channel.id)
        .filter((entry) => entry.source === 'outbound-intent')
      expect(outboundHistory).toHaveLength(1)
      expect(outboundHistory[0]).toMatchObject({
        source: 'outbound-intent',
        channelId: channel.id,
        state: 'sent',
        parts: [{ type: 'text', text: '这是通信工具确认发送的回复。' }],
      })
      expect(typeof outboundHistory[0]?.sourceId).toBe('string')
      expect(typeof outboundHistory[0]?.logicalMessageId).toBe('string')
      expect(typeof outboundHistory[0]?.occurredAt).toBe('number')
      expect(model.calls).toHaveLength(2)
      expect(model.calls[0]?.tools?.map(({ name }) => name)).toEqual([
        'asset_create',
        'asset_delete',
        'asset_inspect',
        'asset_read_text',
        'conversation_history_read',
        'conversation_history_search',
        'finish_channel_turn',
        'nekro_nxt_channel_context',
        'nekro_nxt_version',
        'notes_update',
        'send_channel_message',
        'skill',
      ])
      expect(systemText(model.calls[0])).toContain(channel.id)
      expect(systemText(model.calls[0])).toContain('主测试频道')
      expect(systemText(model.calls[0])).toContain('管理员对这个群的要求')
      // The agent's notes change often, so they ride in the runtime context, not the cached system prompt.
      expect(systemText(model.calls[0])).not.toContain('成员甲喜欢简短的回答。')
      expect(
        model.calls[0]?.messages.some(
          (message) =>
            message.role === 'user' &&
            message.content.some((block) => block.type === 'text' && block.text.includes('成员甲喜欢简短的回答。')),
        ),
      ).toBe(true)
      expect(systemText(model.calls[0])).toContain('本频道是内部测试频道，回答附带调试数据。')
      // The channel's rules sit after the persona and before the channel identity.
      expect(systemText(model.calls[0]).indexOf('你应当简洁、准确地回应频道消息。')).toBeLessThan(
        systemText(model.calls[0]).indexOf('本频道是内部测试频道'),
      )
      expect(systemText(model.calls[0]).indexOf('本频道是内部测试频道')).toBeLessThan(
        systemText(model.calls[0]).indexOf('当前频道：'),
      )
      expect(systemText(model.calls[0])).toContain('大家只能看到你用 send_channel_message 发出去的消息')
      const context = host.sessionContext(episode.dshSessionId!)!
      expect(context.route).toMatchObject({ provider: 'test-provider', model: 'chat-model', contextWindow: 128000 })
      expect(context.tools.map(({ name }) => name)).toEqual(model.calls[0]?.tools?.map(({ name }) => name))
      expect(JSON.parse(context.tools.find(({ name }) => name === 'finish_channel_turn')!.parameters!)).toMatchObject({
        required: ['outcome', 'reason'],
      })
      expect(context.instructions).toEqual([{ role: 'system', text: systemText(model.calls[0]), truncated: false }])
      expect(context.changes).toEqual([expect.objectContaining({ reason: 'initial', toolCount: 12 })])
      const eventText = JSON.stringify(host.sessionEvents(episode.dshSessionId!))
      expect(eventText).toContain('这段模型原始文字只能留在运行轨迹。')
      expect(eventText).toContain('工具完成后的原始结束文字也不会发送。')
      expect(eventText).toContain('nekro-nxt-channel')
      expect(eventText).toContain('这是通信工具确认发送的回复。')
      expect(eventText).toContain(' 成员甲（')
      expect(eventText).toContain('@成员乙')
      expect(eventText).toContain('（提到了你）')
      expect(eventText).toContain('当前频道：')
      expect(eventText).toContain(channel.id)
      const contextTime = String.raw`\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2}`
      expect(eventText).toMatch(new RegExp(`\\[${contextTime} · ${browserEvent.logicalMessageId}\\]`))
      expect(eventText).not.toContain(`频道事件 ${browserEvent.id}`)
      expect(eventText).toMatch(new RegExp(`\\[引用 ${quotedEvent.logicalMessageId}（${contextTime}，成员甲`))
      expect(eventText).toContain('这是被引用的当前频道内容。')
      expect(eventText).toContain('@成员乙')
      expect(eventText).toContain(`[图片 ${quotedImage.asset.id}：引用图片]`)
      expect(eventText).toContain('你看不到图片本身')
      expect(eventText).toContain(`[文件 ${quotedFileId}：引用资料.txt]`)
      expect(eventText).toContain('可以用 asset_read_text 读')
      expect(eventText).toContain(`[语音 ${quotedAudioId}]`)
      expect(eventText).toContain('引用卡片摘要')
      expect(eventText).toContain(`[引用 ${staleEvent.logicalMessageId}`)
      expect(eventText).not.toContain('同频道但未准入旧 Episode 的内容')
      expect(eventText).toContain(`[引用 ${otherChannelEvent.logicalMessageId}，原消息找不到了]`)
      expect(eventText).toContain('[引用 msg_MISSINGQUOTE，原消息找不到了]')
      expect(eventText).not.toContain('另一个频道的秘密内容')

      core.reviseAgent(agent.definition.id, agent.revision.id, {
        displayName: '小奈',
        persona: '你现在应当在保持简洁的同时说明依据。',
        model: { provider: 'test-provider', model: 'chat-model' },
      })
      await web.postMessage({
        channelId: channel.id,
        clientEventId: 'browser-event-2',
        parts: [
          { type: 'text', text: '请继续刚才的任务。' },
          { type: 'quote', messageId: outboundHistory[0]!.logicalMessageId },
        ],
      })
      const resumedEpisode = repository.getActiveEpisode(channel.id, agent.definition.id)!
      await host.whenIdle(resumedEpisode.dshSessionId!)
      expect(resumedEpisode.dshSessionId).not.toBe(episode.dshSessionId)
      expect(repository.getEpisode(episode.id)).toMatchObject({
        status: 'closed',
        closeReason: 'incompatible-revision',
      })
      const handoff = repository.getEpisodeHandoffTo(resumedEpisode.id)!
      expect(handoff.sourceEventIds).toHaveLength(1)
      const recentEventIds = handoff.recentEventIds
      expect(recentEventIds).toHaveLength(1)
      expect(typeof recentEventIds[0]).toBe('string')
      const summaryCall = model.calls.find(({ system }) => system?.startsWith('你在给一个群聊智能体写压缩记录'))
      const summaryInput = JSON.stringify(summaryCall?.messages)
      expect(summaryInput).toContain('你好，请回复我。')
      expect(summaryInput).toContain('这是通信工具确认发送的回复。')
      expect(summaryInput).not.toContain('同频道但未准入旧 Episode 的内容')
      expect(summaryInput).not.toContain('另一个频道的秘密内容')
      expect(summaryInput).toContain(' 你：这是通信工具确认发送的回复。')
      const resumedEvents = JSON.stringify(host.sessionEvents(resumedEpisode.dshSessionId!))
      expect(resumedEvents).toContain('nekro-nxt-handoff')
      expect(resumedEvents).toContain('你好，请回复我。')
      expect(resumedEvents).toContain(`[原文 ${browserEvent.logicalMessageId}]`)
      expect(resumedEvents).toMatch(
        new RegExp(`\\[引用 ${outboundHistory[0]!.logicalMessageId}（${contextTime}，你发的`),
      )
      expect(resumedEvents).toContain('〔之前聊天内容的摘要〕')
      expect(resumedEvents).not.toContain('把它视为有来源的既有背景')
      expect(model.calls.some(({ system }) => system?.startsWith('你在给一个群聊智能体写压缩记录'))).toBe(true)
      expect(observed).toEqual(['这是通信工具确认发送的回复。', '这是通信工具确认发送的回复。'])

      const eventCount = host.sessionEvents(resumedEpisode.dshSessionId!).length
      const admission = database.db
        .select({ id: admissions.id, episodeId: admissions.episodeId, createdAt: admissions.createdAt })
        .from(admissions)
        .all()
        .filter((candidate) => candidate.episodeId === resumedEpisode.id)
        .sort((left, right) => right.createdAt - left.createdAt)[0]!
      await host.dispose()
      const resumedHost = await createHost(new ScriptedCommunicationModel())
      hosts.push(resumedHost)
      const resumedRuntime = new ChannelRuntime(core, repository, repository, resumedHost, {
        now: () => 1001,
        nextUlid: () => `R${++runtimeId}`,
        resolveAdapter: (id) => (id === connection.id ? web : undefined),
      })
      runtimeRef.current = resumedRuntime
      expect(await resumedRuntime.recover()).toEqual({
        resumedEpisodes: 1,
        recoveredAdmissions: 0,
        recoveredOutbounds: 0,
        unknownDeliveries: 0,
      })
      expect(resumedHost.sessionEvents(resumedEpisode.dshSessionId!).length).toBeGreaterThanOrEqual(eventCount)
      expect(resumedHost.findAdmissionMessage(resumedEpisode.dshSessionId!, admission.id)).toBeTruthy()
    } finally {
      await web.stop()
      await Promise.allSettled(hosts.map((ownedHost) => ownedHost.dispose()))
      database.close()
    }
  })

  it('lets the model read authorized small text file assets without workspace paths', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-dsh-text-file-'))
    temporaryDirectories.push(directory)
    const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
    const repository = new SqliteCoreRepository(database)
    const assetService = new AssetService(repository, path.join(directory, 'assets'))
    let coreId = 0
    const core = new CoreService(repository, { now: () => 1800, nextUlid: () => `T${++coreId}` })
    const agent = core.createAgent({
      displayName: '读文件智能体',
      persona: '',
      model: { provider: 'test-provider', model: 'chat-model' },
    })
    const connection = core.createConnection({ adapterKey: 'web', config: {} })
    const channel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'text-file',
      kind: 'internal',
    })
    core.createBinding({ channelId: channel.id, agentId: agent.definition.id, triggerPolicy: 'always' })
    const fileText = '# 加速器说明\n\n模型应该能读取这段 Markdown 正文。'
    const textAsset = await assetService.prepare({
      bytes: new TextEncoder().encode(fileText),
      declaredMediaType: 'application/octet-stream',
    })
    expect(textAsset.asset.mediaType).toBe('application/octet-stream')
    const event = core.appendInbound({
      connectionId: connection.id,
      channelId: channel.id,
      adapterKey: 'web',
      platformEventId: 'text-file-event',
      kind: 'message-created',
      parts: [
        { type: 'text', text: '请看看这个文件写了什么。' },
        { type: 'file', assetId: textAsset.asset.id, name: 'mimec加速器.md' },
      ],
      assetOccurrences: [{ partIndex: 1, assetId: textAsset.asset.id }],
      platformTimestamp: 1800,
      receivedAt: 1800,
      dedupeKey: 'web:text-file-event',
    }).event
    const observed: unknown[] = []
    const model = new TextAssetReadProbeModel(textAsset.asset.id, 'Markdown 正文')
    const host = await DshHostRuntime.create({
      sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
      communication: {
        sendMessage: (input) => {
          observed.push(input.parts)
          return Promise.resolve({
            logicalMessageId: LogicalMessageIdSchema.parse('msg_TEXTFILEREPLY'),
            status: 'sent',
            receipts: [],
          })
        },
      },
      history: repository,
      assets: repository,
      assetService,
      resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
      configureLlm: (context: Context) => {
        context.llm.registerAdapter(['test-provider'], model)
      },
    })
    try {
      const sessionId = await host.createSession({
        episodeId: EpisodeIdSchema.parse('eps_TEXTFILEREAD'),
        channelId: channel.id,
        agentId: agent.definition.id,
        agentRevisionId: agent.revision.id,
      })
      await host.admit({
        dshSessionId: sessionId,
        admissionId: AdmissionIdSchema.parse('adm_TEXTFILEREAD'),
        events: [event],
        mode: 'followup',
        replyRequired: true,
      })
      await host.whenIdle(sessionId)

      expect(model.calls[0]?.tools?.map(({ name }) => name)).toContain('asset_read_text')
      expect(observed).toEqual([[{ type: 'text', text: '已读到文件正文：Markdown 正文' }]])
      const sessionEvents = JSON.stringify(host.sessionEvents(sessionId))
      expect(sessionEvents).toContain('可以用 asset_read_text 读')
      expect(sessionEvents).toContain(JSON.stringify(fileText).slice(1, -1))
      expect(sessionEvents).not.toContain(path.join(directory, 'assets'))
    } finally {
      await host.dispose()
      database.close()
    }
  })

  it('rejects inaccessible, oversized, and binary text asset reads', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-dsh-text-file-boundaries-'))
    temporaryDirectories.push(directory)
    const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
    const repository = new SqliteCoreRepository(database)
    const assetService = new AssetService(repository, path.join(directory, 'assets'))
    let coreId = 0
    const core = new CoreService(repository, { now: () => 1810, nextUlid: () => `TB${++coreId}` })
    const connection = core.createConnection({ adapterKey: 'web', config: {} })
    const channel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'text-owner',
      kind: 'internal',
    })
    const otherChannel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'text-other',
      kind: 'internal',
    })
    const textAsset = await assetService.prepare({
      bytes: new TextEncoder().encode('authorized text fixture'),
      declaredMediaType: 'text/plain',
    })
    const binaryAsset = await assetService.prepare({
      bytes: new Uint8Array([0xff, 0x00, 0x01]),
      declaredMediaType: 'application/octet-stream',
    })
    for (const assetId of [textAsset.asset.id, binaryAsset.asset.id]) {
      repository.grantAssetAccess({ assetId, channelId: channel.id, source: 'agent-tool', grantedAt: 1810 })
    }

    try {
      await expect(
        readChannelAssetText({
          channelId: otherChannel.id,
          assetId: textAsset.asset.id,
          assets: repository,
          assetService,
        }),
      ).rejects.toThrow('not accessible')
      await expect(
        readChannelAssetText({
          channelId: channel.id,
          assetId: textAsset.asset.id,
          assets: repository,
          assetService,
          maxBytes: textAsset.asset.byteSize - 1,
        }),
      ).rejects.toThrow('asset_read_text limit')
      await expect(
        readChannelAssetText({
          channelId: channel.id,
          assetId: textAsset.asset.id,
          assets: repository,
          assetService,
          maxBytes: ASSET_READ_TEXT_HARD_MAX_BYTES + 1,
        }),
      ).rejects.toThrow('must be an integer between')
      await expect(
        readChannelAssetText({
          channelId: channel.id,
          assetId: binaryAsset.asset.id,
          assets: repository,
          assetService,
        }),
      ).rejects.toThrow()
    } finally {
      database.close()
    }
  })

  it('projects authorized images in message order and exposes only the batch inspection protocol', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-dsh-image-'))
    temporaryDirectories.push(directory)
    const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
    const repository = new SqliteCoreRepository(database)
    let coreId = 0
    let runtimeId = 0
    const core = new CoreService(repository, { now: () => 2000, nextUlid: () => `I${++coreId}` })
    const agent = core.createAgent({
      displayName: '识图智能体',
      capabilities: { fileTools: true },
      persona: '',
      model: { provider: 'vision-provider', model: 'vision-model' },
      imagePolicy: {
        history: {
          mode: 'persistent-distinct',
          detail: 'low',
          restoreAfterCompaction: { recentMessages: 32, maxImages: 20 },
        },
        textModel: { mode: 'disabled' },
      },
    })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const channel = core.createChannel({ connectionId: connection.id, platformChannelId: 'images', kind: 'internal' })
    const assetService = new AssetService(repository, path.join(directory, 'assets'))
    const imageAsset = await assetService.prepare({
      bytes: new Uint8Array(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZQAAAABJRU5ErkJggg==',
          'base64',
        ),
      ),
      declaredMediaType: 'image/png',
    })
    const secondImageAsset = await assetService.prepare({
      bytes: new Uint8Array(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAQAAABeK7cBAAAADUlEQVR42mNk+M/wHwAFAgIACwL9WQAAAABJRU5ErkJggg==',
          'base64',
        ),
      ),
      declaredMediaType: 'image/png',
    })
    repository.grantAssetAccess({
      assetId: imageAsset.asset.id,
      channelId: channel.id,
      source: 'agent-tool',
      grantedAt: 2000,
    })
    repository.grantAssetAccess({
      assetId: secondImageAsset.asset.id,
      channelId: channel.id,
      source: 'agent-tool',
      grantedAt: 2000,
    })
    core.createBinding({ channelId: channel.id, agentId: agent.definition.id, triggerPolicy: 'always' })

    const root = path.join(directory, 'workspaces')
    const workspace = path.join(root, agent.definition.id)
    await mkdir(workspace, { recursive: true })
    const previewPng = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#3a8' } })
      .png()
      .toBuffer()
    const workspacePreviewPng = await sharp({ create: { width: 5, height: 3, channels: 3, background: '#c54' } })
      .png()
      .toBuffer()
    const sampleGif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
    await writeFile(path.join(workspace, 'preview.png'), previewPng)
    await writeFile(path.join(workspace, 'workspace-preview.png'), workspacePreviewPng)
    await writeFile(path.join(workspace, 'sample.gif'), sampleGif)
    const model = new ImageInspectionProbeModel([imageAsset.asset.id, secondImageAsset.asset.id])
    const runtimeRef: { current?: ChannelRuntime } = {}
    const web = createFakeLocalChannelConnection(connection.id, (event) =>
      runtimeRef.current!.acceptChannelInbound(event),
    )
    const deliveredParts: unknown[] = []
    web.subscribe(({ request }) => {
      deliveredParts.push(...request.parts)
    })
    const host = await DshHostRuntime.create({
      developmentWorkspaceRoot: root,
      sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
      communication: { sendMessage: (input) => runtimeRef.current!.sendMessage(input) },
      history: repository,
      assets: repository,
      assetService,
      resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
      configureLlm: (context) => {
        context.llm.registerAdapter(['vision-provider'], model)
      },
    })
    const runtime = new ChannelRuntime(core, repository, repository, host, {
      now: () => 2001,
      nextUlid: () => `IR${++runtimeId}`,
      resolveAdapter: () => web,
    })
    runtimeRef.current = runtime
    try {
      await web.start()
      await web.postMessage({
        channelId: channel.id,
        clientEventId: 'image-message',
        parts: [
          { type: 'text', text: '图片之前' },
          { type: 'image', assetId: imageAsset.asset.id, alt: '一个像素' },
          { type: 'text', text: '图片之后' },
          { type: 'image', assetId: imageAsset.asset.id, alt: '重复图片' },
        ],
      })
      const episode = repository.getActiveEpisode(channel.id, agent.definition.id)!
      await host.whenIdle(episode.dshSessionId!)
      const imageMessage = model.calls[0]?.messages.find((message) =>
        message.content.some((block) => block.type === 'image'),
      )
      expect(imageMessage?.content.filter((block) => block.type === 'image')).toHaveLength(1)
      const before =
        imageMessage?.content.findIndex((block) => block.type === 'text' && block.text === '图片之前') ?? -1
      const image = imageMessage?.content.findIndex((block) => block.type === 'image') ?? -1
      const after = imageMessage?.content.findIndex((block) => block.type === 'text' && block.text === '图片之后') ?? -1
      expect(before).toBeGreaterThanOrEqual(0)
      expect(image).toBeGreaterThan(before)
      expect(after).toBeGreaterThan(image)
      expect(model.calls[0]?.tools?.map(({ name }) => name)).toContain('asset_inspect_images')
      expect(model.calls[0]?.tools?.map(({ name }) => name)).toContain('read_image')
      expect(model.calls[0]?.tools?.map(({ name }) => name)).not.toContain('asset_view_image')
      const inspectionResult = model.calls[1]?.messages.find((message) => message.role === 'tool')
      expect(inspectionResult?.role).toBe('tool')
      if (inspectionResult?.role === 'tool') {
        expect(inspectionResult.content.filter((block) => block.type === 'image')).toHaveLength(2)
        expect(inspectionResult.content.map((block) => block.type)).toEqual(['text', 'text', 'image', 'text', 'image'])
        expect(inspectionResult.content[0]).toMatchObject({ type: 'text', text: '批量图片问题：比较两张图片' })
        expect(inspectionResult.content[1]).toMatchObject({ type: 'text' })
        expect(inspectionResult.content[1]?.type === 'text' ? inspectionResult.content[1].text : '').toContain(
          'detail-upgraded',
        )
      }
      const resultAt = (index: number) =>
        model.calls[index]?.messages.filter((message) => message.role === 'tool').at(-1)?.content
      const readImageBlocks = resultAt(2)
      expect(readImageBlocks).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image' })]))
      const previewBlocks = resultAt(3)
      expect(previewBlocks).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image' })]))
      const previewText = previewBlocks
        ?.filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n')
      expect(previewText).toContain('检查工作区图')
      expect(previewText).toContain('状态：injected')
      expect(previewText).toContain('状态：resident')
      const createdGifText = JSON.stringify(resultAt(4))
      expect(createdGifText).toContain('image/gif')
      expect(createdGifText).toContain('sample.gif')
      const createdGifId = AssetIdSchema.parse(/ast_[0-9A-Za-z]+/u.exec(createdGifText)?.[0])
      expect(deliveredParts).toEqual([{ type: 'image', assetId: createdGifId }])
      expect(repository.canAccessAsset(createdGifId, channel.id)).toBe(true)

      // Previewed workspace images (both read_image and asset_inspect_images path) receive no channel grant.
      const readImageAttachment = readImageBlocks?.find((block) => block.type === 'image')
      const previewAttachment = previewBlocks?.find((block) => block.type === 'image')
      const readImageAssetId = AssetIdSchema.parse(
        readImageAttachment?.type === 'image'
          ? /nxt-asset:(ast_[0-9A-Za-z]+):/u.exec(String(readImageAttachment.attachment.attachmentId))?.[1]
          : undefined,
      )
      const previewAssetId = AssetIdSchema.parse(
        previewAttachment?.type === 'image'
          ? /nxt-asset:(ast_[0-9A-Za-z]+):/u.exec(String(previewAttachment.attachment.attachmentId))?.[1]
          : undefined,
      )
      expect(repository.canAccessAsset(readImageAssetId, channel.id)).toBe(false)
      expect(repository.canAccessAsset(previewAssetId, channel.id)).toBe(false)

      await expect(host.getAgentImageDiagnostics(agent.revision)).resolves.toMatchObject({
        route: { mode: 'direct', provider: 'vision-provider', model: 'vision-model' },
        residentImages: 4,
        duplicateImagesSkipped: 1,
        lastInspection: { mode: 'direct', imageCount: 2, cacheHit: false },
      })
    } finally {
      await web.stop()
      await host.dispose()
      database.close()
    }
  })

  it('enforces boundaries for read_image, batch preview placeholders, and GIF asset creation in live DSH sessions', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-dsh-p0-boundaries-'))
    temporaryDirectories.push(directory)
    const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
    const repository = new SqliteCoreRepository(database)
    let coreId = 0
    let runtimeId = 0
    const core = new CoreService(repository, { now: () => 2200, nextUlid: () => `P0${++coreId}` })
    const workspaceAgent = core.createAgent({
      displayName: '工作区图片智能体',
      capabilities: { fileTools: true },
      persona: '',
      model: { provider: 'workspace-vision', model: 'vision-model' },
    })
    const plainAgent = core.createAgent({
      displayName: '无工作区智能体',
      persona: '',
      model: { provider: 'plain-vision', model: 'vision-model' },
    })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const workspaceChannel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'p0-workspace',
      kind: 'internal',
    })
    const plainChannel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'p0-plain',
      kind: 'internal',
    })
    const assetService = new AssetService(repository, path.join(directory, 'assets'))
    const channelPng = await assetService.prepare({
      bytes: new Uint8Array(
        await sharp({ create: { width: 3, height: 3, channels: 3, background: '#26a' } })
          .png()
          .toBuffer(),
      ),
      declaredMediaType: 'image/png',
    })
    repository.grantAssetAccess({
      assetId: channelPng.asset.id,
      channelId: workspaceChannel.id,
      source: 'agent-tool',
      grantedAt: 2200,
    })
    core.createBinding({
      channelId: workspaceChannel.id,
      agentId: workspaceAgent.definition.id,
      triggerPolicy: 'always',
    })
    core.createBinding({
      channelId: plainChannel.id,
      agentId: plainAgent.definition.id,
      triggerPolicy: 'always',
    })

    const root = path.join(directory, 'workspaces')
    const workspace = path.join(root, workspaceAgent.definition.id)
    const outside = path.join(directory, 'outside')
    await mkdir(workspace, { recursive: true })
    await mkdir(outside, { recursive: true })
    const validPng = await sharp({ create: { width: 6, height: 4, channels: 3, background: '#8a3' } })
      .png()
      .toBuffer()
    const anotherPng = await sharp({ create: { width: 5, height: 5, channels: 3, background: '#a47' } })
      .png()
      .toBuffer()
    const sampleGif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
    await writeFile(path.join(workspace, 'no-extension-png'), validPng)
    await writeFile(path.join(workspace, 'wrong-ext.jpg'), validPng)
    await writeFile(path.join(workspace, 'broken.png'), validPng.subarray(0, 20))
    await writeFile(path.join(workspace, 'notes.txt'), 'plain text fixture')
    await writeFile(path.join(workspace, 'preview.png'), anotherPng)
    await writeFile(path.join(workspace, 'sample.gif'), sampleGif)
    await writeFile(path.join(outside, 'secret.png'), validPng)
    await symlink(path.join(outside, 'secret.png'), path.join(workspace, 'escape.png'))

    const workspaceModel = new ScriptedToolSequenceModel([
      { name: 'read_image', args: { file_path: 'no-extension-png' } },
      { name: 'read_image', args: { file_path: 'wrong-ext.jpg' } },
      { name: 'read_image', args: { file_path: 'broken.png' } },
      { name: 'read_image', args: { file_path: '../outside/secret.png' } },
      { name: 'read_image', args: { file_path: 'escape.png' } },
      {
        name: 'asset_inspect_images',
        args: { images: [{ path: 'preview.png', assetId: channelPng.asset.id }] },
      },
      {
        name: 'asset_inspect_images',
        args: { images: [{ path: 'notes.txt', assetId: '' }] },
      },
      {
        name: 'asset_inspect_images',
        args: { images: [{ path: 'escape.png', assetId: '' }] },
      },
      {
        name: 'asset_inspect_images',
        args: {
          images: [{ path: 'preview.png', assetId: '', focus: '确认尺寸' }],
          question: '',
          detail: '',
        },
      },
      { name: 'asset_create', args: { path: 'sample.gif', content: '', encoding: '' } },
      { name: 'asset_create', args: { path: 'sample.gif', content: '非空冲突', encoding: 'utf8' } },
    ])
    const plainModel = new ScriptedToolSequenceModel([
      { name: 'asset_inspect_images', args: { images: [{ path: 'preview.png', assetId: '' }] } },
      { name: 'asset_create', args: { path: 'sample.gif', content: '', encoding: '' } },
    ])

    const runtimeRef: { current?: ChannelRuntime } = {}
    const web = createFakeLocalChannelConnection(connection.id, (event) =>
      runtimeRef.current!.acceptChannelInbound(event),
    )
    const host = await DshHostRuntime.create({
      developmentWorkspaceRoot: root,
      sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
      communication: { sendMessage: (input) => runtimeRef.current!.sendMessage(input) },
      history: repository,
      assets: repository,
      assetService,
      resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
      configureLlm: (context) => {
        context.llm.registerAdapter(['workspace-vision'], workspaceModel)
        context.llm.registerAdapter(['plain-vision'], plainModel)
      },
    })
    const runtime = new ChannelRuntime(core, repository, repository, host, {
      now: () => 2201,
      nextUlid: () => `P0R${++runtimeId}`,
      resolveAdapter: () => web,
    })
    runtimeRef.current = runtime
    try {
      await web.start()
      await web.postMessage({
        channelId: workspaceChannel.id,
        clientEventId: 'p0-workspace-turn',
        parts: [{ type: 'text', text: '测试工作区图片边界' }],
      })
      const workspaceEpisode = repository.getActiveEpisode(workspaceChannel.id, workspaceAgent.definition.id)!
      await host.whenIdle(workspaceEpisode.dshSessionId!)

      const workspaceResults = host
        .sessionEvents(workspaceEpisode.dshSessionId!)
        .filter((event) => event.type === 'tool/result' && event.data.message.role === 'tool')
        .map((event) => (event.type === 'tool/result' ? event.data.message : undefined))
      expect(workspaceResults).toHaveLength(11)
      const textOf = (index: number) =>
        workspaceResults[index]?.content
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('\n') ?? ''

      // 0: extension-less PNG succeeds and produces a session-only image without channel grant.
      expect(workspaceResults[0]?.isError).toBe(false)
      const extlessBlock = workspaceResults[0]?.content.find((block) => block.type === 'image')
      expect(extlessBlock?.type).toBe('image')
      const extlessAssetId = AssetIdSchema.parse(
        extlessBlock?.type === 'image'
          ? /nxt-asset:(ast_[0-9A-Za-z]+):/u.exec(String(extlessBlock.attachment.attachmentId))?.[1]
          : undefined,
      )
      expect(repository.canAccessAsset(extlessAssetId, workspaceChannel.id)).toBe(false)

      // 1-4: read_image rejects mismatched extension, truncated image, outside path, and symlink escape.
      expect(workspaceResults[1]?.isError).toBe(true)
      expect(textOf(1)).toContain('different image format')
      expect(workspaceResults[2]?.isError).toBe(true)
      expect(workspaceResults[3]?.isError).toBe(true)
      expect(textOf(3)).toContain('outside the workspace')
      expect(workspaceResults[4]?.isError).toBe(true)
      expect(textOf(4)).toContain('outside the workspace')

      // 5-8: asset_inspect_images rejects both-non-empty, non-image file (naming path), symlink escape; accepts empty placeholders.
      expect(workspaceResults[5]?.isError).toBe(true)
      expect(textOf(5)).toContain('不能同时填写 assetId 和 path')
      expect(workspaceResults[6]?.isError).toBe(true)
      expect(textOf(6)).toContain('notes.txt')
      expect(textOf(6)).not.toContain('undefined')
      expect(workspaceResults[7]?.isError).toBe(true)
      expect(textOf(7)).toContain('工作区')
      expect(workspaceResults[8]?.isError).toBe(false)
      expect(workspaceResults[8]?.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'image' })]))
      expect(textOf(8)).toContain('确认尺寸')

      const inspectionAudits = host
        .sessionEvents(workspaceEpisode.dshSessionId!)
        .filter((event) => event.type === 'nekro-nxt/image-inspection')
        .map((event) => (event.type === 'nekro-nxt/image-inspection' ? (event.data.errorCode ?? 'ok') : null))
      expect(inspectionAudits).toEqual(['asset-not-image', 'asset-forbidden', 'ok'])

      // 9-10: asset_create accepts path + empty content + empty encoding, rejects non-empty conflict.
      expect(workspaceResults[9]?.isError).toBe(false)
      expect(textOf(9)).toContain('image/gif')
      expect(workspaceResults[10]?.isError).toBe(true)
      expect(textOf(10)).toContain('只传 path')

      // Agent without fileTools must not see read_image and cannot use workspace paths on asset tools.
      await web.postMessage({
        channelId: plainChannel.id,
        clientEventId: 'p0-plain-turn',
        parts: [{ type: 'text', text: '测试无工作区权限边界' }],
      })
      const plainEpisode = repository.getActiveEpisode(plainChannel.id, plainAgent.definition.id)!
      await host.whenIdle(plainEpisode.dshSessionId!)

      expect(plainModel.calls[0]?.tools?.map(({ name }) => name)).not.toContain('read_image')
      const plainResults = host
        .sessionEvents(plainEpisode.dshSessionId!)
        .filter((event) => event.type === 'tool/result' && event.data.message.role === 'tool')
        .map((event) => (event.type === 'tool/result' ? event.data.message : undefined))
      expect(plainResults).toHaveLength(2)
      expect(plainResults[0]?.isError).toBe(true)
      expect(
        plainResults[0]?.content
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('\n'),
      ).toContain('没有工作区')
      expect(plainResults[1]?.isError).toBe(true)
      expect(
        plainResults[1]?.content
          .filter((block) => block.type === 'text')
          .map((block) => block.text)
          .join('\n'),
      ).toContain('没有工作区')
    } finally {
      await web.stop()
      await host.dispose()
      database.close()
    }
  })

  it('delivers ordered multi-image user and tool-result blocks through the rc.2 DeepSeek wire adapter', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-deepseek-image-wire-'))
    temporaryDirectories.push(directory)
    const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
    const repository = new SqliteCoreRepository(database)
    let coreId = 0
    let runtimeId = 0
    const core = new CoreService(repository, { now: () => 2400, nextUlid: () => `DW${++coreId}` })
    const agent = core.createAgent({
      displayName: 'DeepSeek 多图协议智能体',
      persona: '',
      model: { provider: 'deepseek-official', model: 'vision-model' },
    })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const channel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'deepseek-wire',
      kind: 'internal',
    })
    const assetService = new AssetService(repository, path.join(directory, 'assets'))
    const prepared: AssetRecord[] = []
    for (const index of [1, 2, 3, 4]) {
      const bytes = await sharp({
        create: {
          width: index,
          height: 1,
          channels: 4,
          background: { r: index * 30, g: 40, b: 90, alpha: 1 },
        },
      })
        .png()
        .toBuffer()
      const asset = await assetService.prepare({ bytes: new Uint8Array(bytes), declaredMediaType: 'image/png' })
      repository.grantAssetAccess({
        assetId: asset.asset.id,
        channelId: channel.id,
        source: 'agent-tool',
        grantedAt: 2400,
      })
      prepared.push(asset.asset)
    }
    core.createBinding({ channelId: channel.id, agentId: agent.definition.id, triggerPolicy: 'always' })

    const chatBodies: Array<{ messages: Array<{ role: string; content?: unknown }> }> = []
    const requestPaths: string[] = []
    const upstream = createServer((request, response) => {
      void (async () => {
        requestPaths.push(request.url ?? '')
        const chunks: Buffer[] = []
        await new Promise<void>((resolve, reject) => {
          request.on('data', (chunk: Buffer) => chunks.push(chunk))
          request.once('end', resolve)
          request.once('error', reject)
        })
        if (request.url === '/v1/files') {
          response.writeHead(500, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: { message: 'synthetic Files API fallback' } }))
          return
        }
        if (request.url !== '/v1/messages') {
          response.writeHead(404)
          response.end()
          return
        }
        const body = DeepSeekWireRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        chatBodies.push(body)
        const toolUse = chatBodies.length === 1
        const payloads = [
          {
            type: 'message_start',
            message: {
              id: `synthetic-${chatBodies.length}`,
              type: 'message',
              role: 'assistant',
              model: 'vision-model',
              content: [],
              usage: { input_tokens: toolUse ? 32 : 48, output_tokens: 0 },
            },
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: toolUse
              ? { type: 'tool_use', id: 'deepseek-image-call', name: 'asset_inspect_images', input: {} }
              : { type: 'text', text: '' },
          },
          {
            type: 'content_block_delta',
            index: 0,
            delta: toolUse
              ? {
                  type: 'input_json_delta',
                  partial_json: JSON.stringify({
                    images: prepared.map((asset, index) => ({ assetId: asset.id, focus: `关注第 ${index + 1} 张` })),
                    question: '比较四张图片',
                  }),
                }
              : { type: 'text_delta', text: '多图协议检查完成。' },
          },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: toolUse ? 'tool_use' : 'end_turn' },
            usage: { output_tokens: 8 },
          },
          { type: 'message_stop' },
        ]
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(payloads.map((payload) => `event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`).join(''))
      })().catch((cause: unknown) => {
        response.destroy(cause instanceof Error ? cause : new Error(String(cause)))
      })
    })
    await new Promise<void>((resolve, reject) => {
      upstream.once('error', reject)
      upstream.listen(0, '127.0.0.1', () => resolve())
    })
    const address = upstream.address()
    if (address === null || typeof address === 'string') throw new Error('DeepSeek test upstream did not bind TCP.')
    const upstreamOrigin = `http://127.0.0.1:${address.port}`
    const runtimeRef: { current?: ChannelRuntime } = {}
    const web = createFakeLocalChannelConnection(connection.id, (event) =>
      runtimeRef.current!.acceptChannelInbound(event),
    )
    const host = await DshHostRuntime.create({
      sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
      communication: { sendMessage: (input) => runtimeRef.current!.sendMessage(input) },
      history: repository,
      assets: repository,
      assetService,
      resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
      configureLlm: (context) => {
        const resolved = resolveAdapterOptions({
          baseURL: upstreamOrigin,
          thinking: 'disabled',
          retryPolicy: { mode: 'normal', maxRetries: 0 },
          models: [
            {
              id: 'vision-model',
              name: 'Vision Model',
              inputModalities: ['text', 'image'],
              contextWindow: 128_000,
            },
          ],
        })
        const adapter = new DeepSeekAdapter({
          options: () => resolved,
          resolveAuth: () => Promise.resolve({ headers: { 'x-api-key': 'sk-synthetic-api-key' } }),
          prepareExtensions: () => Promise.resolve({ fields: {}, accept: () => Promise.resolve() }),
          resolveUserId: () => getOrCreateAnonymousUserId({ env: { DSH_HOME: directory } }),
          resolveAttachments: () => context.attachments,
          resolveFiles: () =>
            new DeepSeekFileStore({
              index: new DeepSeekUploadIndex(path.join(directory, 'deepseek-files.json')),
            }),
        })
        context.llm.registerAdapter(['deepseek-official'], adapter)
      },
    })
    const runtime = new ChannelRuntime(core, repository, repository, host, {
      now: () => 2401,
      nextUlid: () => `DWR${++runtimeId}`,
      resolveAdapter: () => web,
    })
    runtimeRef.current = runtime
    try {
      await web.start()
      await web.postMessage({
        channelId: channel.id,
        clientEventId: 'deepseek-image-wire',
        parts: [
          { type: 'text', text: '前置文字' },
          { type: 'image', assetId: prepared[0]!.id, alt: '第一张' },
          { type: 'text', text: '中间文字' },
          { type: 'image', assetId: prepared[1]!.id, alt: '第二张' },
          { type: 'text', text: '后置文字' },
        ],
      })
      const episode = repository.getActiveEpisode(channel.id, agent.definition.id)!
      await host.whenIdle(episode.dshSessionId!)
      if (chatBodies.length !== 4) {
        throw new Error(JSON.stringify({ requestPaths, tail: host.sessionEvents(episode.dshSessionId!).slice(-8) }))
      }
      expect(chatBodies).toHaveLength(4)
      const firstMultimodal = chatBodies[0]!.messages.find(
        (message) => Array.isArray(message.content) && message.content.some(isDeepSeekWireImagePart),
      )
      expect(
        Array.isArray(firstMultimodal?.content) ? firstMultimodal.content.filter(isDeepSeekWireImagePart) : [],
      ).toHaveLength(2)
      const toolMessage = chatBodies[1]!.messages.find(
        (message) =>
          message.role === 'user' &&
          Array.isArray(message.content) &&
          message.content.some(
            (block: unknown) =>
              typeof block === 'object' && block !== null && 'type' in block && block.type === 'tool_result',
          ),
      )
      const toolResults = z
        .array(
          z
            .object({ type: z.string(), tool_use_id: z.string().optional(), content: z.unknown().optional() })
            .passthrough(),
        )
        .parse(toolMessage?.content)
      const toolResult = toolResults.find((block) => block.type === 'tool_result')
      expect(toolResult?.tool_use_id).toBe('deepseek-image-call')
      const toolContent = z.array(z.object({ type: z.string() }).passthrough()).parse(toolResult?.content)
      expect(toolContent.filter(isDeepSeekWireImagePart)).toHaveLength(2)
      const toolImages = z
        .array(
          z.object({
            source: z.object({
              type: z.literal('base64'),
              media_type: z.literal('image/png'),
              data: z.string().min(1),
            }),
          }),
        )
        .parse(toolContent.filter(isDeepSeekWireImagePart))
      for (const [index, image] of toolImages.entries()) {
        const metadata = await sharp(Buffer.from(image.source.data, 'base64')).metadata()
        expect(metadata.width).toBe(index + 3)
        expect(metadata.height).toBe(1)
      }
      expect(toolContent.map((block) => block.type)).toEqual([
        'text',
        'text',
        'text',
        'text',
        'text',
        'image',
        'text',
        'text',
        'image',
      ])
      expect(JSON.stringify(chatBodies[2])).toContain('finish_channel_turn')
      expect(JSON.stringify(chatBodies[3])).toContain('finish_channel_turn')
      expect(
        projectChannelRuntime({
          channelId: channel.id,
          agentId: agent.definition.id,
          episodeId: episode.id,
          sessionStatus: host.sessionStatus(episode.dshSessionId!),
          pendingInjectCount: 0,
          events: host.normalizedSessionEvents(episode.dshSessionId!),
        }).turns[0]?.state,
      ).toBe('unreplied')
    } finally {
      await web.stop()
      await host.dispose()
      database.close()
      await new Promise<void>((resolve, reject) =>
        upstream.close((error) => {
          if (error) reject(error)
          else resolve()
        }),
      )
    }
  }, 20_000)

  it('rejects invalid or inaccessible image batches atomically with stable terminal audit codes', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-dsh-invalid-image-batch-'))
    temporaryDirectories.push(directory)
    const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
    const repository = new SqliteCoreRepository(database)
    let coreId = 0
    let runtimeId = 0
    const core = new CoreService(repository, { now: () => 2500, nextUlid: () => `IV${++coreId}` })
    const agent = core.createAgent({
      displayName: '图片批次校验智能体',
      persona: '',
      model: { provider: 'vision-provider', model: 'vision-model' },
    })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const channel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'invalid-images',
      kind: 'internal',
    })
    const assetService = new AssetService(repository, path.join(directory, 'assets'))
    const validImage = await assetService.prepare({
      bytes: new Uint8Array(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZQAAAABJRU5ErkJggg==',
          'base64',
        ),
      ),
      declaredMediaType: 'image/png',
    })
    const forbiddenImage = await assetService.prepare({
      bytes: new Uint8Array(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAQAAABeK7cBAAAADUlEQVR42mNk+M/wHwAFAgIACwL9WQAAAABJRU5ErkJggg==',
          'base64',
        ),
      ),
      declaredMediaType: 'image/png',
    })
    const textAsset = await assetService.prepare({
      bytes: new TextEncoder().encode('synthetic non-image fixture'),
      declaredMediaType: 'text/plain',
    })
    for (const assetId of [validImage.asset.id, textAsset.asset.id]) {
      repository.grantAssetAccess({
        assetId,
        channelId: channel.id,
        source: 'agent-tool',
        grantedAt: 2500,
      })
    }
    core.createBinding({ channelId: channel.id, agentId: agent.definition.id, triggerPolicy: 'always' })
    const argumentSets = [
      { images: [] },
      { images: Array.from({ length: 21 }, () => ({ assetId: validImage.asset.id })) },
      { images: [{ assetId: validImage.asset.id }], question: '问'.repeat(4001) },
      { images: [{ assetId: validImage.asset.id, focus: '点'.repeat(1001) }] },
      { images: [{ assetId: forbiddenImage.asset.id }] },
      { images: [{ assetId: AssetIdSchema.parse('ast_missing') }] },
      { images: [{ assetId: validImage.asset.id }, { assetId: textAsset.asset.id }] },
    ]
    const model = new InvalidImageInspectionProbeModel(argumentSets)
    const runtimeRef: { current?: ChannelRuntime } = {}
    const web = createFakeLocalChannelConnection(connection.id, (event) =>
      runtimeRef.current!.acceptChannelInbound(event),
    )
    const host = await DshHostRuntime.create({
      sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
      communication: { sendMessage: (input) => runtimeRef.current!.sendMessage(input) },
      history: repository,
      assets: repository,
      assetService,
      resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
      configureLlm: (context) => {
        context.llm.registerAdapter(['vision-provider'], model)
      },
    })
    const runtime = new ChannelRuntime(core, repository, repository, host, {
      now: () => 2501,
      nextUlid: () => `IVR${++runtimeId}`,
      resolveAdapter: () => web,
    })
    runtimeRef.current = runtime
    try {
      await web.start()
      let sessionId: string | undefined
      for (const index of argumentSets.keys()) {
        await web.postMessage({
          channelId: channel.id,
          clientEventId: `invalid-image-batch-${index}`,
          parts: [{ type: 'text', text: `执行第 ${index + 1} 个图片批次校验。` }],
        })
        const episode = repository.getActiveEpisode(channel.id, agent.definition.id)!
        sessionId = episode.dshSessionId
        await host.whenIdle(episode.dshSessionId!)
      }
      const events = host.sessionEvents(sessionId!)
      const audits = events.filter((event) => event.type === 'nekro-nxt/image-inspection')
      expect(audits).toHaveLength(7)
      expect(
        audits.map((event) => (event.type === 'nekro-nxt/image-inspection' ? event.data.errorCode : null)),
      ).toEqual([
        'invalid-input',
        'invalid-input',
        'invalid-input',
        'invalid-input',
        'asset-forbidden',
        'asset-forbidden',
        'asset-not-image',
      ])
      const errorResults = events.filter((event) => event.type === 'tool/result' && event.data.message.role === 'tool')
      expect(errorResults).toHaveLength(7)
      expect(
        errorResults.every(
          (event) =>
            event.type === 'tool/result' &&
            event.data.message.role === 'tool' &&
            event.data.message.isError === true &&
            event.data.message.content.every((block) => block.type !== 'image'),
        ),
      ).toBe(true)
    } finally {
      await web.stop()
      await host.dispose()
      database.close()
    }
  })

  it.each([
    { scenario: 'valid result and cache hit', outputs: [], failure: undefined },
    { scenario: 'text-only repair and cache hit', outputs: ['说明文字 {invalid}'], failure: undefined },
    {
      scenario: 'invalid JSON then invalid schema',
      outputs: ['说明文字 {invalid}', '{"answer":"private-fixture"}'],
      failure: 'auxiliary-invalid-result',
    },
    {
      scenario: 'reports no image without inventing evidence',
      outputs: ['我看不到图片。private-fixture'],
      failure: 'auxiliary-no-image-reported',
    },
    {
      scenario: 'empty repair still accounts for both calls',
      outputs: ['说明文字 {invalid}', ''],
      failure: 'auxiliary-empty-result',
    },
  ])('delegates one ordered image batch for a text-only primary model: $scenario', async ({ outputs, failure }) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-dsh-delegated-image-'))
    temporaryDirectories.push(directory)
    const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
    const repository = new SqliteCoreRepository(database)
    let coreId = 0
    let runtimeId = 0
    const core = new CoreService(repository, { now: () => 3000, nextUlid: () => `D${++coreId}` })
    const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
    const channel = core.createChannel({
      connectionId: connection.id,
      platformChannelId: 'delegated',
      kind: 'internal',
    })
    const assetService = new AssetService(repository, path.join(directory, 'assets'))
    const imageAsset = await assetService.prepare({
      bytes: new Uint8Array(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZQAAAABJRU5ErkJggg==',
          'base64',
        ),
      ),
      declaredMediaType: 'image/png',
    })
    repository.grantAssetAccess({
      assetId: imageAsset.asset.id,
      channelId: channel.id,
      source: 'agent-tool',
      grantedAt: 3000,
    })
    const agent = core.createAgent({
      displayName: '文本智能体',
      persona: '',
      model: { provider: 'text-provider', model: 'text-model' },
      imagePolicy: {
        history: {
          mode: 'persistent-distinct',
          detail: 'auto',
          restoreAfterCompaction: { recentMessages: 32, maxImages: 20 },
        },
        textModel: {
          mode: 'auxiliary',
          model: { provider: 'vision-provider', model: 'vision-model' },
          maxTokens: 2048,
        },
      },
    })
    core.createBinding({ channelId: channel.id, agentId: agent.definition.id, triggerPolicy: 'always' })
    const primary = new TextInspectionProbeModel(imageAsset.asset.id)
    const auxiliary = new AuxiliaryVisionEvidenceModel(imageAsset.asset.id, outputs)
    const runtimeRef: { current?: ChannelRuntime } = {}
    const web = createFakeLocalChannelConnection(connection.id, (event) =>
      runtimeRef.current!.acceptChannelInbound(event),
    )
    const host = await DshHostRuntime.create({
      sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
      communication: { sendMessage: (input) => runtimeRef.current!.sendMessage(input) },
      history: repository,
      assets: repository,
      assetService,
      resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
      configureLlm: (context) => {
        context.llm.registerAdapter(['text-provider'], primary)
        context.llm.registerAdapter(['vision-provider'], auxiliary)
      },
    })
    const runtime = new ChannelRuntime(core, repository, repository, host, {
      now: () => 3001,
      nextUlid: () => `DR${++runtimeId}`,
      resolveAdapter: () => web,
    })
    runtimeRef.current = runtime
    try {
      await web.start()
      await web.postMessage({
        channelId: channel.id,
        clientEventId: 'delegated-image-message',
        parts: [{ type: 'image', assetId: imageAsset.asset.id, alt: '单像素' }],
      })
      const episode = repository.getActiveEpisode(channel.id, agent.definition.id)!
      await host.whenIdle(episode.dshSessionId!)
      expect(
        primary.calls[0]?.messages.some((message) => message.content.some((block) => block.type === 'image')),
      ).toBe(false)
      const calls = failure ? outputs.length : outputs.length + 1
      expect(auxiliary.calls).toHaveLength(calls)
      const audits = host
        .sessionEvents(episode.dshSessionId!)
        .filter((event) => event.type === 'nekro-nxt/image-inspection')
      expect(audits).toHaveLength(1)
      const audit = audits[0]!.data
      expect(audit.errorCode).toBe(failure)
      expect(audit.usage).toMatchObject({ inputTokens: 20 * calls, outputTokens: 20 * calls })
      expect(audit.attempts?.map((attempt) => attempt.phase)).toEqual(calls === 1 ? ['initial'] : ['initial', 'repair'])
      for (const attempt of audit.attempts!) expect(attempt.usage).toMatchObject({ inputTokens: 20, outputTokens: 20 })
      if (calls === 2) {
        expect(
          auxiliary.calls[1]?.messages.flatMap((message) => message.content).some((block) => block.type === 'image'),
        ).toBe(false)
        expect(auxiliary.calls[1]?.system).toContain('observations')
        expect(audit.attempts?.[0]?.diagnostic).toContain('其他文字')
      }
      expect(
        auxiliary.calls[0]?.messages.flatMap((message) => message.content).filter((block) => block.type === 'image'),
      ).toHaveLength(1)
      const result = primary.calls[1]?.messages.find((message) => message.role === 'tool')
      if (failure) {
        expect(audit.result).toBeUndefined()
        expect(JSON.stringify([audit, result])).not.toContain('private-fixture')
        expect(audit.attempts?.at(-1)?.errorCode).toBe(failure)
        if (failure === 'auxiliary-invalid-result') {
          expect(audit.error).toContain('首次检查')
          expect(audit.error).toContain('images')
          expect(JSON.stringify(result)).toContain('images')
        }
        if (failure === 'auxiliary-no-image-reported') expect(audit.error).toContain('没看到图片')
        await expect(host.getAgentImageDiagnostics(agent.revision)).resolves.toMatchObject({
          lastInspection: { errorCode: failure, usage: { inputTokens: 20 * calls, outputTokens: 20 * calls } },
        })
        return
      }
      expect(result?.role).toBe('tool')
      if (result?.role === 'tool') {
        expect(result.content.every((block) => block.type === 'text')).toBe(true)
        expect(result.content[0]).toMatchObject({ type: 'text' })
        expect(result.content[0]?.type === 'text' ? JSON.parse(result.content[0].text) : null).toMatchObject({
          mode: 'delegated',
          answer: '图片中可见一个测试像素。',
          cacheHit: false,
        })
      }
      await web.postMessage({
        channelId: channel.id,
        clientEventId: 'delegated-image-cache',
        parts: [{ type: 'text', text: '请按同一关注点再检查一次。' }],
      })
      await host.whenIdle(episode.dshSessionId!)
      expect(auxiliary.calls).toHaveLength(calls)
      const cachedResult = primary.calls[3]?.messages.filter((message) => message.role === 'tool').at(-1)
      expect(cachedResult?.role).toBe('tool')
      if (cachedResult?.role === 'tool') {
        const text = cachedResult.content.find((block) => block.type === 'text')
        expect(text?.type === 'text' ? JSON.parse(text.text) : null).toMatchObject({
          mode: 'delegated',
          cacheHit: true,
        })
      }
      await expect(host.getAgentImageDiagnostics(agent.revision)).resolves.toMatchObject({
        route: { mode: 'delegated', provider: 'vision-provider', model: 'vision-model' },
        residentImages: 0,
        lastInspection: { mode: 'delegated', imageCount: 1, cacheHit: true },
      })
    } finally {
      await web.stop()
      await host.dispose()
      database.close()
    }
  })

  it.each([
    { maxImages: 12, restored: 1 },
    { maxImages: 0, restored: 0 },
  ])(
    'restores up to $maxImages recent channel images after a committed DSH compaction without creating channel facts',
    async ({ maxImages, restored }) => {
      const directory = await mkdtemp(path.join(tmpdir(), 'nekro-nxt-dsh-image-restore-'))
      temporaryDirectories.push(directory)
      const database = await openMigratedCoreDatabase(path.join(directory, 'core.sqlite'))
      const repository = new SqliteCoreRepository(database)
      let coreId = 0
      let runtimeId = 0
      const core = new CoreService(repository, { now: () => 4000, nextUlid: () => `C${++coreId}` })
      const agent = core.createAgent({
        displayName: '压缩识图智能体',
        persona: '',
        model: { provider: 'vision-provider', model: 'vision-model' },
        imagePolicy: {
          history: {
            mode: 'persistent-distinct',
            detail: 'auto',
            restoreAfterCompaction: { recentMessages: 32, maxImages },
          },
          textModel: { mode: 'disabled' },
        },
      })
      const connection = core.createConnection({ adapterKey: 'fixture-alpha', config: {} })
      const channel = core.createChannel({
        connectionId: connection.id,
        platformChannelId: 'restore',
        kind: 'internal',
      })
      const assetService = new AssetService(repository, path.join(directory, 'assets'))
      const imageAsset = await assetService.prepare({
        bytes: new Uint8Array(
          Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZQAAAABJRU5ErkJggg==',
            'base64',
          ),
        ),
        declaredMediaType: 'image/png',
      })
      repository.grantAssetAccess({
        assetId: imageAsset.asset.id,
        channelId: channel.id,
        source: 'agent-tool',
        grantedAt: 4000,
      })
      core.createBinding({ channelId: channel.id, agentId: agent.definition.id, triggerPolicy: 'always' })
      const model = new ScriptedCommunicationModel(true)
      const runtimeRef: { current?: ChannelRuntime } = {}
      const web = createFakeLocalChannelConnection(connection.id, (event) =>
        runtimeRef.current!.acceptChannelInbound(event),
      )
      const host = await DshHostRuntime.create({
        sessionDatabasePath: path.join(directory, 'sessions.sqlite'),
        communication: { sendMessage: (input) => runtimeRef.current!.sendMessage(input) },
        history: repository,
        assets: repository,
        assetService,
        resolveAgentRevision: (revisionId) => repository.getAgentRevision(revisionId),
        configureLlm: (context) => {
          context.llm.registerAdapter(['vision-provider'], model)
        },
      })
      const runtime = new ChannelRuntime(core, repository, repository, host, {
        now: () => 4001 + runtimeId,
        nextUlid: () => `CR${++runtimeId}`,
        resolveAdapter: () => web,
      })
      runtimeRef.current = runtime
      try {
        await web.start()
        await web.postMessage({
          channelId: channel.id,
          clientEventId: 'restore-image',
          parts: [{ type: 'image', assetId: imageAsset.asset.id, alt: '需要恢复的图片' }],
        })
        const episode = repository.getActiveEpisode(channel.id, agent.definition.id)!
        await host.whenIdle(episode.dshSessionId!)
        for (let index = 0; index < 5; index += 1) {
          await web.postMessage({
            channelId: channel.id,
            clientEventId: `restore-text-${index}`,
            parts: [{ type: 'text', text: `后续消息 ${index}` }],
          })
          await host.whenIdle(episode.dshSessionId!)
        }
        const beforeHistory = repository.listChannelHistory(channel.id, { limit: 100 }).length
        expect(await host.compactSessionNow(episode.dshSessionId!)).toBe(true)
        const events = host.sessionEvents(episode.dshSessionId!)
        const restoration = events.find(
          (event) => event.type === 'user/message' && event.data.source.kind === 'nekro-nxt-visual-restore',
        )
        if (restored === 0) {
          // Set to none: compaction leaves only the text summary.
          expect(restoration).toBeUndefined()
        } else {
          expect(restoration?.type).toBe('user/message')
          if (restoration?.type === 'user/message') {
            expect(restoration.data.content.filter((block) => block.type === 'image')).toHaveLength(restored)
            expect(restoration.data.source).toMatchObject({
              kind: 'nekro-nxt-visual-restore',
              policyVersion: 1,
            })
          }
          expect(events.filter((event) => event.type === 'nekro-nxt/image-restoration')).toHaveLength(1)
        }
        expect(repository.listChannelHistory(channel.id, { limit: 100 })).toHaveLength(beforeHistory)
      } finally {
        await web.stop()
        await host.dispose()
        database.close()
      }
    },
  )
})

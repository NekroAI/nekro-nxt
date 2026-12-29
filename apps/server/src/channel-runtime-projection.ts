import type {
  AgentId,
  ChannelEventId,
  ChannelId,
  ChannelMemoryActivity,
  ChannelRuntimeCache,
  ChannelRuntimeCacheSample,
  ChannelRuntimeInput,
  ChannelRuntimeOccupancy,
  ChannelRuntimePerformance,
  ChannelRuntimePerformanceSample,
  ChannelRuntimePhase,
  ChannelRuntimeProjection,
  ChannelRuntimeToolProgress,
  ChannelRuntimeUsage,
  EpisodeId,
} from '@nekro-nxt/contracts'
import { z } from 'zod'
import type { ChannelDeliveryState, ChannelResponseState } from './channel-reply-guard.js'
import { describeSubscriptionFailure } from './subscription-failures.js'

const ToolArgumentObjectSchema = z.record(z.string(), z.unknown())

const PREVIEW_LIMIT = 160
const TURN_LIMIT = 24
const CACHE_RECENT_LIMIT = 12
const PERFORMANCE_RECENT_LIMIT = 12
const SECRET_KEY = /secret|token|password|authorization|api[_-]?key|credential/iu

const TOOL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  run_code: '编排执行',
  send_channel_message: '发送频道消息',
  finish_channel_turn: '结束本轮处理',
  web_search: '网页搜索',
  search_web: 'Google 搜索',
  web_fetch: '获取网页',
  invoke_subagent: '委派子对话',
  manage_subagents: '管理子对话',
  conversation_open: '开启子对话',
  conversation_send: '子对话传话',
  conversation_close: '结束子对话',
  conversation_delete: '销毁子对话',
  conversation_list: '列出子对话',
  // Records written before sub-conversations replaced DSH's subagent tools.
  subagent: '子智能体',
  send_message: '向子智能体发消息',
  interrupt_agent: '中断子智能体',
  list_agents: '列出子智能体',
  bash: '运行命令',
  pwsh: '运行命令',
  shell: '运行命令',
  read_file: '读取文件',
  write_file: '写入文件',
  edit_file: '编辑文件',
  grep: '搜索文件',
  glob: '查找文件',
  move: '移动文件',
  copy: '复制文件',
  delete: '删除文件',
  make_dir: '新建目录',
  file_info: '查看文件信息',
  diff: '比较文件',
  zip: '压缩文件',
  unzip: '解压文件',
  asset_save_to_workspace: '存入工作区',
  audio_transcribe: '语音转文字',
}

export type RuntimeSessionStatus = 'idle' | 'running' | 'missing'

/** Memory activities the inspector lists. */
const RECENT_MEMORY_ACTIVITY = 8

export type RuntimeProjectionEvent =
  | { readonly type: 'memory'; readonly activity: ChannelMemoryActivity }
  | { readonly type: 'compaction/start'; readonly at?: number }
  | { readonly type: 'compaction/end'; readonly at?: number }
  | { readonly type: 'turn/start'; readonly turn: number; readonly at?: number }
  | { readonly type: 'turn/trigger'; readonly turn: number; readonly eventId: ChannelEventId }
  | {
      readonly type: 'turn/input'
      readonly turn: number
      readonly messageId: string
      readonly source: string
      readonly eventCount?: number
      readonly text?: string
      readonly at?: number
    }
  | {
      readonly type: 'channel/response-state'
      readonly turn: number
      readonly responseState: ChannelResponseState
      readonly producedReply: boolean
    }
  | {
      readonly type: 'turn/end'
      readonly turn: number
      readonly reasonKind: string
      readonly at?: number
      readonly errorCode?: string
      readonly errorMessage?: string
    }
  | { readonly type: 'step/start'; readonly turn: number; readonly step: number; readonly at?: number }
  | { readonly type: 'step/end'; readonly turn: number; readonly step: number; readonly at?: number }
  | {
      readonly type: 'tool/call'
      readonly turn: number
      readonly step: number
      readonly callId: string
      /** The `run_code` call this one was made from. */
      readonly parentCallId?: string
      readonly name: string
      readonly arguments: string
      readonly at?: number
    }
  | {
      readonly type: 'tool/result'
      readonly turn: number
      readonly step: number
      readonly callId: string
      readonly parentCallId?: string
      readonly failed: boolean
      readonly at?: number
      readonly resultPreview?: string
      readonly deliveryState?: ChannelDeliveryState
    }
  | {
      readonly type: 'assistant/first-token'
      readonly turn: number
      readonly step: number
      readonly at?: number
    }
  | {
      readonly type: 'request/sent'
      readonly turn: number
      readonly step: number
      readonly beforeRequestMs: number
      readonly reuploadedImages: number
    }
  | {
      readonly type: 'assistant/message'
      readonly turn: number
      readonly step: number
      readonly at?: number
      readonly text?: string
      readonly reasoning?: string
      readonly usage?: ChannelRuntimeUsage
    }
  | {
      readonly type: 'llm/retry'
      readonly retryId: string
      readonly turn: number
      readonly step: number
      readonly retry: number
      readonly delayMs: number
      readonly at?: number
    }
  | {
      readonly type: 'llm/retry-started'
      readonly retryId: string
      readonly turn: number
      readonly step: number
      readonly retry: number
      readonly at?: number
    }

export interface RuntimePerformanceTotals {
  readonly steps: number
  readonly llmMs: number
  readonly toolMs: number
  readonly ttftMs: number
  readonly ttftSteps: number
  readonly decodeMs: number
  readonly decodeTokens: number
}

export interface ChannelRuntimeProjectionInput {
  readonly channelId: ChannelId
  readonly agentId?: AgentId
  readonly episodeId?: EpisodeId
  readonly sessionStatus: RuntimeSessionStatus
  readonly pendingInjectCount: number
  readonly occupancy?: ChannelRuntimeOccupancy
  readonly performanceTotals?: RuntimePerformanceTotals
  readonly events: readonly RuntimeProjectionEvent[]
  /** Set while the channel waits for a compaction summary before its new session opens. */
  readonly handoffWait?: NonNullable<ChannelRuntimeProjection['compaction']>['wait']
  readonly newSessionCompactionStartedAt?: number
  /** The last compaction started by hand that failed. */
  readonly compactionFailure?: ChannelRuntimeProjection['compactionFailure']
  /** Set while the channel's conversation runs on a fallback model. */
  readonly modelFallback?: ChannelRuntimeProjection['modelFallback']
  /** Latest progress of running tool calls, by call id. */
  readonly toolProgress?: ReadonlyMap<string, ChannelRuntimeToolProgress>
}

type ProjectedTool = {
  callId: string
  name: string
  displayName: string
  state: 'running' | 'succeeded' | 'failed'
  inputPreview?: string
  resultPreview?: string
  wroteToChannel?: boolean
  deliveryState?: ChannelDeliveryState
  startedAt?: number
  durationMs?: number
  code?: string
  children?: Map<string, ProjectedTool>
}

type ProjectedStep = {
  step: number
  tools: Map<string, ProjectedTool>
  text?: string
  reasoning?: string
  startedAt?: number
  endedAt?: number
  firstTokenAt?: number
  beforeRequestMs?: number
  reuploadedImages?: number
  usage?: ChannelRuntimeUsage
}

type ProjectedTurn = {
  turn: number
  state: ChannelRuntimeProjection['turns'][number]['state']
  producedReply: boolean
  responseState: ChannelResponseState
  error?: { code: string; message: string }
  startedAt?: number
  endedAt?: number
  triggerEventId?: ChannelEventId
  inputs: ChannelRuntimeInput[]
  steps: Map<number, ProjectedStep>
}

const elapsedMs = (start: number | undefined, end: number | undefined): number | undefined =>
  start !== undefined && end !== undefined && end >= start ? end - start : undefined

export const projectSessionOccupancy = (input: {
  readonly projectedTokens?: number | undefined
  readonly contextWindow?: number | undefined
  readonly systemTokens?: number | undefined
  readonly toolsTokens?: number | undefined
  readonly messageTokens?: number | undefined
  readonly imageCount?: number | undefined
}): ChannelRuntimeOccupancy | undefined => {
  const projectedTokens = input.projectedTokens
  const contextWindow = input.contextWindow
  if (projectedTokens === undefined || contextWindow === undefined || contextWindow <= 0) return undefined
  const hasBreakdown = (input.systemTokens ?? 0) > 0 || (input.toolsTokens ?? 0) > 0 || (input.messageTokens ?? 0) > 0
  return {
    projectedTokens,
    contextWindow,
    ...(hasBreakdown
      ? {
          breakdown: {
            systemTokens: input.systemTokens ?? 0,
            toolsTokens: input.toolsTokens ?? 0,
            messageTokens: input.messageTokens ?? 0,
          },
        }
      : {}),
    ...(input.imageCount ? { imageCount: input.imageCount } : {}),
  }
}

const hasCacheObservation = (usage: ChannelRuntimeUsage): boolean =>
  usage.cacheReadTokens !== undefined || usage.cacheWriteTokens !== undefined

const cacheInputTokens = (sample: ChannelRuntimeCacheSample): number =>
  sample.uncachedInputTokens + (sample.cacheReadTokens ?? 0) + (sample.cacheWriteTokens ?? 0)

/** Fold finalized model-request usage across the Episode before truncating the visible turn window. */
export const projectCacheUsage = (events: readonly RuntimeProjectionEvent[]): ChannelRuntimeCache | undefined => {
  const samples: ChannelRuntimeCacheSample[] = []
  let usageRequestCount = 0
  let observedRequestCount = 0
  let shareRequestCount = 0
  let hitRequestCount = 0
  let uncachedInputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let requestReadShareTotal = 0

  for (const event of events) {
    if (event.type !== 'assistant/message' || event.usage === undefined) continue
    usageRequestCount += 1
    const sample: ChannelRuntimeCacheSample = {
      turn: event.turn,
      step: event.step,
      ...(event.at === undefined ? {} : { at: event.at }),
      uncachedInputTokens: event.usage.inputTokens,
      ...(event.usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: event.usage.cacheReadTokens }),
      ...(event.usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: event.usage.cacheWriteTokens }),
    }
    samples.push(sample)
    if (!hasCacheObservation(event.usage)) continue

    observedRequestCount += 1
    uncachedInputTokens += sample.uncachedInputTokens
    cacheReadTokens += sample.cacheReadTokens ?? 0
    cacheWriteTokens += sample.cacheWriteTokens ?? 0
    if ((sample.cacheReadTokens ?? 0) > 0) hitRequestCount += 1
    const inputTokens = cacheInputTokens(sample)
    if (inputTokens > 0) {
      shareRequestCount += 1
      requestReadShareTotal += (sample.cacheReadTokens ?? 0) / inputTokens
    }
  }

  if (usageRequestCount === 0) return undefined
  return {
    scope: 'episode',
    aggregate: {
      usageRequestCount,
      observedRequestCount,
      shareRequestCount,
      hitRequestCount,
      uncachedInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      ...(shareRequestCount === 0 ? {} : { averageRequestReadShare: requestReadShareTotal / shareRequestCount }),
    },
    recent: {
      windowSize: CACHE_RECENT_LIMIT,
      samples: samples.slice(-CACHE_RECENT_LIMIT),
    },
  }
}

/** Combine DSH's whole-log totals with request-level samples retained for the product inspector. */
export const projectGenerationPerformance = (
  events: readonly RuntimeProjectionEvent[],
  totals?: RuntimePerformanceTotals,
): ChannelRuntimePerformance | undefined => {
  const steps = new Map<
    string,
    { readonly turn: number; readonly step: number; startAt?: number; firstTokenAt?: number }
  >()
  const pendingTools = new Map<string, number>()
  const samples: ChannelRuntimePerformanceSample[] = []
  let rawSteps = 0
  let rawLlmMs = 0
  let rawToolMs = 0
  let rawTtftMs = 0
  let rawTtftSteps = 0
  let rawDecodeMs = 0
  let rawDecodeTokens = 0
  let decodeSteps = 0
  let retryCount = 0
  let retryDelayMs = 0

  for (const event of events) {
    if (event.type === 'step/start') {
      steps.set(`${event.turn}:${event.step}`, {
        turn: event.turn,
        step: event.step,
        ...(event.at === undefined ? {} : { startAt: event.at }),
      })
      continue
    }
    if (event.type === 'assistant/first-token') {
      const key = `${event.turn}:${event.step}`
      const current = steps.get(key) ?? { turn: event.turn, step: event.step }
      if (current.firstTokenAt === undefined && event.at !== undefined) current.firstTokenAt = event.at
      steps.set(key, current)
      continue
    }
    if (event.type === 'assistant/message') {
      const current = steps.get(`${event.turn}:${event.step}`)
      const firstTokenMs = elapsedMs(current?.startAt, current?.firstTokenAt)
      const decodeMs = elapsedMs(current?.firstTokenAt, event.at)
      const llmMs = elapsedMs(current?.startAt, event.at)
      if (llmMs !== undefined) rawLlmMs += llmMs
      if (firstTokenMs !== undefined) {
        rawTtftMs += firstTokenMs
        rawTtftSteps += 1
      }
      if (decodeMs !== undefined && event.usage !== undefined) {
        rawDecodeMs += decodeMs
        rawDecodeTokens += event.usage.outputTokens
        decodeSteps += 1
      }
      samples.push({
        turn: event.turn,
        step: event.step,
        ...(event.at === undefined ? {} : { at: event.at }),
        ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
        ...(decodeMs === undefined ? {} : { decodeMs }),
        ...(event.usage === undefined ? {} : { outputTokens: event.usage.outputTokens }),
      })
      continue
    }
    if (event.type === 'tool/call') {
      // A program's own duration already covers the calls it made.
      if (event.at !== undefined && event.parentCallId === undefined) pendingTools.set(event.callId, event.at)
      continue
    }
    if (event.type === 'tool/result') {
      const startedAt = pendingTools.get(event.callId)
      const toolMs = elapsedMs(startedAt, event.at)
      if (toolMs !== undefined) rawToolMs += toolMs
      pendingTools.delete(event.callId)
      continue
    }
    if (event.type === 'step/end') {
      rawSteps += 1
      continue
    }
    if (event.type === 'llm/retry') {
      retryCount += 1
      retryDelayMs += event.delayMs
    }
  }

  const aggregate = {
    steps: totals?.steps ?? rawSteps,
    llmMs: totals?.llmMs ?? rawLlmMs,
    toolMs: totals?.toolMs ?? rawToolMs,
    ttftMs: totals?.ttftMs ?? rawTtftMs,
    ttftSteps: totals?.ttftSteps ?? rawTtftSteps,
    decodeMs: totals?.decodeMs ?? rawDecodeMs,
    decodeTokens: totals?.decodeTokens ?? rawDecodeTokens,
    decodeSteps,
    retryCount,
    retryDelayMs,
  }
  if (aggregate.steps === 0 && samples.length === 0 && retryCount === 0) return undefined
  return {
    scope: 'episode',
    aggregate,
    recent: {
      windowSize: PERFORMANCE_RECENT_LIMIT,
      samples: samples.slice(-PERFORMANCE_RECENT_LIMIT),
    },
  }
}

const phaseRank = (phase: ChannelRuntimePhase): number => {
  if (phase === 'unavailable') return 4
  if (phase === 'using-tool') return 3
  if (phase === 'thinking' || phase === 'compacting') return 2
  if (phase === 'waiting-input') return 1
  return 0
}

export const worstChannelRuntimePhase = (phases: readonly ChannelRuntimePhase[]): ChannelRuntimePhase =>
  phases.reduce<ChannelRuntimePhase>(
    (current, phase) => (phaseRank(phase) > phaseRank(current) ? phase : current),
    'idle',
  )

export const toolDisplayName = (name: string): string => TOOL_DISPLAY_NAMES[name] ?? name.replaceAll('_', ' ')

export const previewText = (value: string): string => {
  const normalized = value.replace(/\s+/gu, ' ').trim()
  if (normalized.length <= PREVIEW_LIMIT) return normalized
  return `${normalized.slice(0, PREVIEW_LIMIT - 1)}…`
}

/** Full tool detail stays bounded: a runaway command output must not stall the page that opens it. */
const DETAIL_LIMIT = 64_000

export const boundedDetail = (value: string): { readonly text: string; readonly truncated: boolean } =>
  value.length <= DETAIL_LIMIT
    ? { text: value, truncated: false }
    : { text: value.slice(0, DETAIL_LIMIT), truncated: true }

/** Tool arguments for the detail view: pretty JSON with secret-looking keys masked, or the raw string. */
export const detailToolArguments = (raw: string): string => {
  const trimmed = raw.trim()
  try {
    const parsed = ToolArgumentObjectSchema.safeParse(JSON.parse(trimmed))
    if (parsed.success) {
      const redacted = Object.fromEntries(
        Object.entries(parsed.data).map(([key, value]) => [key, SECRET_KEY.test(key) ? '***' : value]),
      )
      return JSON.stringify(redacted, null, 2)
    }
  } catch {
    // Not JSON; keep the model's argument string.
  }
  return trimmed
}

/** One tool call's full arguments and result from normalized session events, or undefined when it is not there. */
export const findToolCallDetail = (events: readonly RuntimeProjectionEvent[], callId: string) => {
  const call = events.find((event) => event.type === 'tool/call' && event.callId === callId)
  if (!call || call.type !== 'tool/call') return undefined
  const result = events.find((event) => event.type === 'tool/result' && event.callId === callId)
  const input = call.arguments.trim() ? boundedDetail(detailToolArguments(call.arguments)) : undefined
  const output =
    result?.type === 'tool/result' && result.resultPreview !== undefined
      ? boundedDetail(result.resultPreview)
      : undefined
  return {
    callId,
    available: true,
    name: call.name,
    ...(input ? { input: input.text } : {}),
    ...(output ? { result: output.text } : {}),
    inputTruncated: input?.truncated ?? false,
    resultTruncated: output?.truncated ?? false,
  }
}

export const previewToolArguments = (raw: string): string | undefined => {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const parsed = ToolArgumentObjectSchema.safeParse(JSON.parse(trimmed))
    if (parsed.success) {
      const redacted = Object.fromEntries(
        Object.entries(parsed.data).map(([key, value]) => [key, SECRET_KEY.test(key) ? '***' : value]),
      )
      return previewText(JSON.stringify(redacted))
    }
  } catch {
    // Keep the raw model argument string when it is not JSON.
  }
  return previewText(trimmed)
}

const turnStateFromReason = (reasonKind: string): ProjectedTurn['state'] => {
  if (
    reasonKind === 'aborted' ||
    reasonKind === 'error' ||
    reasonKind === 'max-tokens' ||
    reasonKind === 'interrupted'
  ) {
    return reasonKind
  }
  return 'completed'
}

export const emptyChannelRuntimeProjection = (
  channelId: ChannelId,
  extras: {
    readonly agentId?: AgentId
    readonly episodeId?: EpisodeId
    readonly pendingInjectCount?: number
  } = {},
): ChannelRuntimeProjection => ({
  channelId,
  ...(extras.agentId === undefined ? {} : { agentId: extras.agentId }),
  ...(extras.episodeId === undefined ? {} : { episodeId: extras.episodeId }),
  phase: 'idle',
  summary: extras.agentId === undefined ? '尚未绑定智能体。' : '智能体当前空闲。',
  pendingInjectCount: extras.pendingInjectCount ?? 0,
  turns: [],
})

const RUN_CODE_TOOL = 'run_code'

const RunCodeArgumentsSchema = z.object({ description: z.string().optional(), code: z.string().optional() }).loose()

const runCodeArguments = (raw: string): { readonly description?: string; readonly code?: string } | undefined => {
  try {
    const parsed = RunCodeArgumentsSchema.safeParse(JSON.parse(raw))
    if (!parsed.success) return undefined
    const description = parsed.data.description?.trim()
    return {
      ...(description ? { description: previewText(description) } : {}),
      ...(parsed.data.code === undefined ? {} : { code: parsed.data.code }),
    }
  } catch {
    return undefined
  }
}

/** The calls a program made sit under it; everything else is listed in its step. */
const toolsOf = (step: ProjectedStep, parentCallId: string | undefined): Map<string, ProjectedTool> => {
  if (parentCallId === undefined) return step.tools
  const parent = step.tools.get(parentCallId)
  if (parent === undefined) return step.tools
  parent.children ??= new Map()
  return parent.children
}

const progressOf = (
  tool: ProjectedTool,
  progress: ReadonlyMap<string, ChannelRuntimeToolProgress> | undefined,
): { readonly progress?: ChannelRuntimeToolProgress } => {
  const latest = tool.state === 'running' ? progress?.get(tool.callId) : undefined
  return latest === undefined ? {} : { progress: latest }
}

const toolView = (tool: ProjectedTool, progress?: ReadonlyMap<string, ChannelRuntimeToolProgress>) => ({
  callId: tool.callId,
  name: tool.name,
  displayName: tool.displayName,
  state: tool.state,
  ...(tool.inputPreview === undefined ? {} : { inputPreview: tool.inputPreview }),
  ...(tool.resultPreview === undefined ? {} : { resultPreview: tool.resultPreview }),
  ...(tool.wroteToChannel === undefined ? {} : { wroteToChannel: tool.wroteToChannel }),
  ...(tool.deliveryState === undefined ? {} : { deliveryState: tool.deliveryState }),
  ...(tool.durationMs === undefined ? {} : { durationMs: tool.durationMs }),
  ...progressOf(tool, progress),
})

export const projectChannelRuntime = (input: ChannelRuntimeProjectionInput): ChannelRuntimeProjection => {
  const turns = new Map<number, ProjectedTurn>()
  const cache = projectCacheUsage(input.events)
  const performance = projectGenerationPerformance(input.events, input.performanceTotals)

  const ensureTurn = (turn: number): ProjectedTurn => {
    const existing = turns.get(turn)
    if (existing) return existing
    const created: ProjectedTurn = {
      turn,
      state: 'in-progress',
      producedReply: false,
      responseState: 'not-required',
      inputs: [],
      steps: new Map(),
    }
    turns.set(turn, created)
    return created
  }

  const ensureStep = (turn: number, step: number): ProjectedStep => {
    const record = ensureTurn(turn)
    const existing = record.steps.get(step)
    if (existing) return existing
    const created: ProjectedStep = { step, tools: new Map() }
    record.steps.set(step, created)
    return created
  }

  const memory: ChannelMemoryActivity[] = []
  for (const event of input.events) {
    if (event.type === 'memory') {
      memory.push(event.activity)
      continue
    }
    if (event.type === 'turn/start') {
      const record = ensureTurn(event.turn)
      if (event.at !== undefined) record.startedAt = event.at
      continue
    }
    if (event.type === 'turn/trigger') {
      ensureTurn(event.turn).triggerEventId = event.eventId
      continue
    }
    if (event.type === 'turn/input') {
      ensureTurn(event.turn).inputs.push({
        messageId: event.messageId,
        source: event.source,
        ...(event.eventCount === undefined ? {} : { eventCount: event.eventCount }),
        ...(event.text === undefined ? {} : { preview: previewText(event.text) }),
        ...(event.at === undefined ? {} : { at: event.at }),
      })
      continue
    }
    if (event.type === 'turn/end') {
      const record = ensureTurn(event.turn)
      const nextState = turnStateFromReason(event.reasonKind)
      if (record.state !== 'unreplied' || nextState !== 'completed') record.state = nextState
      if (event.at !== undefined) record.endedAt = event.at
      if (event.reasonKind === 'error') {
        record.error = {
          code: event.errorCode?.trim() || 'UNKNOWN',
          message:
            describeSubscriptionFailure(event.errorMessage ?? '') ?? (event.errorMessage?.trim() || '本轮执行失败。'),
        }
      }
      continue
    }
    if (event.type === 'channel/response-state') {
      const record = ensureTurn(event.turn)
      record.responseState = event.responseState
      record.producedReply = event.producedReply
      if (event.responseState === 'protocol-failed' && record.state === 'completed') record.state = 'unreplied'
      continue
    }
    if (event.type === 'step/start') {
      const step = ensureStep(event.turn, event.step)
      if (event.at !== undefined) step.startedAt = event.at
      continue
    }
    if (event.type === 'step/end') {
      const step = ensureStep(event.turn, event.step)
      if (event.at !== undefined) step.endedAt = event.at
      continue
    }
    if (event.type === 'tool/call') {
      const tools = toolsOf(ensureStep(event.turn, event.step), event.parentCallId)
      const program = event.name === RUN_CODE_TOOL ? runCodeArguments(event.arguments) : undefined
      const inputPreview = program ? program.description : previewToolArguments(event.arguments)
      tools.set(event.callId, {
        callId: event.callId,
        name: event.name,
        displayName: toolDisplayName(event.name),
        state: 'running',
        ...(inputPreview === undefined ? {} : { inputPreview }),
        ...(program?.code === undefined ? {} : { code: program.code }),
        ...(event.name === 'send_channel_message' ? { wroteToChannel: false } : {}),
        ...(event.at === undefined ? {} : { startedAt: event.at }),
      })
      continue
    }
    if (event.type === 'tool/result') {
      const tools = toolsOf(ensureStep(event.turn, event.step), event.parentCallId)
      const current = tools.get(event.callId)
      const name = current?.name ?? 'tool'
      const durationMs = elapsedMs(current?.startedAt, event.at)
      tools.set(event.callId, {
        ...current,
        callId: event.callId,
        name,
        displayName: current?.displayName ?? toolDisplayName(name),
        state: event.failed ? 'failed' : 'succeeded',
        ...(event.resultPreview === undefined ? {} : { resultPreview: previewText(event.resultPreview) }),
        ...(name === 'send_channel_message'
          ? {
              wroteToChannel:
                !event.failed &&
                (event.deliveryState === undefined ||
                  event.deliveryState === 'sent' ||
                  event.deliveryState === 'partially-sent'),
            }
          : {}),
        ...(event.deliveryState === undefined ? {} : { deliveryState: event.deliveryState }),
        ...(durationMs === undefined ? {} : { durationMs }),
      })
      continue
    }
    if (event.type === 'assistant/first-token') {
      const step = ensureStep(event.turn, event.step)
      if (event.at !== undefined && step.firstTokenAt === undefined) step.firstTokenAt = event.at
      continue
    }
    if (event.type === 'request/sent') {
      const step = ensureStep(event.turn, event.step)
      // A retried request is sent again; the attempt that produced the first token is the last one before it.
      if (step.firstTokenAt === undefined) {
        step.beforeRequestMs = event.beforeRequestMs
        step.reuploadedImages = event.reuploadedImages
      }
      continue
    }
    if (event.type === 'llm/retry' || event.type === 'llm/retry-started') continue
    if (event.type === 'compaction/start' || event.type === 'compaction/end') continue
    const step = ensureStep(event.turn, event.step)
    if (event.text?.trim()) step.text = event.text
    if (event.reasoning?.trim()) step.reasoning = event.reasoning
    if (event.usage) step.usage = event.usage
  }

  const orderedTurns = [...turns.values()]
    .sort((left, right) => left.turn - right.turn)
    .slice(-TURN_LIMIT)
    .map((record) => ({
      turn: record.turn,
      state: record.state,
      producedReply: record.producedReply,
      responseState: record.responseState,
      ...(record.error === undefined ? {} : { error: record.error }),
      ...(elapsedMs(record.startedAt, record.endedAt) === undefined
        ? {}
        : { durationMs: elapsedMs(record.startedAt, record.endedAt) }),
      ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
      ...(record.endedAt === undefined ? {} : { endedAt: record.endedAt }),
      ...(record.triggerEventId === undefined ? {} : { triggerEventId: record.triggerEventId }),
      ...(record.inputs.length === 0 ? {} : { inputs: record.inputs }),
      steps: [...record.steps.values()]
        .sort((left, right) => left.step - right.step)
        .map((step) => {
          const durationMs = elapsedMs(step.startedAt, step.endedAt)
          const firstTokenMs = elapsedMs(step.startedAt, step.firstTokenAt)
          return {
            step: step.step,
            tools: [...step.tools.values()].map((tool) => ({
              ...toolView(tool, input.toolProgress),
              ...(tool.code === undefined ? {} : { code: tool.code }),
              ...(tool.children === undefined
                ? {}
                : { children: [...tool.children.values()].map((child) => toolView(child, input.toolProgress)) }),
            })),
            ...(step.text || step.reasoning
              ? {
                  internalOutput: {
                    kind: 'internal-output' as const,
                    ...(step.text === undefined ? {} : { text: step.text }),
                    ...(step.reasoning === undefined ? {} : { reasoning: step.reasoning }),
                  },
                }
              : {}),
            ...(durationMs === undefined ? {} : { durationMs }),
            ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
            ...(step.beforeRequestMs === undefined ? {} : { beforeRequestMs: step.beforeRequestMs }),
            ...(step.reuploadedImages ? { reuploadedImages: step.reuploadedImages } : {}),
            ...(step.usage === undefined ? {} : { usage: step.usage }),
          }
        }),
    }))

  const latest = orderedTurns.at(-1)
  const runningTools = latest?.steps.flatMap((step) => step.tools.filter((tool) => tool.state === 'running')) ?? []
  const failedTurn = latest?.state === 'error' ? latest : undefined
  const unrepliedTurn = latest?.state === 'unreplied' ? latest : undefined
  // An in-session compaction is open from DSH's start until its end; a crash between the two leaves no running agent.
  let inSessionCompactionAt: number | undefined
  for (const event of input.events) {
    if (event.type === 'compaction/start') inSessionCompactionAt = event.at ?? 0
    else if (event.type === 'compaction/end') inSessionCompactionAt = undefined
  }
  const compaction =
    input.newSessionCompactionStartedAt !== undefined
      ? {
          kind: 'new-session' as const,
          startedAt: input.newSessionCompactionStartedAt,
          ...(input.handoffWait ? { wait: input.handoffWait } : {}),
        }
      : inSessionCompactionAt !== undefined && input.sessionStatus === 'running'
        ? { kind: 'in-session' as const, startedAt: inSessionCompactionAt }
        : undefined
  let phase: ChannelRuntimePhase = 'idle'
  if (compaction) phase = 'compacting'
  else if (failedTurn && input.sessionStatus !== 'running') phase = 'unavailable'
  else if (input.sessionStatus === 'running' && runningTools.length > 0) phase = 'using-tool'
  else if (input.sessionStatus === 'running') phase = 'thinking'

  const currentTool = runningTools[0]
  const summary =
    input.agentId === undefined
      ? '尚未绑定智能体。'
      : phase === 'compacting'
        ? '正在压缩上一段对话。'
        : phase === 'using-tool' && currentTool
          ? `智能体正在使用${currentTool.displayName}。`
          : phase === 'thinking'
            ? '智能体正在处理当前消息。'
            : phase === 'unavailable'
              ? failedTurn?.error?.message
                ? `智能体本轮失败：${failedTurn.error.message}`
                : '智能体当前不可用，请检查模型和连接设置。'
              : unrepliedTurn
                ? '智能体这一轮既没有回复，也没有说明原因。'
                : latest?.responseState === 'finished'
                  ? '智能体这一轮没有回复。'
                  : '智能体当前空闲。'

  return {
    channelId: input.channelId,
    ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
    ...(input.episodeId === undefined ? {} : { episodeId: input.episodeId }),
    ...(compaction === undefined ? {} : { compaction }),
    ...(input.modelFallback === undefined ? {} : { modelFallback: input.modelFallback }),
    ...(input.compactionFailure === undefined ? {} : { compactionFailure: input.compactionFailure }),
    phase,
    summary,
    pendingInjectCount: input.pendingInjectCount,
    ...(input.occupancy === undefined ? {} : { occupancy: input.occupancy }),
    ...(cache === undefined ? {} : { cache }),
    ...(performance === undefined ? {} : { performance }),
    ...(memory.length === 0 ? {} : { memory: memory.slice(-RECENT_MEMORY_ACTIVITY).reverse() }),
    turns: orderedTurns,
  }
}

import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { type NekroAssetAttachmentStore, TOOL_IMAGE_HIGH_DETAIL_MAX_SIDE } from '../session-image-context.js'
import { CREDENTIAL_PATH_DENIAL, SECRET_ARGUMENT_DENIAL } from '../credential-redaction.js'
import { sandboxProblem } from '../command-sandbox-hints.js'
import { TOOL_RESULT_MAX_IMAGES } from '../extension-tool-images.js'

export type ToolBlock = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }

// Only messages constructed here or by the channel adapter may cross the MCP boundary.
export class AcpToolError extends Error {}

export function fields(parameters: Record<string, unknown>) {
  const required = Array.isArray(parameters['required'])
    ? parameters['required'].filter((k): k is string => typeof k === 'string')
    : []
  const optional = Object.keys(parameters['properties'] ?? {}).filter((key) => !required.includes(key))
  return { required, optional }
}

function failure(tool: ToolSchema, error: Extract<ToolExecutionResult, { isError: true }>['error']) {
  const { code } = error.info ?? {}
  if (code === 'INVALID_ARGS') {
    const { required, optional } = fields(tool.parameters)
    return (
      '工具参数有误。必填 ' +
      (required.join('、') || '无') +
      '，可选 ' +
      (optional.join('、') || '无') +
      '。用 list_nxt_tools 的 name 查询参数类型。'
    )
  }
  if (code === 'ABORTED' || code === 'ABORTED_BEFORE_DISPATCH') return '调用已取消。'
  if (error.message === CREDENTIAL_PATH_DENIAL || error.message === SECRET_ARGUMENT_DENIAL) return error.message
  if (tool.name === 'bash' || tool.name === 'pwsh') {
    switch (sandboxProblem(error.message)) {
      case 'unavailable':
        return '命令沙箱未启动，命令没有执行。'
      case 'denied':
        return '命令访问的文件超出了工作区权限。'
      case 'approval':
        return '本次命令无法申请扩大访问权限。'
      case undefined:
        return '命令执行失败。请检查命令和工作目录。'
    }
  }
  return '工具执行失败。请用 list_nxt_tools 的 name 核对参数，操作结果不明时先确认再重试。'
}

// Keep labels next to the corresponding previews. Only use the host-resolved attachment,
// never an asset ID supplied by the model. Do not put the encoded data into the trace.
export async function hostToolResult(
  tool: ToolSchema,
  result: ToolExecutionResult,
  store: NekroAssetAttachmentStore | undefined,
  signal: AbortSignal,
): Promise<ToolBlock[]> {
  if (result.isError) throw new AcpToolError(failure(tool, result.error))
  const blocks: ToolBlock[] = []
  let remaining = 32000
  let images = 0
  for (const part of result.content) {
    if (part.type === 'text' && remaining > 0) {
      const text = part.text.length <= remaining ? part.text : part.text.slice(0, remaining) + '…（结果已截断）'
      remaining -= part.text.length
      blocks.push({ type: 'text', text })
    }
    if (part.type !== 'image') continue
    if (!store || ++images > TOOL_RESULT_MAX_IMAGES) {
      blocks.push({ type: 'text', text: '未附上这张图片。' })
      continue
    }
    try {
      const preview = await store.readImageRequest(
        part.attachment,
        { width: TOOL_IMAGE_HIGH_DETAIL_MAX_SIDE, height: TOOL_IMAGE_HIGH_DETAIL_MAX_SIDE, maxBytes: 1024 * 1024 },
        signal,
      )
      blocks.push({ type: 'image', mimeType: preview.mediaType, data: Buffer.from(preview.data).toString('base64') })
    } catch {
      signal.throwIfAborted()
      blocks.push({ type: 'text', text: '这张图片暂时无法预览。' })
    }
  }
  return blocks.length ? blocks : [{ type: 'text', text: '已完成。' }]
}

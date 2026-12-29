import type { ClientContext, SessionConfigOption } from '@agentclientprotocol/sdk'
import type { AgentModelSelection } from '@nekro-nxt/core'

import { ANTIGRAVITY_ENGINE } from '@nekro-nxt/contracts'
export class AcpConfigError extends Error {}
export const defaultModel = { provider: ANTIGRAVITY_ENGINE, model: 'agy-default' }

export function availableOptions(options: SessionConfigOption[]) {
  return options.flatMap((o) => {
    if (o.type !== 'select' || !['model', 'thought_level', 'mode'].includes(o.id)) return []
    return [
      {
        id: o.id,
        current: o.currentValue,
        values: o.options.flatMap((item) => ('options' in item ? item.options.map((x) => x.value) : [item.value])),
      },
    ]
  })
}

// Changing a model may change the available thought levels. Always consult the latest full option set.
export async function configureSession(
  ctx: ClientContext,
  sessionId: string,
  initial: SessionConfigOption[],
  selection: AgentModelSelection,
) {
  if (selection.provider !== defaultModel.provider)
    throw new AcpConfigError('Antigravity 会话只能使用 Antigravity 模型。')
  const labels = { model: '模型', thought_level: '思考强度', mode: '运行模式' } as const
  const settings = [
    ['model', selection.model === defaultModel.model ? undefined : selection.model],
    ['thought_level', selection.reasoningEffort],
    ['mode', initial.some((o) => o.id === 'mode') ? 'default' : undefined],
  ] as const
  let options = availableOptions(initial)
  for (const [id, value] of settings) {
    if (value === undefined) continue
    const option = options.find((o) => o.id === id)
    if (option?.current === value) continue
    if (!option?.values.includes(value))
      throw new AcpConfigError('所选' + labels[id] + '不可用，请刷新模型列表后重试。')
    const changed = await ctx.request('session/set_config_option', { sessionId, configId: id, value })
    options = availableOptions(changed.configOptions)
  }
  for (const [id, value] of settings) {
    if (value !== undefined && !options.some((o) => o.id === id && o.current === value))
      throw new AcpConfigError('无法切换' + labels[id] + '，请刷新模型列表后重试。')
  }
  return options
}

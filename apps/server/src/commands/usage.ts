import { ANTIGRAVITY_ENGINE, type ChannelId, type ChannelRuntimeOccupancy } from '@nekro-nxt/contracts'
import type { SqliteCoreRepository } from '@nekro-nxt/storage-sqlite'
import type { AgentModelSelection } from '@nekro-nxt/core'
import type { AntigravityAccount } from '../antigravity/account.js'

export interface CommandEngine {
  quota: AntigravityAccount['quota']
  fallback(id: ChannelId): AgentModelSelection | undefined
  occupancy(id: string): ChannelRuntimeOccupancy | undefined
  compacting(id: ChannelId): boolean
}
export function selection(repo: SqliteCoreRepository, id: ChannelId, host?: CommandEngine) {
  const binding = repo.getBinding(id)
  if (!binding) return
  const episode = repo.getActiveEpisode(id, binding.agentId)
  const revision = episode ? repo.getAgentRevision(episode.agentRevisionId) : repo.getAgent(binding.agentId)?.revision
  if (!revision) return
  const fallback = episode && revision.model.provider !== ANTIGRAVITY_ENGINE ? host?.fallback(id) : undefined
  const model = fallback ?? revision.model
  return {
    name: revision.displayName,
    model,
    engine: model.provider === ANTIGRAVITY_ENGINE ? 'Antigravity' : 'DSH',
    fallback: !!fallback,
    session: episode?.dshSessionId,
  }
}

export function engineStatus(repo: SqliteCoreRepository, id: ChannelId, host?: CommandEngine) {
  const current = selection(repo, id, host)
  if (!current) return ''
  const occupancy = current.session ? host?.occupancy(current.session) : undefined
  return [
    '',
    '运行引擎：' + current.engine,
    (current.session ? '当前模型：' : '配置模型：') + current.model.model + (current.fallback ? '（备用）' : ''),
    '上下文：' +
      (occupancy ? Math.round((occupancy.projectedTokens * 100) / occupancy.contextWindow) + '%' : '暂无数据'),
    ...(host?.compacting(id) ? ['正在整理上一段对话。'] : []),
  ].join('\n')
}

const date = (ms: number) =>
  new Date(ms).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  })
const label = (s: string) => (/[@:/\\\p{Cc}]/u.test(s) || s.length > 64 ? '' : s.trim())
export async function usageText(repo: SqliteCoreRepository, id: ChannelId, host?: CommandEngine) {
  const current = selection(repo, id, host)
  if (!current) return '请先为频道绑定智能体。'
  if (!host || current.engine !== 'Antigravity') return '当前模型暂不支持查询账号额度。'
  try {
    // Built-ins share a per-channel queue with /stop. Let a slow read finish in the account cache.
    let timer: NodeJS.Timeout | undefined
    const result = await Promise.race([
      host.quota(),
      new Promise<'slow'>((resolve) => {
        timer = setTimeout(() => resolve('slow'), 8000)
      }),
    ]).finally(() => clearTimeout(timer))
    if (result === 'slow') return '额度查询仍在进行，请稍后再试。'
    if (!result) return 'Antigravity 尚未登录，请管理员检查运行引擎。'
    if (selection(repo, id, host)?.engine !== current.engine) return '运行引擎已变化，请重新查询。'
    if (!result.quotas.length) return 'Antigravity 暂未提供额度明细。'
    return [
      current.name + ' · Antigravity（共享额度）',
      ...result.quotas.slice(0, 12).map((q) => {
        const reset = Date.parse(q.reset)
        return [
          label(q.group),
          label(q.name),
          '剩余 ' + Math.round(q.remaining * 1000) / 10 + '%',
          Number.isFinite(reset) ? date(reset) + ' 重置' : '',
        ]
          .filter(Boolean)
          .join(' · ')
      }),
      ...(result.quotas.length > 12 ? ['更多额度请在运行引擎设置中查看。'] : []),
      ...(result.checkedAt ? [(result.stale ? '查询失败，上次更新于 ' : '更新于 ') + date(result.checkedAt)] : []),
    ].join('\n')
  } catch {
    return '暂时无法查询额度，请稍后重试或联系管理员检查运行引擎。'
  }
}

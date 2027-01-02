import { useEffect, useMemo, useState } from 'react'
import type { HostApiResponse, PromptSegment } from '@nekro-nxt/contracts'
import { useProductRuntime, useProductStore } from '../product-runtime.js'

export type ReferenceKind = Extract<PromptSegment, { type: 'reference' }>['kind']
export type ReferenceCategory = ReferenceKind | 'all'
export const unnamedMember = '未命名成员'

export interface Candidate {
  readonly kind: ReferenceKind
  readonly targetId: string
  readonly label: string
  readonly detail: string
}

interface MemberResults {
  readonly query: string
  readonly page: HostApiResponse<'listPlatformUsers'> | null
}

/** Only members are remote. A response for a previous query must never be selectable while typing. */
export function useReferenceCandidates(category: ReferenceCategory | null, query: string, currentAgentId?: string) {
  const api = useProductRuntime().store
  const channels = useProductStore((state) => state.channels)
  const connections = useProductStore((state) => state.connections)
  const extensions = useProductStore((state) => state.extensions)
  const [members, setMembers] = useState<MemberResults>()
  const needle = query.trim()
  const searchMembers = category === 'all' || category === 'platform-user'

  useEffect(() => {
    if (!searchMembers) {
      setMembers(undefined)
      return
    }
    let active = true
    const timer = window.setTimeout(
      () => {
        void api
          .getState()
          .listPlatformUsers({ ...(needle ? { query: needle } : {}), limit: 100 })
          .then((page) => {
            if (active) setMembers({ query: needle, page })
          })
          .catch(() => {
            if (active) setMembers({ query: needle, page: null })
          })
      },
      needle ? 150 : 0,
    )
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [api, needle, searchMembers])

  const page = searchMembers && members?.query === needle ? members.page : undefined
  const candidates = useMemo(() => {
    const items: Candidate[] = []
    if (category === null) return items
    const normalized = needle.toLocaleLowerCase('zh-CN')
    const matches = (...values: string[]) =>
      !normalized || values.some((value) => value.toLocaleLowerCase('zh-CN').includes(normalized))
    for (const user of page?.items ?? []) {
      items.push({
        kind: 'platform-user',
        targetId: user.identityId,
        label: user.displayName?.trim() || unnamedMember,
        detail: `${user.adapter.displayName} · ${user.connection.displayName}${user.historicalOnly ? ' · 仅历史记录' : ''}`,
      })
    }
    if (category === 'all' || category === 'channel') {
      const platforms = new Map(connections.map((connection) => [connection.id, connection.adapter]))
      for (const channel of channels) {
        if (!matches(channel.name, channel.connectionName)) continue
        const platform = platforms.get(channel.connectionId)
        items.push({
          kind: 'channel',
          targetId: channel.id,
          label: channel.name,
          detail:
            platform && platform !== channel.connectionName
              ? `${platform} · ${channel.connectionName}`
              : channel.connectionName,
        })
      }
    }
    if (category === 'all' || category === 'extension') {
      for (const extension of extensions) {
        if (!matches(extension.name, extension.slug)) continue
        items.push({
          kind: 'extension',
          targetId: extension.id,
          label: extension.name,
          detail:
            currentAgentId && extension.activations.some((activation) => activation.agentId === currentAgentId)
              ? '已启用'
              : '未启用',
        })
      }
    }
    return items
  }, [category, channels, connections, currentAgentId, extensions, needle, page])

  const notice =
    page === null ? '成员加载失败，请稍后重试' : page?.nextCursor ? '仅显示前 100 位成员，可输入名称查找' : undefined
  return { candidates, notice, pending: searchMembers && page === undefined }
}

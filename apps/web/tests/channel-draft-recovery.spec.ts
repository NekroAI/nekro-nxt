import { afterEach, describe, expect, it, vi } from 'vitest'
import { readChannelDraftRecovery, saveChannelDraftRecovery } from '../src/channel-draft-recovery.js'

afterEach(() => vi.unstubAllGlobals())

describe('channel draft recovery across a release refresh', () => {
  it('restores text while dropping stale request identity', () => {
    const storage = new Map<string, string>()
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    })
    expect(saveChannelDraftRecovery({ channel: { text: '未发送的合成草稿', revision: 9, pending: 3 } })).toBe(true)
    expect(readChannelDraftRecovery()).toEqual({ channel: { text: '未发送的合成草稿', revision: 0 } })
    expect(saveChannelDraftRecovery({})).toBe(true)
    expect(readChannelDraftRecovery()).toEqual({})
  })

  it('keeps refresh blocked when tab storage is unavailable', () => {
    vi.stubGlobal('window', {
      sessionStorage: {
        setItem: () => {
          throw new Error('quota')
        },
      },
    })
    expect(saveChannelDraftRecovery({ channel: { text: '示例', revision: 0 } })).toBe(false)
    expect(readChannelDraftRecovery()).toEqual({})
  })

  it('retains the mode for empty channels and never restores an unknown audience as public', () => {
    const storage = new Map<string, string>()
    const old = 'nekro-nxt.channel-drafts.v1'
    const current = 'nekro-nxt.channel-drafts.v2'
    vi.stubGlobal('window', {
      sessionStorage: {
        getItem: (key: string) => storage.get(key),
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    })
    storage.set(old, JSON.stringify({ a: '原有草稿' }))
    expect(readChannelDraftRecovery()['a']?.text).toBe('原有草稿')
    const drafts = {
      a: { text: '仅内部', audience: 'agent-only', revision: 0 },
      b: { text: '', audience: 'channel-only', revision: 0 },
    } as const
    expect(saveChannelDraftRecovery(drafts)).toBe(true)
    expect(storage.has(old)).toBe(false)
    expect(readChannelDraftRecovery()).toEqual(drafts)
    storage.set(current, JSON.stringify({ a: { text: '未识别的范围', audience: 'invalid' } }))
    expect(readChannelDraftRecovery()).toEqual({})
  })
})

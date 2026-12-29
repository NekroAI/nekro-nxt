import { useEffect, useRef, useState } from 'react'
import { ANTIGRAVITY_ENGINE, HostApiContracts, type HostApiResponse } from '@nekro-nxt/contracts'
import { callHostApi } from '../../host-api-client.js'
import type { ModelSummary } from '../../product-runtime.js'
import { Banner, Button, Chip, PropertyList, PropertyRow, Segmented, Select } from '../../ui-kit/index.js'
import { agentModelKey } from './agent-create-draft.js'
import type { AgentDraft, DraftUpdate } from './agent-draft.js'
import { EffortSlider } from './effort-slider.js'
import styles from './agents.module.css'

type Options = HostApiResponse<'antigravityOptions'>
const key = (id: string) => agentModelKey({ provider: ANTIGRAVITY_ENGINE, id })
const prefix = key('')
export const isAntigravity = (modelKey: string) => modelKey.startsWith(prefix)

// Keep the ACP catalog local to the main model field. DSH fallback, vision and summary pickers should not see it.
export function useAgentEngine(draft: AgentDraft, update: DraftUpdate, models: readonly ModelSummary[]) {
  const acp = isAntigravity(draft.modelKey)
  const selected = acp ? decodeURIComponent(draft.modelKey.slice(prefix.length)) : ''
  const [options, setOptions] = useState<Options>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [refresh, retry] = useState(0)
  const loaded = useRef<string | undefined>(undefined)
  const previous = useRef({ modelKey: acp ? '' : draft.modelKey, effort: acp ? '' : draft.effort })
  const setDraft = useRef(update)
  setDraft.current = update
  useEffect(() => {
    if (!acp) {
      loaded.current = undefined
      return
    }
    if (selected && loaded.current === selected) {
      loaded.current = undefined
      return
    }
    const controller = new AbortController()
    setBusy(true)
    setError('')
    void callHostApi(
      HostApiContracts.antigravityOptions,
      {},
      { ...(selected ? { model: selected } : {}) },
      { signal: controller.signal },
    )
      .then((value) => {
        if (controller.signal.aborted) return
        if (!selected) {
          loaded.current = value.model
          setBusy(false)
        }
        setOptions(value)
        if (!selected)
          setDraft.current((current) =>
            current.modelKey === prefix ? { ...current, modelKey: key(value.model) } : current,
          )
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted)
          setError(failure instanceof Error ? failure.message : '无法读取独立账号的模型。')
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => controller.abort()
  }, [acp, selected, refresh])
  const catalog = options?.model === selected && !error && !busy ? options : undefined
  const model: ModelSummary | undefined = !acp
    ? models.find((item) => agentModelKey(item) === draft.modelKey)
    : !catalog
      ? undefined
      : {
          provider: ANTIGRAVITY_ENGINE,
          providerName: 'Antigravity',
          id: catalog.model,
          name: catalog.model,
          inputModalities: ['text', ...(catalog.image ? ['image'] : []), ...(catalog.audio ? ['audio'] : [])],
          ...(catalog.efforts.length
            ? {
                reasoning: {
                  efforts: catalog.efforts.map((id) => ({ id, name: id })),
                  ...(catalog.effort ? { defaultEffort: catalog.effort } : {}),
                },
              }
            : {}),
        }
  const choose = (modelKey: string) => update((current) => ({ ...current, modelKey, effort: '' }))
  const switchEngine = (value: string) => {
    if ((value === 'acp') === acp) return
    if (value === 'acp') {
      previous.current = { modelKey: draft.modelKey, effort: draft.effort }
      setOptions(undefined)
      choose(prefix)
    } else {
      const before = previous.current
      update((current) => ({
        ...current,
        modelKey: before.modelKey || (models[0] ? agentModelKey(models[0]) : ''),
        effort: before.effort,
      }))
    }
  }
  return {
    acp,
    model,
    selected,
    options,
    busy,
    error,
    switchEngine,
    select: (id: string) => choose(key(id)),
    retry: () => {
      if (error && selected) choose(prefix)
      retry((n) => n + 1)
    },
  }
}

export type AgentEngine = ReturnType<typeof useAgentEngine>
export function EnginePicker({
  engine,
  draft,
  update,
}: {
  engine: AgentEngine
  draft: AgentDraft
  update: DraftUpdate
}) {
  const { acp, model, selected, options, busy, error } = engine
  return (
    <>
      <PropertyList>
        <PropertyRow
          label="运行引擎"
          description={acp ? 'Antigravity 暂不支持动态创造。已启用的扩展可在「能力」中授权使用。' : undefined}
        >
          <Segmented
            label="运行引擎"
            value={acp ? 'acp' : 'dsh'}
            onChange={engine.switchEngine}
            options={[
              { value: 'dsh', label: 'DSH' },
              { value: 'acp', label: 'Antigravity' },
            ]}
          />
        </PropertyRow>
        {acp && (
          <>
            <PropertyRow
              label="独立账号"
              badge={
                <Chip tone={error ? 'warn' : model ? 'ok' : 'neutral'}>
                  {busy ? '连接中' : error ? '连接失败' : model ? '已连接' : '待连接'}
                </Chip>
              }
              description="绑定频道后，消息、附件和相关历史会发送给 Google，并消耗独立账号的额度。请确认你接受账号使用风险。"
            >
              <div>
                <Button
                  size="small"
                  variant="ghost"
                  onClick={() => window.open('/settings/antigravity', '_blank', 'noopener,noreferrer')}
                >
                  管理账号
                </Button>
                <Button size="small" disabled={busy} onClick={engine.retry}>
                  {error ? '重新连接' : '刷新模型'}
                </Button>
              </div>
            </PropertyRow>
            {options && (
              <PropertyRow label="主模型" badge={options.image ? <Chip tone="ok">支持视觉</Chip> : undefined}>
                <Select
                  aria-label="主模型"
                  className={styles.modelSelect}
                  value={selected}
                  options={options.models.map((id) => ({ value: id, label: id }))}
                  onValueChange={engine.select}
                />
              </PropertyRow>
            )}
            {model?.reasoning && (
              <PropertyRow label="思考强度" layout="stacked">
                <EffortSlider
                  efforts={model.reasoning.efforts}
                  defaultEffort={model.reasoning.defaultEffort}
                  value={draft.effort}
                  onChange={(effort) => update((current) => ({ ...current, effort }))}
                />
              </PropertyRow>
            )}
          </>
        )}
      </PropertyList>
      {acp && error && <Banner tone="warn">{error}</Banner>}
    </>
  )
}

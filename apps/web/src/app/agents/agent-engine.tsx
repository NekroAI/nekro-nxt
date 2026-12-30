import { useEffect, useRef, useState } from 'react'
import { ANTIGRAVITY_ENGINE, HostApiContracts, type HostApiResponse } from '@nekro-nxt/contracts'
import { callHostApi } from '../../host-api-client.js'
import type { AgentSummary, ModelSummary } from '../../product-runtime.js'
import { Banner, Button, Chip, ConfirmDialog, PropertyList, PropertyRow, Select } from '../../ui-kit/index.js'
import { agentModelKey } from './agent-create-draft.js'
import type { AgentDraft, DraftUpdate } from './agent-draft.js'
import { EngineSelector } from './engine-selector.js'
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
  const force = useRef(false)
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
    const fresh = force.current
    force.current = false
    setBusy(true)
    setError('')
    const read = (reload: boolean) =>
      callHostApi(
        HostApiContracts.antigravityOptions,
        {},
        { ...(selected ? { model: selected } : {}), ...(reload ? { refresh: true } : {}) },
        { signal: controller.signal },
      )
    void read(fresh)
      .then(async (value) => {
        if (controller.signal.aborted) return
        if (value.recheck) {
          setOptions(value)
          value = await read(true)
          if (controller.signal.aborted) return
        }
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
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '无法读取模型，请重试。')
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
  const switchEngine = (value: 'dsh' | 'acp') => {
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
      force.current = true
      if (error && selected) choose(prefix)
      retry((n) => n + 1)
    },
  }
}

export type AgentEngine = ReturnType<typeof useAgentEngine>
export function EnginePicker({
  engine,
  agent,
  draft,
  update,
}: {
  engine: AgentEngine
  agent: AgentSummary | undefined
  draft: AgentDraft
  update: DraftUpdate
}) {
  const { acp, model, selected, options, busy, error } = engine
  const [confirmSwitch, setConfirmSwitch] = useState(false)
  const losesCreation = agent && agent.modelRef?.provider !== ANTIGRAVITY_ENGINE && agent.capabilities.dynamicCreation
  return (
    <>
      <PropertyList>
        <PropertyRow label="运行引擎">
          <EngineSelector
            acp={acp}
            onChange={(value) => {
              if (!acp && value === 'acp') setConfirmSwitch(true)
              else engine.switchEngine(value)
            }}
          />
        </PropertyRow>
      </PropertyList>
      <ConfirmDialog
        open={confirmSwitch}
        onOpenChange={setConfirmSwitch}
        title="Antigravity 暂不支持动态创造"
        confirmLabel="使用 Antigravity"
        onConfirm={() => engine.switchEngine('acp')}
      >
        {losesCreation && (
          <p>
            保存后，「{agent.name}」在所有绑定频道中都将暂停动态创造。
            {draft.capabilities.dynamicCreation
              ? '切回 DSH 后可继续使用。'
              : '你也关闭了动态创造，切回 DSH 后需重新开启。'}
          </p>
        )}
        <p>建议用 DSH 智能体创建和修改扩展。Antigravity 智能体开启「NXT 工具授权」后，可以使用已启用的扩展。</p>
      </ConfirmDialog>
      {acp && (
        <>
          <Banner tone="warn">
            <strong>Antigravity 暂不支持动态创造。</strong>
            如需创建或修改扩展，建议交给 DSH 智能体。
          </Banner>
          <PropertyList>
            <PropertyRow
              label="主模型"
              badge={model && options?.image ? <Chip tone="ok">支持视觉</Chip> : undefined}
              description="所有绑定频道的消息、相关历史、笔记和附件可能会发送给 Google，并消耗共享额度。"
            >
              <div className={styles.createProvider}>
                {options && !error && (
                  <Select
                    aria-label="主模型"
                    className={styles.modelSelect}
                    value={selected || options.model}
                    disabled={busy && !options.recheck}
                    options={options.models.map((id) => ({ value: id, label: id }))}
                    onValueChange={engine.select}
                  />
                )}
                {busy && (
                  <span role="status" className={styles.note}>
                    {options ? '正在更新模型列表…' : '正在读取模型…'}
                  </span>
                )}
                <div className={styles.usageBar}>
                  <Button size="small" disabled={busy} onClick={engine.retry}>
                    {error ? '重试' : '刷新模型'}
                  </Button>
                  <Button
                    size="small"
                    variant="ghost"
                    onClick={() => window.open('/settings/antigravity', '_blank', 'noopener,noreferrer')}
                  >
                    管理账号
                  </Button>
                </div>
              </div>
            </PropertyRow>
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
          </PropertyList>
        </>
      )}
      {acp && error && <Banner tone="warn">{error}</Banner>}
    </>
  )
}

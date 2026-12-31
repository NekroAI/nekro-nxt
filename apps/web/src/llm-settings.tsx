import { LlmProviderRemovalDialog } from './llm-provider-removal.js'
import { SubscriptionAccounts } from './subscription-accounts.js'
import { useProductRuntime } from './product-runtime.js'
import { StaleHostReadError, callHostApi } from './host-api-client.js'
import { ChevronRight, RefreshCw, Trash2 } from 'lucide-react'
import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { HostApiContracts, type HostApiResponse } from '@nekro-nxt/contracts'
import { providerDisplayName } from './provider-labels.js'
import { PROVIDER_PRESETS, presetByKey, presetForBaseURL } from './provider-presets.js'
import { useCredentials } from './credentials/credentials-data.js'
import { relativeTime } from './app/channels/timeline-model.js'
import {
  ModelListEditor,
  ModelListView,
  BULK_TOOLS_FROM,
  SHOWN_MATCHES,
  appendModels,
  matchesModelQuery,
  modelPayload,
  modelRowFromModel,
  modelRowsError,
  modelsById,
  modelsToAdd,
  enrichRows,
  type EditableModel,
  type ModelRow,
} from './llm-model-editor.js'
import {
  Banner,
  Button,
  Chip,
  ConfirmDialog,
  Diagnostics,
  Dialog,
  Disclosure,
  EmptyState,
  Field,
  InfoTip,
  Input,
  Menu,
  ObjectHeader,
  Popover,
  SearchField,
  Segmented,
  Pressable,
  PropertyGroup,
  SecretInput,
  Select,
  Skeleton,
  SwitchRow,
  toast,
  type Tone,
} from './ui-kit/index.js'
import styles from './llm-settings.module.css'

type ProviderSettingsView = HostApiResponse<'llmProviders'>
export type ProviderView = ProviderSettingsView['providers'][number]
type DiscoveredModelView = HostApiResponse<'llmDiscoverModels'>['models'][number]

/** DSH model adapters whose per-route model list product settings can edit. */
const EDITABLE_MODEL_NAMESPACES = new Set(['llm-pi-ai', 'llm-deepseek'])
/** Select value standing for "no route-wide protocol": each catalog model keeps its own. */
const CATALOG_PROTOCOL = '__catalog__'
/** Selection key of a provider that does not exist yet (custom OpenAI-compatible route). */
export const CUSTOM_PROVIDER = '__custom__'

const failure = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause))

type TestModel = Pick<EditableModel, 'id' | 'name'>
const modelName = (model: TestModel): string => model.name || model.id

function TestModelPicker({
  models,
  disabled,
  busy,
  onTest,
}: {
  readonly models: readonly TestModel[]
  readonly disabled: boolean
  readonly busy: boolean
  readonly onTest: (model: TestModel) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const ordered = useMemo(() => modelsById(models), [models])
  const trigger = (
    <Button busy={busy} disabled={disabled}>
      测试连接
    </Button>
  )
  if (ordered.length < BULK_TOOLS_FROM) {
    return (
      <Menu
        align="start"
        trigger={trigger}
        items={[
          { heading: '用哪个模型测试' },
          ...ordered.map((model) => ({
            key: model.id,
            label: modelName(model),
            onSelect: () => onTest(model),
          })),
        ]}
      />
    )
  }
  const matches = ordered.filter((model) => matchesModelQuery(query, model.id, model.name))
  return (
    <Popover
      label="用哪个模型测试"
      align="start"
      trigger={trigger}
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        setQuery('')
      }}
    >
      <div className={styles.testPicker}>
        <SearchField value={query} onChange={setQuery} label="搜索测试模型" placeholder="搜索模型 ID 或名称" />
        <div className={styles.testOptions}>
          {matches.slice(0, SHOWN_MATCHES).map((model) => (
            <Pressable
              key={model.id}
              disabled={disabled}
              onClick={() => {
                setOpen(false)
                onTest(model)
              }}
            >
              {modelName(model)}
              {model.name && model.name !== model.id ? <span>{model.id}</span> : null}
            </Pressable>
          ))}
          {!matches.length ? <span className={styles.muted}>没有匹配的模型</span> : null}
          {matches.length > SHOWN_MATCHES ? (
            <span className={styles.muted}>只显示前 {SHOWN_MATCHES} 个，输入关键词缩小范围。</span>
          ) : null}
        </div>
      </div>
    </Popover>
  )
}

const customProviderKey = (displayName: string, providers: readonly ProviderView[]): string => {
  const base =
    displayName
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-|-$/gu, '') || 'custom-provider'
  let candidate = base
  let suffix = 2
  while (providers.some((provider) => provider.provider === candidate)) {
    candidate = `${base}-${suffix}`
    suffix += 1
  }
  return candidate
}

/** How a provider is wired: user-declared, the generic catalog route, or a fixed built-in adapter. */
export const providerKind = (provider: ProviderView): string =>
  provider.subscription?.active
    ? `${provider.subscription.label} 套餐登录`
    : provider.declared
      ? '自定义接入'
      : provider.settingsNs === 'llm-pi-ai'
        ? '通用接入'
        : '内置固定接入'

export interface ProviderStatus {
  readonly label: string
  readonly tone: Tone
  /** When the latest connection test ran, as a short relative time. */
  readonly when?: string
  /** Why the latest connection test failed; shown behind an info tip. */
  readonly reason?: string
}

/**
 * One status per provider. A registered provider (`active`) is described by its latest connection test of the saved
 * configuration, since registration alone says nothing about whether requests work. Hosts that do not record tests
 * omit `lastTest` and keep the plain "已启用".
 */
export const providerStatus = (provider: ProviderView, now = Date.now()): ProviderStatus => {
  if (provider.configured && provider.subscription?.active && provider.subscription.accountLabel === null) {
    return { label: '未登录', tone: 'warn' }
  }
  if (!provider.active) {
    return provider.configured ? { label: '待启用', tone: 'warn' } : { label: '未配置', tone: 'neutral' }
  }
  const test = provider.lastTest
  if (test === undefined) return { label: '已启用', tone: 'ok' }
  if (test === null) return { label: '未测试', tone: 'neutral' }
  const when = relativeTime(test.at, now)
  return test.ok
    ? { label: '测试通过', tone: 'ok', when }
    : { label: '测试失败', tone: 'bad', when, reason: test.message || '供应商没有说明原因。' }
}

/** The provider page's status: result, when it ran and, after a failure, the reason one tap away. */
export function ProviderStatusChip({ provider }: { readonly provider: ProviderView }) {
  const status = providerStatus(provider)
  return (
    <span className={styles.status}>
      <Chip tone={status.tone}>{status.when ? `${status.label} · ${status.when}` : status.label}</Chip>
      {status.reason ? <InfoTip label="失败原因">{status.reason}</InfoTip> : null}
    </span>
  )
}

/** The shared provider catalog query; the first caller loads it. */
export function useLlmProviders() {
  const store = useProductRuntime().store
  const query = store((state) => state.llmProvidersQuery)
  const load = async (): Promise<ProviderSettingsView | undefined> => {
    try {
      return await store.getState().loadLlmProviders()
    } catch (cause) {
      if (cause instanceof StaleHostReadError) return undefined
      if (query.data) toast(`模型供应商刷新失败：${failure(cause)}`, { tone: 'bad', group: 'llm-provider-refresh' })
      return undefined
    }
  }
  return { settings: query.data ?? null, loading: query.loading, error: query.error, load }
}

const SUBSCRIPTION_OPTION = 'subscription:'

/** Chooses an unconfigured catalog provider or the custom route to start configuring. */
export function AddProviderDialog({
  open,
  onOpenChange,
  providers,
  onPick,
}: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly providers: readonly ProviderView[]
  readonly onPick: (provider: string) => void
}) {
  const store = useProductRuntime().store
  const available = providers.filter((provider) => !provider.configured)
  // A relay already added is not offered again.
  const presets = PROVIDER_PRESETS.filter(
    (preset) => !providers.some((provider) => presetForBaseURL(provider.baseURL ?? undefined) === preset),
  )
  const [candidate, setCandidate] = useState('')
  const [starting, setStarting] = useState(false)
  /** A subscription route is the same provider signed in with an account instead of an API key. */
  const pick = async (): Promise<void> => {
    const subscribed = candidate.startsWith(SUBSCRIPTION_OPTION) ? candidate.slice(SUBSCRIPTION_OPTION.length) : ''
    const provider = providers.find((item) => item.provider === subscribed)
    if (provider) {
      setStarting(true)
      try {
        await callHostApi(
          HostApiContracts.llmSubscriptionAction,
          { provider: provider.provider },
          { action: 'use-subscription', expectedRevision: provider.settingsRevision },
        )
        await store.getState().loadLlmProviders(true)
      } catch (cause) {
        toast(failure(cause), { tone: 'bad', group: 'llm-provider-add' })
        return
      } finally {
        setStarting(false)
      }
    }
    onOpenChange(false)
    onPick(provider?.provider ?? candidate)
  }
  useEffect(() => {
    if (open) setCandidate(presets[0]?.key ?? available[0]?.provider ?? CUSTOM_PROVIDER)
    // Reset only on open; the catalog refreshing must not override the user's pick.
  }, [open])
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="添加模型供应商"
      actions={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button variant="primary" busy={starting} onClick={() => void pick()}>
            开始配置
          </Button>
        </>
      }
    >
      <Field label="模型供应商">
        <Select
          value={candidate}
          onValueChange={(value) => setCandidate(value)}
          options={[
            ...presets.map((preset) => ({
              value: preset.key,
              label: preset.recommended ? `${preset.label}（推荐）` : preset.label,
            })),
            ...available.map((provider) => ({
              value: provider.provider,
              label: providerDisplayName(provider.provider, provider.displayName),
            })),
            ...available
              .filter((provider) => provider.subscription)
              .map((provider) => ({
                value: `${SUBSCRIPTION_OPTION}${provider.provider}`,
                label: `${provider.subscription!.label} 套餐（登录账号）`,
              })),
            { value: CUSTOM_PROVIDER, label: '自定义 OpenAI 兼容供应商' },
          ]}
        />
      </Field>
    </Dialog>
  )
}

/**
 * One provider's configuration: credential, model catalog, connection test, advanced route settings and removal.
 * `providerId` may be {@link CUSTOM_PROVIDER} for a provider that is being created.
 */
export function ModelProviderDetail({
  providerId: requested,
  onSelect,
}: {
  readonly providerId: string
  readonly onSelect: (provider: string) => void
}): ReactNode {
  const store = useProductRuntime().store
  const { settings } = useLlmProviders()
  const preset = presetByKey(requested)
  const customMode = requested === CUSTOM_PROVIDER || preset !== undefined
  const selected = useMemo(
    () => (customMode ? undefined : settings?.providers.find((provider) => provider.provider === requested)),
    [customMode, requested, settings],
  )
  const [displayName, setDisplayName] = useState('')
  const [baseURL, setBaseURL] = useState('')
  const [api, setApi] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [rows, setRows] = useState<readonly ModelRow[]>([])
  const [modelsDirty, setModelsDirty] = useState(false)
  const [picked, setPicked] = useState<readonly EditableModel[]>([])
  const [restoreOpen, setRestoreOpen] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(customMode && preset === undefined)
  const [discovered, setDiscovered] = useState<readonly DiscoveredModelView[]>([])
  const [pending, setPending] = useState<'save' | 'discover' | 'test' | null>(null)
  const [submitted, setSubmitted] = useState(false)
  const [credentialMode, setCredentialMode] = useState<'api-key' | 'subscription'>('api-key')
  const [switchingToSubscription, setSwitchingToSubscription] = useState(false)
  const advancedId = useId()
  const subscription = selected?.subscription
  // Whether extensions may call this provider's models is kept with the credentials; only saved providers have it.
  const credentials = useCredentials(selected?.configured === true)
  const access = credentials.view?.modelProviders.find((provider) => provider.provider === selected?.provider)
  const [accessPending, setAccessPending] = useState(false)

  /** The relay this route points at, for its key link and model filter; follows the address being edited. */
  const keyPreset = presetForBaseURL(baseURL)
  const customEditor = customMode || selected?.declared === true
  const providerId = customMode
    ? settings
      ? customProviderKey(displayName, settings.providers)
      : ''
    : (selected?.provider ?? '')
  const modelsEditable = customEditor || (selected !== undefined && EDITABLE_MODEL_NAMESPACES.has(selected.settingsNs))
  const discoverable = customMode || selected?.discoverable === true
  // Models picked from the discovered ones but not moved into the list yet are saved along with it.
  const pickedAdd = modelsEditable && picked.length > 0 ? appendModels(rows, picked) : undefined
  const savedRows = pickedAdd?.rows ?? rows
  const submitsModels = customEditor || modelsDirty || (pickedAdd?.added ?? 0) > 0
  const catalogRoute = !customEditor && selected?.settingsNs === 'llm-pi-ai'
  const restorable = !customMode && selected?.declared === false && selected.modelsCustomized
  const modelsError = modelsEditable && submitsModels ? modelRowsError(savedRows) : undefined
  const submittedModels = modelPayload(savedRows)
  const testModels = submitsModels ? submittedModels : selected?.models.length ? selected.models : discovered
  const testModel = testModels[0]

  // A different provider (or fresh data for it) resets the draft; typing never does.
  const selectedKey = selected ? `${selected.provider}:${selected.settingsRevision}` : requested
  useEffect(() => {
    setSubmitted(false)
    setDiscovered([])
    setApiKey('')
    setModelsDirty(false)
    setPicked([])
    if (customMode) {
      setDisplayName(preset?.label ?? '')
      setBaseURL(preset?.baseURL ?? '')
      setApi(preset?.api ?? settings?.protocols[0] ?? '')
      setRows([])
      setAdvancedOpen(preset === undefined)
      return
    }
    if (!selected) return
    setCredentialMode(selected.subscription?.active ? 'subscription' : 'api-key')
    setDisplayName(providerDisplayName(selected.provider, selected.displayName))
    setBaseURL(selected.baseURL ?? '')
    setApi(selected.api ?? '')
    setRows(selected.models.map(modelRowFromModel))
  }, [selectedKey])

  if (!settings) return null
  if (!customMode && !selected) {
    return <EmptyState title="没有找到这个供应商" action={<Button onClick={() => onSelect('')}>返回模型</Button>} />
  }

  const setAccess = async (open: boolean): Promise<void> => {
    if (!access || accessPending) return
    setAccessPending(true)
    try {
      credentials.replace(
        await callHostApi(HostApiContracts.setModelProviderAccess, { provider: access.provider }, { open }),
      )
    } catch (cause) {
      toast(failure(cause), { tone: 'bad', group: `llm-provider-access:${access.provider}` })
    } finally {
      setAccessPending(false)
    }
  }

  const discover = async (): Promise<void> => {
    if (!providerId || pending) return
    setPending('discover')
    setDiscovered([])
    try {
      const result = await callHostApi(
        HostApiContracts.llmDiscoverModels,
        {},
        {
          provider: providerId,
          settingsNs: selected?.settingsNs ?? 'llm-pi-ai',
          ...(baseURL.trim() ? { baseURL: baseURL.trim() } : {}),
          ...(api ? { api } : {}),
          ...(apiKey ? { apiKey } : {}),
        },
      )
      // Candidates only: the person picks which ones join the list.
      // A relay lists image, speech and embedding models beside chat ones; each entry offers only what it can serve.
      const offers = presetForBaseURL(baseURL)?.offers
      const models = offers ? result.models.filter((model) => offers(model.id)) : result.models
      setDiscovered(models)
      const missing = modelsToAdd(rows, models).length
      // Models already listed take the thinking levels and context length the provider reports for them.
      const enriched = enrichRows(rows, models)
      const improved = enriched.filter(
        (row, index) => row !== rows[index] && JSON.stringify(row) !== JSON.stringify(rows[index]),
      ).length
      if (improved > 0) {
        setRows(enriched)
        setModelsDirty(true)
      }
      const filled = improved > 0 ? `已为 ${improved} 个模型补充思考强度等信息，保存后生效。` : ''
      toast(
        missing > 0
          ? `已找到 ${models.length} 个可用模型，其中 ${missing} 个尚未加入列表。${filled}`
          : `已找到 ${models.length} 个可用模型，均已在列表中。${filled}`,
        { group: `llm-provider-discover:${providerId}` },
      )
    } catch (cause) {
      toast(failure(cause), { tone: 'bad', group: `llm-provider-discover:${providerId}` })
    } finally {
      setPending(null)
    }
  }

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    setSubmitted(true)
    if (!providerId || (customEditor && (!displayName.trim() || !baseURL.trim() || !api)) || modelsError) return
    const revision = customMode
      ? (settings.providers.find((provider) => provider.settingsNs === 'llm-pi-ai')?.settingsRevision ?? 0)
      : selected?.settingsRevision
    if (revision === undefined || pending) return
    setPending('save')
    try {
      const next = await callHostApi(
        HostApiContracts.llmSaveProvider,
        { provider: providerId },
        {
          expectedRevision: revision,
          ...(apiKey ? { apiKey } : {}),
          ...(baseURL.trim() ? { baseURL: baseURL.trim() } : {}),
          ...(customEditor ? { displayName: displayName.trim() } : {}),
          ...(api && (customEditor || catalogRoute) ? { api } : {}),
          ...(submitsModels ? { models: submittedModels } : {}),
        },
      )
      store.getState().replaceLlmProviders(next)
      setApiKey('')
      setModelsDirty(false)
      setSubmitted(false)
      if (customMode) onSelect(providerId)
      const alsoAdded = pickedAdd?.added ? `，所选的 ${pickedAdd.added} 个模型已一并加入` : ''
      try {
        await store.getState().refreshHost()
        toast(`供应商配置已保存${alsoAdded}`, { group: `llm-provider-save:${providerId}` })
      } catch (refreshError) {
        toast(`配置已保存，但页面数据刷新失败：${failure(refreshError)}`, {
          tone: 'bad',
          group: `llm-provider-save:${providerId}`,
        })
      }
    } catch (cause) {
      toast(failure(cause), { tone: 'bad', group: `llm-provider-save:${providerId}` })
    } finally {
      setPending(null)
    }
  }

  /** The route stops reading its API key (kept in the store) and uses the signed-in account. */
  const useSubscription = async (): Promise<void> => {
    if (!selected) return
    try {
      await callHostApi(
        HostApiContracts.llmSubscriptionAction,
        { provider: selected.provider },
        { action: 'use-subscription', expectedRevision: selected.settingsRevision },
      )
      await store.getState().loadLlmProviders(true)
    } catch (cause) {
      toast(failure(cause), { tone: 'bad', group: `llm-provider-save:${selected.provider}` })
    }
  }

  const restoreModels = async (): Promise<void> => {
    if (!selected) return
    const next = await callHostApi(
      HostApiContracts.llmRestoreProviderModels,
      { provider: selected.provider },
      { expectedRevision: selected.settingsRevision },
    )
    store.getState().replaceLlmProviders(next)
    // The restored catalog may keep the same revision; show it explicitly instead of waiting for a key change.
    const restored = next.providers.find((provider) => provider.provider === selected.provider)
    if (restored) setRows(restored.models.map(modelRowFromModel))
    setModelsDirty(false)
    toast('已恢复供应商自带的模型列表。', { group: `llm-provider-restore:${selected.provider}` })
    void store
      .getState()
      .refreshHost()
      .catch(() => undefined)
  }

  /** The person picks the model the test request goes to, so a failure names the model that was asked. */
  const testConnection = async (model: TestModel): Promise<void> => {
    if (!providerId || pending) return
    setPending('test')
    try {
      await callHostApi(
        HostApiContracts.llmTestProvider,
        {},
        {
          provider: providerId,
          model: model.id,
          settingsNs: selected?.settingsNs ?? 'llm-pi-ai',
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          ...(baseURL.trim() ? { baseURL: baseURL.trim() } : {}),
          ...(api ? { api } : {}),
          models: testModels.map((model) => ({ ...model })),
        },
      )
      toast(`测试通过，可以使用 ${modelName(model)}。`, { group: `llm-provider-test:${providerId}` })
    } catch (cause) {
      toast(`${modelName(model)} 测试失败：${failure(cause)}`, {
        tone: 'bad',
        group: `llm-provider-test:${providerId}`,
      })
    } finally {
      setPending(null)
    }
    // The Host recorded the result; read it back so the status shows it when it matches the saved configuration.
    void store
      .getState()
      .loadLlmProviders(true)
      .catch(() => undefined)
  }

  const displayNameError = submitted && customEditor && !displayName.trim() ? '请输入供应商名称。' : undefined
  const baseUrlError = submitted && customEditor && !baseURL.trim() ? '请输入 API 地址。' : undefined
  const apiError = submitted && customEditor && !api ? '请选择 API 协议。' : undefined
  const canSave =
    settings.writable &&
    Boolean(providerId) &&
    modelsError === undefined &&
    (!customEditor || Boolean(displayName.trim() && baseURL.trim() && api))
  const canTest =
    Boolean(providerId && testModel) && modelsError === undefined && (!customEditor || Boolean(baseURL.trim() && api))
  const title = selected
    ? providerDisplayName(selected.provider, selected.displayName)
    : (preset?.label ?? '自定义供应商')

  return (
    <form
      className={styles.detail}
      autoComplete="off"
      onSubmit={(event) => void save(event)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement && event.target.type === 'search') {
          event.preventDefault()
        }
      }}
    >
      <ObjectHeader
        level={2}
        size="compact"
        title={title}
        status={selected ? <ProviderStatusChip provider={selected} /> : <Chip>新建</Chip>}
        meta={
          selected ? (
            <>
              <span>{providerKind(selected)}</span>
              <span>{selected.models.length} 个模型</span>
              <span>
                {subscription?.active
                  ? subscription.accountLabel
                    ? `${subscription.label} 账号：${subscription.accountLabel}`
                    : `尚未登录 ${subscription.label}`
                  : selected.credential?.configured
                    ? 'API 密钥已保存'
                    : '尚未保存 API 密钥'}
              </span>
            </>
          ) : (
            <span>
              {preset
                ? preset.api === 'anthropic-messages'
                  ? '推荐的模型中转，走 Anthropic 协议'
                  : '推荐的模型中转，兼容 OpenAI 接口'
                : '连接任意 OpenAI 兼容接口'}
            </span>
          )
        }
      />

      <PropertyGroup title="凭据">
        {subscription ? (
          <Segmented
            label="接入方式"
            value={credentialMode}
            onChange={(mode) => {
              setCredentialMode(mode)
              if (mode === 'subscription' && !subscription.active) {
                if (selected?.credential?.configured) setSwitchingToSubscription(true)
                else void useSubscription()
              }
            }}
            options={[
              { value: 'api-key', label: 'API 密钥' },
              { value: 'subscription', label: `${subscription.label} 套餐` },
            ]}
          />
        ) : null}
        {subscription && credentialMode === 'subscription' && subscription.active && selected ? (
          <SubscriptionAccounts provider={selected.provider} />
        ) : credentialMode === 'subscription' ? null : (
          <div className={styles.fields}>
            {customEditor ? (
              <Field label="供应商名称" error={displayNameError}>
                <Input value={displayName} maxLength={80} onChange={(event) => setDisplayName(event.target.value)} />
              </Field>
            ) : null}
            <Field
              label="API 密钥"
              hint={
                keyPreset ? (
                  <a href={keyPreset.keyUrl} target="_blank" rel="noopener noreferrer">
                    获取密钥
                  </a>
                ) : undefined
              }
              tip={
                selected?.credential?.configured
                  ? '留空表示沿用当前密钥；已保存密钥无法查看。'
                  : '保存后的密钥无法查看。'
              }
            >
              <SecretInput
                configured={selected?.credential?.configured === true}
                data-1p-ignore="true"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
              />
            </Field>
            {subscription?.active ? (
              <span className={styles.muted}>
                保存 API 密钥后，这个供应商改用密钥，不再使用 {subscription.label} 账号。
              </span>
            ) : null}
          </div>
        )}
      </PropertyGroup>

      <PropertyGroup
        title="模型"
        description={modelsEditable ? undefined : '这个供应商的模型列表不能修改。'}
        tip={
          modelsEditable
            ? `打开“视觉”的模型可以直接理解频道里的图片。${catalogRoute ? '加入目录外的模型时，需要在高级设置中选择 API 协议。' : ''}`
            : undefined
        }
        actions={
          <>
            {restorable ? <Chip tone="accent">已自定义</Chip> : null}
            {restorable ? (
              <Button size="small" variant="ghost" disabled={pending !== null} onClick={() => setRestoreOpen(true)}>
                恢复默认模型
              </Button>
            ) : null}
          </>
        }
      >
        {modelsEditable ? (
          <ModelListEditor
            key={selectedKey}
            rows={rows}
            discovered={discovered}
            disabled={pending !== null}
            validate={submitsModels}
            revealErrors={submitted}
            onChange={(next) => {
              setRows(next)
              setModelsDirty(true)
            }}
            onPickedChange={setPicked}
          />
        ) : (
          <ModelListView key={selectedKey} models={selected?.models ?? []} />
        )}
      </PropertyGroup>

      {access ? (
        <PropertyGroup title="扩展">
          <SwitchRow
            title="允许智能体主动在扩展配置中使用此供应商模型"
            description={access.open ? undefined : '关闭时，扩展读取模型列表看不到这家供应商的模型。'}
            checked={access.open}
            pending={accessPending}
            onCheckedChange={(open) => void setAccess(open)}
          />
        </PropertyGroup>
      ) : null}

      {customEditor || catalogRoute || selected ? (
        <PropertyGroup
          title={
            <Pressable
              className={styles.disclosureToggle}
              aria-expanded={advancedOpen}
              aria-controls={advancedId}
              onClick={() => setAdvancedOpen(!advancedOpen)}
            >
              <ChevronRight size={14} aria-hidden="true" className={styles.chevron} data-open={advancedOpen} />
              高级设置
            </Pressable>
          }
        >
          <Disclosure open={advancedOpen} id={advancedId}>
            <div className={styles.fields}>
              <Field
                label="API 地址"
                hint={!customEditor ? '留空使用供应商默认地址。' : undefined}
                error={baseUrlError}
              >
                <Input
                  value={baseURL}
                  spellCheck={false}
                  placeholder="https://…/v1"
                  onChange={(event) => setBaseURL(event.target.value)}
                />
              </Field>
              {customEditor ? (
                <Field label="API 协议" error={apiError}>
                  <Select
                    value={api}
                    placeholder="选择协议"
                    onValueChange={(value) => setApi(value)}
                    options={settings.protocols.map((protocol) => ({ value: protocol, label: protocol }))}
                  />
                </Field>
              ) : catalogRoute ? (
                <Field label="API 协议" tip="这个供应商的所有模型都用这个协议。添加目录外的模型时需要选择。">
                  <Select
                    value={api || CATALOG_PROTOCOL}
                    onValueChange={(value) => setApi(value === CATALOG_PROTOCOL ? '' : value)}
                    options={[
                      { value: CATALOG_PROTOCOL, label: '沿用各模型自带协议' },
                      ...settings.protocols.map((protocol) => ({ value: protocol, label: protocol })),
                    ]}
                  />
                </Field>
              ) : null}
            </div>
          </Disclosure>
        </PropertyGroup>
      ) : null}

      {selected ? (
        <Diagnostics
          items={[
            { label: '供应商标识', value: selected.provider },
            { label: '配置区域', value: selected.settingsNs },
            { label: '配置版本', value: String(selected.settingsRevision) },
          ]}
        />
      ) : null}

      {selected?.configured ? (
        <div className={styles.dangerRow}>
          <span className={styles.muted}>
            {selected.declared ? '删除这个自定义供应商及其模型。' : '移除已保存的配置，供应商仍留在目录中。'}
          </span>
          <Button
            variant="danger"
            icon={<Trash2 size={14} aria-hidden="true" />}
            disabled={pending !== null}
            onClick={() => setRemoving(true)}
          >
            {selected.declared ? '删除供应商' : '移除配置'}
          </Button>
        </div>
      ) : null}

      <div className={styles.actionBar}>
        <div className={styles.actionBarStart}>
          {discoverable ? (
            <Button
              busy={pending === 'discover'}
              disabled={!providerId || pending !== null}
              onClick={() => void discover()}
            >
              获取可用模型
            </Button>
          ) : null}
          <TestModelPicker
            models={testModels}
            busy={pending === 'test'}
            disabled={!canTest || pending !== null}
            onTest={(model) => void testConnection(model)}
          />
        </div>
        <Button type="submit" variant="primary" busy={pending === 'save'} disabled={!canSave || pending !== null}>
          保存供应商
        </Button>
      </div>

      {removing && selected ? (
        <LlmProviderRemovalDialog
          key={selected.provider}
          provider={selected.provider}
          onClose={() => setRemoving(false)}
          onRemoved={(next) => {
            store.getState().replaceLlmProviders(next)
            setRemoving(false)
            // Back to the overview: the removed provider is gone and nothing else was asked for.
            onSelect('')
            toast('供应商配置已移除，API 密钥已保留。', { group: 'llm-provider-remove' })
            void store
              .getState()
              .refreshHost()
              .catch((cause: unknown) => {
                toast(`配置已移除，但页面数据刷新失败：${failure(cause)}`, {
                  tone: 'bad',
                  group: 'llm-provider-remove-refresh',
                })
              })
          }}
        />
      ) : null}
      <ConfirmDialog
        open={switchingToSubscription}
        onOpenChange={(open) => {
          setSwitchingToSubscription(open)
          if (!open && !subscription?.active) setCredentialMode('api-key')
        }}
        title={`改用 ${subscription?.label ?? ''} 套餐`}
        confirmLabel="改用套餐"
        onConfirm={useSubscription}
      >
        {title}将改用登录的 {subscription?.label} 账号发送请求。已保存的 API 密钥会保留，之后可以随时改回。
      </ConfirmDialog>
      <ConfirmDialog
        open={restoreOpen}
        onOpenChange={setRestoreOpen}
        title="恢复默认模型"
        confirmLabel="恢复默认模型"
        onConfirm={restoreModels}
      >
        {title}将改回供应商自带的模型列表，在这里新增或修改的模型会被移除。使用被移除模型的智能体需要重新选择模型。
      </ConfirmDialog>
    </form>
  )
}

/** Loading and failure states shared by the model settings views. */
export function ProviderCatalogState({ onRetry }: { readonly onRetry: () => void }): ReactNode {
  const { settings, error } = useLlmProviders()
  if (settings) return null
  if (!error) {
    return (
      <div className={styles.loading} role="status" aria-label="正在读取模型供应商">
        <Skeleton height={28} width="40%" />
        <Skeleton height={120} />
      </div>
    )
  }
  return (
    <EmptyState
      title="无法读取模型供应商"
      action={
        <Button icon={<RefreshCw size={14} aria-hidden="true" />} onClick={onRetry}>
          重新加载
        </Button>
      }
    >
      {error || '请检查连接后重试。'}
    </EmptyState>
  )
}

/** Inline credential form used where a model is needed right away (creating the first agent). */
export function AddModelProviderForm({ onSaved }: { readonly onSaved?: () => void }): ReactNode {
  const store = useProductRuntime().store
  const { settings, error: queryError, load } = useLlmProviders()
  const [providerId, setProviderId] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    void load().then((next) => {
      if (!next) return
      setProviderId((current) =>
        next.providers.some((provider) => provider.provider === current)
          ? current
          : (next.providers.find((provider) => !provider.configured)?.provider ?? next.providers[0]?.provider ?? ''),
      )
    })
  }, [])

  const selected = settings?.providers.find((provider) => provider.provider === providerId)
  const saveable = settings?.writable === true && providerId !== ''

  const save = async (): Promise<void> => {
    if (!settings || !selected || saving) return
    if (!apiKey.trim() && !selected.credential?.configured) {
      setError('请输入 API 密钥。')
      return
    }
    setSaving(true)
    setError('')
    try {
      const next = await callHostApi(
        HostApiContracts.llmSaveProvider,
        { provider: selected.provider },
        { expectedRevision: selected.settingsRevision, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) },
      )
      store.getState().replaceLlmProviders(next)
      setApiKey('')
      try {
        await store.getState().refreshHost()
        toast('供应商配置已保存', { group: `llm-provider-save:${selected.provider}` })
        onSaved?.()
      } catch (refreshError) {
        toast(`配置已保存，但页面数据刷新失败：${failure(refreshError)}`, {
          tone: 'bad',
          group: `llm-provider-save:${selected.provider}`,
        })
      }
    } catch (cause) {
      setError(failure(cause))
    } finally {
      setSaving(false)
    }
  }

  if (!settings && !queryError) {
    return (
      <div className={styles.loading} role="status" aria-label="正在读取模型供应商">
        <Skeleton height={32} />
        <Skeleton height={32} />
      </div>
    )
  }
  if (!settings) {
    return (
      <Banner tone="bad" action={<Button onClick={() => void load()}>重新加载</Button>}>
        无法读取模型供应商：{queryError || '请检查连接后重试。'}
      </Banner>
    )
  }
  if (settings.providers.length === 0) {
    return <Banner tone="info">没有可配置的供应商，请到「设置 → 运行引擎 → DSH」添加。</Banner>
  }

  return (
    <div className={styles.compactForm}>
      <Field label="模型供应商">
        <Select
          value={providerId}
          onValueChange={(value) => setProviderId(value)}
          options={settings.providers.map((provider) => ({
            value: provider.provider,
            label: providerDisplayName(provider.provider, provider.displayName),
          }))}
        />
      </Field>
      <Field label="API 密钥" tip="保存后的密钥无法查看。" error={error || undefined}>
        <SecretInput
          configured={selected?.credential?.configured === true}
          data-1p-ignore="true"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
        />
      </Field>
      <div className={styles.compactActions}>
        <Button variant="primary" busy={saving} disabled={!saveable} onClick={() => void save()}>
          保存供应商
        </Button>
      </div>
    </div>
  )
}

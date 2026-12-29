import { AntigravitySection } from './antigravity-section.js'
import { ANTIGRAVITY_ENGINE } from '@nekro-nxt/contracts'
import { presetByKey } from '../../provider-presets.js'
import { CommandsSection } from './commands-section.js'
import { SectionHead } from './section-head.js'
import {
  Bell,
  Blocks,
  ChevronRight,
  Cpu,
  HardDrive,
  Inbox,
  PackagePlus,
  Info,
  MessageCircle,
  MessagesSquare,
  MonitorSmartphone,
  Palette,
  Plug,
  Plus,
  ScrollText,
  SquareSlash,
  Upload,
  ShieldCheck,
  KeyRound,
  Link2,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import {
  DSH_GROUP_LABEL,
  DshCatalogState,
  DshPluginDetail,
  InstallDshPluginDialog,
  dshEntryStatus,
  useDshCatalog,
  type DshSettingsCatalogEntry,
} from '../../dsh-extension-settings.js'
import {
  AddProviderDialog,
  CUSTOM_PROVIDER,
  ModelProviderDetail,
  ProviderCatalogState,
  providerKind,
  providerStatus,
  useLlmProviders,
  type ProviderView,
} from '../../llm-settings.js'
import { CompactionModelField } from '../agents/compaction-model.js'
import type {
  CompactionSettings,
  ModelFallbackSettings,
  MessagePacing,
  SubConversationRetention,
} from '@nekro-nxt/contracts'
import { AddonsSection } from './addons-section.js'
import { workspaceApi } from '../../host-api-client.js'
import { providerDisplayName } from '../../provider-labels.js'
import { useProductRuntime, useProductStore, useUiStateStore } from '../../product-runtime.js'
import {
  Button,
  Chip,
  DataTable,
  EmptyState,
  Input,
  ListPane,
  MainContent,
  MasterDetail,
  PropertyGroup,
  PropertyList,
  PropertyRow,
  Segmented,
  Select,
  SelectionList,
  Skeleton,
  Switch,
  toast,
  WorkbenchPage,
  type Column,
  Ambient,
  RevealText,
} from '../../ui-kit/index.js'
import { useDensity } from '../model/density.js'
import { useGo } from '../model/nav.js'
import { useCrumb } from '../shell/crumb.js'
import { useProductUpdates, versionDescription } from '../shell/product-updates.js'
import { AccessSection, useManagementAccessAvailable } from './access-section.js'
import { CredentialsSection } from './credentials-section.js'
import { LinkedAccountsSection } from './linked-accounts-section.js'
import { AdministratorsSection } from './administrators-section.js'
import { LogSettings } from '../logs/log-settings.js'
import { FeedbackSettingsSection } from './feedback-section.js'
import { StorageSection } from './storage-section.js'
import { HostRestartRow } from './restart-row.js'
import { NotificationsSection } from './notifications-section.js'
import { formatBytes } from '../../desktop-storage.js'
import { useDesktopUpdate, type DesktopPlatform } from '../../desktop-update.js'
import styles from './settings.module.css'

// The narrow selector follows the same order as the grouped sidebar.
const GROUPS = [
  { key: 'runtime', label: '智能体运行' },
  { key: 'links', label: '扩展与集成' },
  { key: 'permission', label: '账号与授权' },
  { key: 'client', label: '客户端' },
  { key: 'system', label: '系统' },
] as const

const SECTIONS = [
  { key: 'models', label: '运行引擎', group: 'runtime', icon: <Cpu size={16} /> },
  { key: 'chat', label: '会话与上下文', group: 'runtime', icon: <MessagesSquare size={16} /> },
  { key: 'messages', label: '消息与回应', group: 'runtime', icon: <MessageCircle size={16} /> },
  { key: 'dsh', label: 'DSH 插件', group: 'links', icon: <Blocks size={16} /> },
  { key: 'addons', label: '附加功能', group: 'links', icon: <PackagePlus size={16} /> },
  { key: 'adapters', label: '平台适配器', group: 'links', icon: <Plug size={16} /> },
  { key: 'credentials', label: '凭据', group: 'permission', icon: <KeyRound size={16} /> },
  { key: 'accounts', label: '关联账号', group: 'permission', icon: <Link2 size={16} /> },
  { key: 'administrators', label: '管理员', group: 'permission', icon: <ShieldCheck size={16} /> },
  { key: 'commands', label: '聊天命令', group: 'permission', icon: <SquareSlash size={16} /> },
  { key: 'appearance', label: '外观', group: 'client', icon: <Palette size={16} /> },
  { key: 'notifications', label: '通知', group: 'client', icon: <Bell size={16} /> },
  { key: 'access', label: '登录与访问', group: 'system', icon: <MonitorSmartphone size={16} /> },
  { key: 'storage', label: '存储与备份', group: 'system', icon: <HardDrive size={16} /> },
  { key: 'logs', label: '日志保存', group: 'system', icon: <ScrollText size={16} /> },
  { key: 'feedback', label: '社区反馈', group: 'system', icon: <Inbox size={16} /> },
  { key: 'about', label: '关于', group: 'system', icon: <Info size={16} /> },
] as const

type SectionKey = (typeof SECTIONS)[number]['key']

const isSection = (value: string | undefined): value is SectionKey => SECTIONS.some((item) => item.key === value)

/** Configured providers, usable ones first, in catalog order otherwise. */
const listedProviders = (providers: readonly ProviderView[]): readonly ProviderView[] =>
  providers.filter((provider) => provider.configured).sort((a, b) => Number(b.active) - Number(a.active))

const DSH_GROUPS = ['builtin', 'installed', 'runtime'] as const

export default function SettingsSpace() {
  const { section: route, item } = useParams<{ section: string; item: string }>()
  const acp = route === 'antigravity'
  const section = acp ? 'models' : route === 'conversations' ? 'chat' : route
  const [params, setParams] = useSearchParams()
  const navigate = useNavigate()
  const current = SECTIONS.find((item) => item.key === section)
  // The highlight answers the click at once; the address and the section's page follow in a routing transition.
  const [picked, setPicked] = useState<{ readonly key: string; readonly from: string | undefined }>()
  if (picked !== undefined && picked.from !== section) setPicked(undefined)
  const highlighted = picked?.key ?? section
  // Sign-in exists only when this page reaches the Server through its management edge.
  const accessAvailable = useManagementAccessAvailable()
  const sections = SECTIONS.filter((item) => item.key !== 'access' || accessAvailable || section === 'access')
  useCrumb('设置', current?.label)
  const llm = useLlmProviders()
  const dsh = useDshCatalog(section === 'dsh')
  const providers = llm.settings?.providers ?? []
  const requestedProvider = params.get('provider') ?? ''
  // Only what the address names is open; without it the section shows its overview instead of jumping to an item.
  const providerId =
    requestedProvider === CUSTOM_PROVIDER ||
    presetByKey(requestedProvider) !== undefined ||
    providers.some((provider) => provider.provider === requestedProvider)
      ? requestedProvider
      : ''
  const requestedEntry = params.get('entry') ?? ''
  const dshEntry = dsh.entries.find((entry) => entry.id === requestedEntry)
  useEffect(() => {
    if (section === 'models' && !acp && !llm.settings && !llm.loading) void llm.load()
  }, [section, acp])
  // 社区地址已移到「社区 → 账号」底部，旧地址直接带过去。
  if (section === 'community') return <Navigate to="/community/account" replace />
  // 界面检查和检索并入了附加功能。
  if (section === 'verification') return <Navigate to="/settings/addons/browser" replace />
  if (section === 'retrieval') return <Navigate to="/settings/addons/retrieval" replace />
  if (!isSection(section)) return <Navigate to="/settings/models" replace />
  if (item !== undefined && section !== 'addons') return <Navigate to={`/settings/${section}`} replace />

  const selectProvider = (provider: string) =>
    void navigate(provider ? `/settings/models?provider=${encodeURIComponent(provider)}` : '/settings/models')

  return (
    <WorkbenchPage
      list={
        <ListPane title="设置" label="设置">
          <SelectionList selectedKey={highlighted}>
            {GROUPS.map((group) => (
              <div key={group.key} className={styles.navGroup} role="group" aria-label={group.label}>
                <div className={styles.navGroupLabel}>{group.label}</div>
                {sections
                  .filter((item) => item.group === group.key)
                  .map((item) => (
                    <Link
                      key={item.key}
                      to={`/settings/${item.key}`}
                      className={styles.row}
                      data-selected={highlighted === item.key}
                      onClick={(event) => {
                        if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey)
                          setPicked({ key: item.key, from: section })
                      }}
                      aria-current={item.key === section ? 'page' : undefined}
                    >
                      {item.icon}
                      {item.label}
                    </Link>
                  ))}
              </div>
            ))}
          </SelectionList>
        </ListPane>
      }
    >
      {acp ? (
        <MainContent width="readable">
          <NarrowNav section="models" />
          <EngineSwitch acp />
          <AntigravitySection />
          <EngineAgents acp />
        </MainContent>
      ) : section === 'models' ? (
        <ModelsSection
          providers={providers}
          providerId={providerId}
          ready={llm.settings !== null}
          onRetry={() => void llm.load()}
          onSelect={selectProvider}
        />
      ) : section === 'addons' ? (
        <AddonsSection
          id={item}
          lead={<NarrowNav section="addons" />}
          onSelect={(id) => void navigate(id ? `/settings/addons/${id}` : '/settings/addons')}
        />
      ) : section === 'credentials' ? (
        <CredentialsSection lead={<NarrowNav section="credentials" />} />
      ) : section === 'accounts' ? (
        <LinkedAccountsSection lead={<NarrowNav section="accounts" />} />
      ) : section === 'dsh' ? (
        <DshSection
          entry={dshEntry}
          entries={dsh.entries}
          loading={dsh.loading}
          error={dsh.error}
          onRefresh={dsh.refresh}
          onSelect={(id) => setParams(id ? { entry: id } : {})}
        />
      ) : (
        // Every settings section shares one readable width and the same left edge (05 §6.1).
        <MainContent width="readable">
          <NarrowNav section={section} />
          {section === 'administrators' ? <AdministratorsSection /> : null}
          {section === 'commands' ? (
            <>
              <SectionHead title="聊天命令" subtitle="在群聊和私聊里用 / 开头执行的命令。" />
              <CommandsSection />
            </>
          ) : null}

          {section === 'logs' ? <LogSettings /> : null}
          {section === 'adapters' ? <Adapters /> : null}
          {section === 'chat' ? <Chat /> : null}
          {section === 'messages' ? <Messages /> : null}
          {section === 'notifications' ? <NotificationsSection /> : null}
          {section === 'feedback' ? <FeedbackSettingsSection /> : null}
          {section === 'access' ? (
            <>
              <SectionHead title="登录与访问" />
              <AccessSection />
            </>
          ) : null}
          {section === 'appearance' ? <Appearance /> : null}
          {section === 'storage' ? <StorageSection /> : null}
          {section === 'about' ? <About /> : null}
        </MainContent>
      )}
    </WorkbenchPage>
  )
}

/** Below 1100px the settings list collapses; this selector keeps every section reachable. */
function NarrowNav({ section }: { readonly section: SectionKey }) {
  const navigate = useNavigate()
  const accessAvailable = useManagementAccessAvailable()
  return (
    <div className={styles.narrowNav}>
      <Select
        aria-label="设置分节"
        value={section}
        options={SECTIONS.filter((item) => item.key !== 'access' || accessAvailable || section === 'access').map(
          (item) => ({ value: item.key, label: item.label }),
        )}
        onValueChange={(value) => void navigate(`/settings/${value}`)}
      />
    </div>
  )
}

function EngineSwitch({ acp = false }: { acp?: boolean }) {
  const navigate = useNavigate()
  return (
    <div className={styles.actions}>
      <Segmented
        label="运行引擎"
        value={acp ? 'antigravity' : 'models'}
        options={[
          { value: 'models', label: 'DSH' },
          { value: 'antigravity', label: 'Antigravity' },
        ]}
        onChange={(value) => void navigate('/settings/' + value)}
      />
    </div>
  )
}

function EngineAgents({ acp = false }: { acp?: boolean }) {
  const all = useProductStore((state) => state.agents)
  const agents = all.filter((agent) => (agent.modelRef?.provider === ANTIGRAVITY_ENGINE) === acp)
  return (
    <PropertyGroup title={'使用此引擎的智能体 · ' + agents.length}>
      {agents.length ? (
        <PropertyList>
          {agents.map((agent) => (
            <PropertyRow
              key={agent.id}
              label={
                <Link className={styles.link} to={'/agents/' + agent.id}>
                  {agent.name}
                </Link>
              }
              description={agent.modelRef?.model ?? agent.model}
            >
              <span className={styles.muted}>{agent.channels.length} 个频道</span>
            </PropertyRow>
          ))}
        </PropertyList>
      ) : (
        <p className={styles.note}>还没有智能体使用此引擎。</p>
      )}
    </PropertyGroup>
  )
}

function ModelsSection({
  providers,
  providerId,
  ready,
  onRetry,
  onSelect,
}: {
  readonly providers: readonly ProviderView[]
  readonly providerId: string
  readonly ready: boolean
  readonly onRetry: () => void
  readonly onSelect: (provider: string) => void
}) {
  const [adding, setAdding] = useState(false)
  const configured = listedProviders(providers)
  const columns: readonly Column<ProviderView>[] = [
    {
      key: 'name',
      header: '供应商',
      width: 'minmax(200px, 2fr)',
      render: (provider) => (
        <span className={styles.adapterName}>
          <b>{providerDisplayName(provider.provider, provider.displayName)}</b>
          <span className={styles.muted}>{providerKind(provider)}</span>
        </span>
      ),
    },
    {
      key: 'status',
      header: '状态',
      width: 'minmax(96px, 0.8fr)',
      render: (provider) => {
        const status = providerStatus(provider)
        return (
          <span className={styles.providerStatus}>
            <Chip tone={status.tone} dot>
              {status.label}
            </Chip>
            {status.when ? <span className={styles.muted}>{status.when}</span> : null}
          </span>
        )
      },
    },
    {
      key: 'models',
      header: '模型',
      width: 'minmax(80px, 0.6fr)',
      priority: 2,
      render: (provider) => <span className={styles.muted}>{provider.models.length} 个</span>,
    },
    {
      key: 'open',
      header: <span className={styles.srOnly}>打开</span>,
      width: '40px',
      align: 'end',
      render: () => <ChevronRight size={16} className={styles.rowChevron} aria-hidden="true" />,
    },
  ]
  const list = (
    <>
      <NarrowNav section="models" />
      <EngineSwitch />
      <SectionHead
        title="模型"
        actions={
          ready ? (
            <Button size="small" icon={<Plus size={14} aria-hidden="true" />} onClick={() => setAdding(true)}>
              添加供应商
            </Button>
          ) : undefined
        }
      />
      {!ready ? (
        <ProviderCatalogState onRetry={onRetry} />
      ) : configured.length > 0 ? (
        <DataTable
          label="模型供应商"
          columns={columns}
          rows={configured}
          rowKey={(provider) => provider.provider}
          selectedKey={providerId || undefined}
          onSelect={(provider) => onSelect(provider.provider)}
        />
      ) : (
        <EmptyState
          icon={<Cpu size={22} />}
          title="还没有配置模型供应商"
          action={
            <Button variant="primary" onClick={() => setAdding(true)}>
              添加供应商
            </Button>
          }
        >
          使用 DSH 的智能体需要至少一个可用的模型供应商。
        </EmptyState>
      )}
      {ready ? <FallbackCooldowns /> : null}
      <EngineAgents />
      <AddProviderDialog open={adding} onOpenChange={setAdding} providers={providers} onPick={onSelect} />
    </>
  )
  return (
    <MasterDetail
      label="模型供应商"
      lead={<NarrowNav section="models" />}
      list={list}
      selectedKey={providerId || undefined}
      back={{ label: '全部供应商', onBack: () => onSelect('') }}
      detail={
        ready && providerId ? (
          <ModelProviderDetail key={providerId} providerId={providerId} onSelect={onSelect} />
        ) : undefined
      }
    />
  )
}

function DshSection({
  entry,
  entries,
  loading,
  error,
  onRefresh,
  onSelect,
}: {
  readonly entry: DshSettingsCatalogEntry | undefined
  readonly entries: readonly DshSettingsCatalogEntry[]
  readonly loading: boolean
  readonly error: string
  readonly onRefresh: () => Promise<void>
  readonly onSelect: (id: string) => void
}) {
  const [installing, setInstalling] = useState(false)
  const ordered = DSH_GROUPS.flatMap((group) => entries.filter((item) => item.group === group))
  const columns: readonly Column<DshSettingsCatalogEntry>[] = [
    {
      key: 'name',
      header: '插件',
      width: 'minmax(200px, 2fr)',
      render: (item) => (
        <span className={styles.adapterName}>
          <b>{item.label}</b>
          <span className={styles.muted}>{item.namespaces.length > 0 ? '可配置' : '无配置项'}</span>
        </span>
      ),
    },
    {
      key: 'source',
      header: '来源',
      width: 'minmax(96px, 0.8fr)',
      priority: 2,
      render: (item) => <span className={styles.muted}>{DSH_GROUP_LABEL[item.group]}</span>,
    },
    {
      key: 'status',
      header: '状态',
      width: 'minmax(96px, 0.8fr)',
      // Only a real state earns a label; the neutral fallback is the source, already in its own column.
      render: (item) => {
        const status = dshEntryStatus(item)
        return status.tone === 'neutral' ? (
          <span className={styles.muted}>—</span>
        ) : (
          <Chip tone={status.tone} dot>
            {status.label}
          </Chip>
        )
      },
    },
    {
      key: 'open',
      header: <span className={styles.srOnly}>打开</span>,
      width: '40px',
      align: 'end',
      render: () => <ChevronRight size={16} className={styles.rowChevron} aria-hidden="true" />,
    },
  ]
  const list = (
    <>
      <NarrowNav section="dsh" />
      <SectionHead
        title="DSH 插件"
        actions={
          <Button size="small" icon={<Upload size={14} aria-hidden="true" />} onClick={() => setInstalling(true)}>
            安装插件
          </Button>
        }
      />
      {ordered.length > 0 ? (
        <DataTable
          label="DSH 插件"
          columns={columns}
          rows={ordered}
          rowKey={(item) => item.id}
          selectedKey={entry?.id}
          onSelect={(item) => onSelect(item.id)}
        />
      ) : (
        <DshCatalogState loading={loading} error={error} onRetry={() => void onRefresh()} />
      )}
      <InstallDshPluginDialog open={installing} onOpenChange={setInstalling} onInstalled={() => void onRefresh()} />
    </>
  )
  return (
    <MasterDetail
      label="DSH 插件列表"
      lead={<NarrowNav section="dsh" />}
      list={list}
      selectedKey={entry?.id}
      back={{ label: '全部插件', onBack: () => onSelect('') }}
      detail={
        entry ? (
          <DshPluginDetail key={entry.id} entry={entry} onRefresh={onRefresh} onRemoved={() => onSelect('')} />
        ) : undefined
      }
    />
  )
}

type AdapterView = ReturnType<typeof useAdapterRows>[number]

function useAdapterRows() {
  const adapters = useProductStore((state) => state.connectionAdapters)
  const extensions = useProductStore((state) => state.extensions)
  const connections = useProductStore((state) => state.connections)
  return adapters.map((adapter) => ({
    adapter,
    source: extensions.find(
      (extension) =>
        extension.provides.includes('adapter') &&
        extension.revisions.some((revision) => revision.contributions.includes(`适配器：${adapter.key}`)),
    ),
    accounts: connections.filter((connection) => connection.adapterKey === adapter.key).length,
  }))
}

/** Installed platform adapters with their real source; adding an account happens in wiring. */
function Adapters() {
  const rows = useAdapterRows()
  const go = useGo()
  const columns: readonly Column<AdapterView>[] = [
    {
      key: 'name',
      header: '适配器',
      width: 'minmax(220px, 2.4fr)',
      render: ({ adapter }) => (
        <span className={styles.adapterName}>
          <b>{adapter.displayName}</b>
          {adapter.description ? <span className={styles.muted}>{adapter.description}</span> : null}
        </span>
      ),
    },
    {
      key: 'source',
      header: '来源',
      width: 'minmax(120px, 1fr)',
      priority: 2,
      render: ({ source }) =>
        source ? (
          <Link to={`/workshop/extensions/${source.id}`} className={styles.source}>
            本地扩展 · {source.name}
          </Link>
        ) : (
          <Chip>内置</Chip>
        ),
    },
    {
      key: 'accounts',
      header: '账号',
      width: 'minmax(96px, 0.8fr)',
      render: ({ adapter, accounts }) =>
        adapter.provisioning === 'user-created' ? (
          <span className={styles.muted}>{accounts > 0 ? `${accounts} 个账号` : '还没有账号'}</span>
        ) : (
          <span className={styles.muted}>由本机自动管理</span>
        ),
    },
    {
      key: 'action',
      header: <span className={styles.srOnly}>操作</span>,
      width: '104px',
      align: 'end',
      render: ({ adapter }) =>
        adapter.provisioning === 'user-created' ? (
          <Button size="small" onClick={() => go(`/wiring/new?adapter=${encodeURIComponent(adapter.key)}`)}>
            添加账号
          </Button>
        ) : null,
    },
  ]
  return (
    <>
      <SectionHead title="平台适配器" />
      <DataTable
        label="平台适配器"
        // The source column only says something once an adapter comes from a local extension.
        columns={rows.some((row) => row.source) ? columns : columns.filter((column) => column.key !== 'source')}
        rows={rows}
        rowKey={({ adapter }) => adapter.key}
        empty="没有已安装的平台适配器"
      />
    </>
  )
}

const PACING_OPTIONS: readonly { readonly value: MessagePacing; readonly label: string }[] = [
  { value: 'off', label: '不等待' },
  { value: 'fast', label: '短' },
  { value: 'normal', label: '适中' },
  { value: 'slow', label: '长' },
]

const minutesLabel = (minutes: number) => (minutes < 60 ? `${minutes} 分钟` : `${minutes / 60} 小时`)
const UNAVAILABLE_COOLDOWN_OPTIONS = [5, 10, 30, 60].map((minutes) => ({
  value: String(minutes),
  label: minutesLabel(minutes),
}))
const QUOTA_COOLDOWN_OPTIONS = [30, 60, 180, 360, 1440].map((minutes) => ({
  value: String(minutes),
  label: minutesLabel(minutes),
}))
/** The saved value stays selectable when it is not one of the presets. */
const withCurrent = (options: readonly { value: string; label: string }[], minutes: number) =>
  options.some((option) => option.value === String(minutes))
    ? options
    : [...options, { value: String(minutes), label: minutesLabel(minutes) }]

/**
 * How long a model that failed is passed over before conversations try it again. Which models an agent falls back to
 * is chosen on the agent; this only decides when it goes back.
 */
function FallbackCooldowns() {
  const [settings, setSettings] = useState<ModelFallbackSettings>()
  useEffect(() => {
    const controller = new AbortController()
    workspaceApi
      .getModelFallbackSettings({ signal: controller.signal })
      .then(setSettings)
      .catch(() => undefined)
    return () => controller.abort()
  }, [])
  const save = (next: ModelFallbackSettings) => {
    const previous = settings
    setSettings(next)
    workspaceApi.updateModelFallbackSettings(next).catch((error: unknown) => {
      setSettings(previous)
      toast(error instanceof Error ? error.message : String(error), { tone: 'bad' })
    })
  }
  return (
    <PropertyGroup title="备用模型">
      <PropertyList>
        <PropertyRow
          label="限流或出错后"
          tip="主模型持续限流、服务出错或超时，重试几次仍失败后，智能体改用备用模型；过了这段时间，收到新消息时再试主模型。"
        >
          {settings === undefined ? (
            <Skeleton width={160} height={28} />
          ) : (
            <Select
              aria-label="限流或出错后多久再试主模型"
              value={String(settings.unavailableCooldownMinutes)}
              options={withCurrent(UNAVAILABLE_COOLDOWN_OPTIONS, settings.unavailableCooldownMinutes)}
              onValueChange={(value) => save({ ...settings, unavailableCooldownMinutes: Number(value) })}
            />
          )}
        </PropertyRow>
        <PropertyRow
          label="额度用完后"
          tip="主模型额度或余额用完时，智能体立即改用备用模型；过了这段时间，收到新消息时再试主模型。"
        >
          {settings === undefined ? (
            <Skeleton width={160} height={28} />
          ) : (
            <Select
              aria-label="额度用完后多久再试主模型"
              value={String(settings.quotaCooldownMinutes)}
              options={withCurrent(QUOTA_COOLDOWN_OPTIONS, settings.quotaCooldownMinutes)}
              onValueChange={(value) => save({ ...settings, quotaCooldownMinutes: Number(value) })}
            />
          )}
        </PropertyRow>
      </PropertyList>
    </PropertyGroup>
  )
}

const COMPACTION_WAIT_OPTIONS = [15, 30, 60, 120, 180, 300, 600].map((seconds) => ({
  value: String(seconds),
  label: seconds < 60 ? seconds + ' 秒' : `${seconds / 60} 分钟`,
}))

function Messages() {
  const [pacing, setPacing] = useState<MessagePacing>()
  useEffect(() => {
    const controller = new AbortController()
    workspaceApi
      .getMessagePacingSettings({ signal: controller.signal })
      .then((settings) => setPacing(settings.pacing))
      .catch(() => undefined)
    return () => controller.abort()
  }, [])
  const change = (next: MessagePacing) => {
    const previous = pacing
    setPacing(next)
    workspaceApi.updateMessagePacingSettings({ pacing: next }).catch((error: unknown) => {
      setPacing(previous)
      toast(error instanceof Error ? error.message : String(error), { tone: 'bad' })
    })
  }
  return (
    <>
      <SectionHead title="消息与回应" />
      <PropertyList>
        <PropertyRow label="连发间隔" tip="智能体一次连着发几条消息时，每条之间停一下再发，字多的停得久一些。">
          {pacing === undefined ? (
            <Skeleton width={220} height={28} />
          ) : (
            <Segmented label="连发间隔" value={pacing} onChange={change} options={PACING_OPTIONS} />
          )}
        </PropertyRow>
      </PropertyList>
    </>
  )
}
function Chat() {
  const [compaction, setCompaction] = useState<CompactionSettings>()
  const [idleThreshold, setIdleThreshold] = useState('')
  const [compactionSaving, setCompactionSaving] = useState(false)
  const compactionSavePending = useRef(false)
  useEffect(() => {
    const controller = new AbortController()
    workspaceApi
      .getCompactionSettings({ signal: controller.signal })
      .then((settings) => {
        setCompaction(settings)
        setIdleThreshold(String(settings.idleThresholdPercent))
      })
      .catch(() => undefined)
    return () => controller.abort()
  }, [])
  const saveCompaction = (next: CompactionSettings) => {
    if (compactionSavePending.current) return
    compactionSavePending.current = true
    setCompactionSaving(true)
    const previous = compaction
    workspaceApi
      .updateCompactionSettings(next)
      .then((settings) => {
        setCompaction(settings)
        setIdleThreshold(String(settings.idleThresholdPercent))
        toast('已保存', { group: 'session-settings' })
      })
      .catch((error: unknown) => {
        setIdleThreshold(String(previous?.idleThresholdPercent ?? 50))
        toast(error instanceof Error ? error.message : String(error), { tone: 'bad' })
      })
      .finally(() => {
        compactionSavePending.current = false
        setCompactionSaving(false)
      })
  }
  const saveIdleThreshold = () => {
    if (compaction === undefined || compactionSavePending.current) return
    const value = Number(idleThreshold)
    if (!Number.isInteger(value) || value < 1 || value > 100) {
      setIdleThreshold(String(compaction.idleThresholdPercent))
      toast('请输入 1–100 之间的整数。', { tone: 'bad' })
      return
    }
    setIdleThreshold(String(value))
    if (value !== compaction.idleThresholdPercent) saveCompaction({ ...compaction, idleThresholdPercent: value })
  }
  return (
    <>
      <SectionHead title="会话与上下文" />
      <PropertyGroup title="切换运行引擎">
        <PropertyList>
          <PropertyRow
            label="跨引擎交接"
            layout="stacked"
            description={
              compaction?.engineHandoff === 'fresh'
                ? '新会话不带入旧对话。频道历史、说明和笔记仍保留。'
                : compaction?.engineHandoff === 'summary'
                  ? '由 DSH 压缩模型整理对话。等待过久时可在频道中跳过。'
                  : '直接带入已有摘要和近期消息摘录，最多 6000 字。'
            }
          >
            {compaction ? (
              <Segmented
                label="跨引擎交接"
                value={compaction.engineHandoff ?? 'quick'}
                onChange={(value) => {
                  if (value === 'quick' || value === 'summary' || value === 'fresh')
                    saveCompaction({ ...compaction, engineHandoff: value })
                }}
                options={[
                  { value: 'quick', label: '快速交接' },
                  { value: 'summary', label: '完整摘要' },
                  { value: 'fresh', label: '全新会话' },
                ]}
              />
            ) : (
              <Skeleton width={240} height={28} />
            )}
          </PropertyRow>
        </PropertyList>
      </PropertyGroup>
      <PropertyGroup title="DSH 上下文压缩">
        <PropertyList>
          <PropertyRow
            label="闲置压缩阈值"
            width="sm"
            description="建议 30%–60%。数值越高，闲置后越少触发压缩。"
            tip="会话闲置满 6 小时后，下次唤醒时，上下文占用达到此比例才会先压缩并开启新会话；低于此比例则继续原会话。上下文接近容量上限时仍会自动压缩。"
          >
            {compaction === undefined ? (
              <Skeleton width={160} height={28} />
            ) : (
              <div className={styles.inlineForm}>
                <Input
                  aria-label="闲置压缩阈值（%）"
                  type="number"
                  min={1}
                  max={100}
                  step={1}
                  value={idleThreshold}
                  disabled={compactionSaving}
                  onChange={(event) => setIdleThreshold(event.target.value)}
                  onBlur={saveIdleThreshold}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      event.currentTarget.blur()
                    }
                  }}
                />
                <span aria-hidden="true">%</span>
              </div>
            )}
          </PropertyRow>
          <PropertyRow
            label="开新会话时的压缩模型"
            layout="stacked"
            tip="开新会话需要摘要时，使用此模型整理上一段对话。选择更快的模型可缩短等待时间。智能体可以单独指定。"
          >
            {compaction === undefined ? (
              <Skeleton width={320} height={28} />
            ) : (
              <CompactionModelField
                label="开新会话时的压缩模型"
                disabled={compactionSaving}
                followLabel="跟随智能体的主模型"
                value={compaction.newSessionModel.mode === 'custom' ? compaction.newSessionModel.model : undefined}
                onChange={(model) =>
                  saveCompaction({
                    ...compaction,
                    newSessionModel: model ? { mode: 'custom', model } : { mode: 'main' },
                  })
                }
              />
            )}
          </PropertyRow>
          <PropertyRow
            label="压缩最多等待"
            tip="到时间还没整理完，就带着一句说明直接开新会话，之前的内容由智能体按需翻聊天记录。"
          >
            {compaction === undefined ? (
              <Skeleton width={160} height={28} />
            ) : (
              <Select
                aria-label="压缩最多等待"
                disabled={compactionSaving}
                value={String(compaction.timeoutSeconds)}
                options={
                  COMPACTION_WAIT_OPTIONS.some((option) => option.value === String(compaction.timeoutSeconds))
                    ? COMPACTION_WAIT_OPTIONS
                    : [
                        ...COMPACTION_WAIT_OPTIONS,
                        { value: String(compaction.timeoutSeconds), label: `${compaction.timeoutSeconds} 秒` },
                      ]
                }
                onValueChange={(value) => saveCompaction({ ...compaction, timeoutSeconds: Number(value) })}
              />
            )}
          </PropertyRow>
        </PropertyList>
      </PropertyGroup>
      <SubConversations />
    </>
  )
}

const RETENTION_OPTIONS: readonly { readonly value: SubConversationRetention; readonly label: string }[] = [
  { value: '1d', label: '1 天' },
  { value: '3d', label: '3 天' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
  { value: 'never', label: '一直保留' },
]

/** How long ended sub-conversations stay before they are removed with their records. */
function SubConversations() {
  const [retention, setRetention] = useState<SubConversationRetention>()
  useEffect(() => {
    const controller = new AbortController()
    workspaceApi
      .getSubConversationSettings({ signal: controller.signal })
      .then((settings) => setRetention(settings.retention))
      .catch(() => undefined)
    return () => controller.abort()
  }, [])
  const change = (next: SubConversationRetention) => {
    const previous = retention
    setRetention(next)
    workspaceApi.updateSubConversationSettings({ retention: next }).catch((error: unknown) => {
      setRetention(previous)
      toast(error instanceof Error ? error.message : String(error), { tone: 'bad' })
    })
  }
  return (
    <>
      <PropertyGroup title="子对话">
        <PropertyList>
          <PropertyRow
            label="结束后保留"
            tip="智能体开的子对话和验证扩展时开的子对话，结束后在频道下保留多久；到期后连同记录一起删除。"
          >
            {retention === undefined ? (
              <Skeleton width={260} height={28} />
            ) : (
              <Segmented label="结束后保留" value={retention} onChange={change} options={RETENTION_OPTIONS} />
            )}
          </PropertyRow>
        </PropertyList>
      </PropertyGroup>
    </>
  )
}

function Appearance() {
  const ui = useProductRuntime().uiStore
  const theme = useUiStateStore((state) => state.theme)
  const reducedMotion = useUiStateStore((state) => state.reducedMotion)
  const [density, setDensity] = useDensity()
  return (
    <>
      <SectionHead title="外观" />
      <PropertyList>
        <PropertyRow label="主题">
          <Segmented
            label="主题"
            value={theme}
            onChange={(value) => ui.getState().setTheme(value)}
            options={[
              { value: 'light', label: '浅色' },
              { value: 'dark', label: '深色' },
            ]}
          />
        </PropertyRow>
        <PropertyRow label="界面密度" tip="紧凑会缩小行高和控件，在一屏内显示更多内容">
          <Segmented
            label="界面密度"
            value={density}
            onChange={setDensity}
            options={[
              { value: 'comfortable', label: '标准' },
              { value: 'compact', label: '紧凑' },
            ]}
          />
        </PropertyRow>
        <PropertyRow label="减少动态效果" tip="关闭滑动、展开与入场动画">
          <Switch
            label="减少动态效果"
            checked={reducedMotion}
            onCheckedChange={(enabled) => ui.getState().setReducedMotion(enabled)}
          />
        </PropertyRow>
      </PropertyList>
    </>
  )
}

const compiledVersion = typeof __NEKRO_PRODUCT_VERSION__ === 'string' ? __NEKRO_PRODUCT_VERSION__ : ''

/** What the app does after it quits to install, in the terms of each platform's installer. */
const INSTALL_STEP: Record<DesktopPlatform, string> = {
  win: '退出后会打开安装程序。',
  mac: '退出后会打开安装盘，把新版本拖进「应用程序」替换旧版本。',
  linux: '退出后会替换当前程序并重新打开。',
}

/**
 * Version, whether a newer release exists on this build's channel, and the switch for automatic checks. In the desktop
 * app an available update is downloaded, checked and installed from here (#87); elsewhere the row links to the release.
 */
function ProductUpdateRows({ updates }: { readonly updates: ReturnType<typeof useProductUpdates> }) {
  const { status, checking, checkNow, setAutoCheck } = updates
  const desktop = useDesktopUpdate()
  if (status === undefined) return null
  const when =
    status.checkedAt === undefined
      ? ''
      : ` · ${new Date(status.checkedAt).toLocaleString('zh-CN', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} 检查`
  const stateText =
    status.state === 'available'
      ? `有新版本 ${status.latest?.version ?? ''}${status.latest?.publishedAt === undefined ? '' : ` · ${new Date(status.latest.publishedAt).toLocaleDateString('zh-CN')} 发布`}`
      : status.state === 'up-to-date'
        ? `已是最新${when}`
        : status.state === 'failed'
          ? `检查失败，稍后再试${when}`
          : status.autoCheck
            ? '正在检查'
            : '还没有检查'
  const failure = (error: unknown) => toast(error instanceof Error ? error.message : String(error), { tone: 'bad' })
  const available = status.state === 'available' && status.latest !== undefined
  const phase = desktop?.state.phase
  const description =
    !available || desktop === undefined
      ? stateText
      : desktop.state.phase === 'downloading'
        ? `正在从${desktop.state.source}下载 ${desktop.state.version} · ${formatBytes(desktop.state.received)} / ${formatBytes(desktop.state.total)}`
        : desktop.state.phase === 'ready'
          ? `${desktop.state.version} 已下载并校验。${INSTALL_STEP[desktop.platform]}`
          : desktop.state.phase === 'installing'
            ? '正在退出并打开安装包'
            : desktop.state.phase === 'failed'
              ? desktop.state.error
              : stateText
  const releaseLink =
    status.latest === undefined ? null : (
      <a href={status.latest.url} className={styles.link} target="_blank" rel="noreferrer">
        查看更新内容
      </a>
    )
  const action = !available ? (
    <Button size="small" busy={checking} onClick={() => void checkNow().catch(failure)}>
      检查更新
    </Button>
  ) : desktop === undefined ? (
    releaseLink
  ) : (
    <span className={styles.updateActions}>
      {releaseLink}
      {phase === 'downloading' ? (
        <Button size="small" onClick={() => void desktop.cancel().catch(failure)}>
          取消
        </Button>
      ) : phase === 'ready' || phase === 'installing' ? (
        <Button
          size="small"
          variant="primary"
          busy={phase === 'installing'}
          onClick={() => void desktop.install().catch(failure)}
        >
          退出并安装
        </Button>
      ) : (
        <Button size="small" variant="primary" onClick={() => void desktop.download().catch(failure)}>
          {phase === 'failed' ? '重新下载' : '下载更新'}
        </Button>
      )}
    </span>
  )
  return (
    <>
      {status.channel === 'development' ? null : (
        <>
          <PropertyRow
            label="更新"
            description={
              desktop?.state.phase === 'downloading' ? (
                <>
                  {description}
                  <progress
                    className={styles.updateProgress}
                    aria-label="下载进度"
                    max={desktop.state.total}
                    value={desktop.state.received}
                  />
                </>
              ) : (
                description
              )
            }
          >
            {action}
          </PropertyRow>
          <PropertyRow
            label="自动检查更新"
            tip={`每 6 小时向 GitHub 和 NekroNXT 社区查询一次${status.channel === 'preview' ? '预览版' : '正式版'}的最新发布，不发送这台实例的任何信息。`}
          >
            <Switch
              label="自动检查更新"
              checked={status.autoCheck}
              onCheckedChange={(checked) => void setAutoCheck(checked).catch(failure)}
            />
          </PropertyRow>
        </>
      )}
    </>
  )
}

function About() {
  const metadata = useProductStore((state) => state.productMetadata)
  const updates = useProductUpdates()
  const version = metadata?.version?.trim() || compiledVersion
  const repository = metadata?.repositoryUrl?.trim() || 'https://github.com/NekroAI/nekro-nxt'
  return (
    <>
      <SectionHead title="关于" />
      <Ambient className={styles.brandAmbient}>
        <div className={styles.brand}>
          <img src="/brand/mark.svg" alt="" />
          <div>
            <b>
              <RevealText text={metadata?.displayName?.trim() || 'NekroNXT'} />
            </b>
            <span>
              {updates.status !== undefined && updates.status.channel !== 'development'
                ? `版本 ${versionDescription(updates.status)}`
                : version
                  ? `开发版本 · ${version}`
                  : '开发版本'}
            </span>
          </div>
        </div>
      </Ambient>
      <PropertyList>
        <ProductUpdateRows updates={updates} />
        <HostRestartRow />
        <PropertyRow label="DSH">{metadata?.dshVersion?.trim() || '—'}</PropertyRow>
        <PropertyRow label="Release">{metadata?.releaseId?.trim() || '—'}</PropertyRow>
        <PropertyRow label="许可证">
          <a href={`${repository}/blob/main/LICENSE`} className={styles.link} target="_blank" rel="noreferrer">
            {metadata?.licenseSpdx?.trim() || 'AGPL-3.0-only'}
          </a>
        </PropertyRow>
        <PropertyRow label="仓库">
          <a href={repository} className={styles.link} target="_blank" rel="noreferrer">
            {repository.replace(/^https:\/\/github\.com\//u, '')}
          </a>
        </PropertyRow>
      </PropertyList>
      <div className={styles.legal}>
        <p>代码按 GNU AGPL v3.0 授权，在适用法律允许范围内不提供担保。</p>
        <p>Logo、水月荧、角色插画与宣传素材版权归 NekroAI，不属于代码许可证。</p>
      </div>
    </>
  )
}

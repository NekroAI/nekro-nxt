import { useGo } from '../model/nav.js'
import { Hammer, LayoutPanelLeft, PanelsTopLeft, Plug, RefreshCw, ShieldQuestion, Upload, Wrench } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Link, Navigate, useLocation } from 'react-router-dom'
import { HostApiContracts, type HostApiResponse } from '@nekro-nxt/contracts'
import { callHostApi } from '../../host-api-client.js'
import { useProductRuntime, useProductStore } from '../../product-runtime.js'
import {
  AgentAvatar,
  Button,
  EmptyState,
  ExtensionIcon,
  FileChooser,
  IconButton,
  ListPane,
  MainContent,
  Pressable,
  SearchField,
  SelectionList,
  StatusDot,
  WorkbenchPage,
  toast,
} from '../../ui-kit/index.js'
import { relativeTime } from '../channels/timeline-model.js'
import { agentHue } from '../model/identity.js'
import { useCrumb } from '../shell/crumb.js'
import { ImportDialog } from './import-dialog.js'
import { ExtensionView } from './extension-view.js'
import { McpServerDialog } from './mcp-dialog.js'
import { TaskView } from './task-view.js'
import {
  TASK_GROUP_LABEL,
  canCreateInChannel,
  supportsCreation,
  extensionUsage,
  isTaskOpen,
  sortTasks,
  taskGroup,
  taskPurpose,
  taskStatus,
  type TaskGroup,
} from './workshop-model.js'
import { RequestsView } from './requests-view.js'
import { UpdatesView, useCommunityUpdates } from './updates-view.js'
import styles from './workshop.module.css'

type Inspection = HostApiResponse<'inspectExtensionImport'>

type Route =
  | { readonly kind: 'task' | 'extension'; readonly id: string }
  | { readonly kind: 'requests' }
  | { readonly kind: 'updates' }

const parse = (path: string): Route | undefined => {
  if (/^\/workshop\/requests\/?$/u.test(path)) return { kind: 'requests' }
  if (/^\/workshop\/updates\/?$/u.test(path)) return { kind: 'updates' }
  // 社区扩展已移到一级「社区」入口；旧地址跳转过去。
  const match = /^\/workshop\/(tasks|extensions)\/([^/]+)/u.exec(path)
  return match
    ? { kind: match[1] === 'tasks' ? 'task' : 'extension', id: decodeURIComponent(match[2] ?? '') }
    : undefined
}

/** How long an address may point at an item the list does not have yet. */
const MISSING_ITEM_GRACE_MS = 3000

const matches = (needle: string, ...values: readonly (string | undefined)[]): boolean =>
  !needle || values.some((value) => value?.toLowerCase().includes(needle))

export default function WorkshopSpace() {
  const { pathname } = useLocation()
  const navigate = useGo()
  const hostStatus = useProductStore((state) => state.host.status)
  const allTasks = useProductStore((state) => state.authoringTasks)
  const requests = useProductStore((state) => state.extensionRequests)
  const tasks = useMemo(() => sortTasks(allTasks), [allTasks])
  const extensions = useProductStore((state) => state.extensions)
  const agents = useProductStore((state) => state.agents)
  const updates = useCommunityUpdates()
  const requested = parse(pathname)
  // Wide screens can preview the first object; on narrow screens the base route remains the collection list.
  const fallback: Route | undefined =
    requested || hostStatus === 'initializing'
      ? undefined
      : (() => {
          const first = tasks.find(isTaskOpen)
          if (first) return { kind: 'task', id: first.id }
          return extensions[0] ? { kind: 'extension', id: extensions[0].id } : undefined
        })()
  const route = requested ?? fallback
  const [query, setQuery] = useState('')
  const [dragging, setDragging] = useState(false)
  const [dropped, setDropped] = useState<File>()
  const [addingMcp, setAddingMcp] = useState(false)
  const importer = useRef<HTMLInputElement>(null)
  const task = route?.kind === 'task' ? tasks.find((item) => item.id === route.id) : undefined
  const extension = route?.kind === 'extension' ? extensions.find((item) => item.id === route.id) : undefined
  useCrumb(
    '工坊',
    route?.kind === 'requests'
      ? '等待确认的请求'
      : route?.kind === 'updates'
        ? '社区更新'
        : (task?.title ?? extension?.name),
  )
  // An item that was just imported or created reaches the list with the next snapshot, after the address already
  // points at it; give that snapshot a moment before treating the address as stale.
  const missing =
    route !== undefined &&
    route.kind !== 'requests' &&
    route.kind !== 'updates' &&
    !task &&
    !extension &&
    hostStatus === 'ready'
  useEffect(() => {
    if (!missing) return undefined
    const timer = setTimeout(() => navigate('/workshop', { replace: true }), MISSING_ITEM_GRACE_MS)
    return () => clearTimeout(timer)
  }, [missing, navigate])

  if (pathname.startsWith('/workshop/community')) return <Navigate to="/community" replace />

  const selected =
    route?.kind === 'requests' || route?.kind === 'updates'
      ? route.kind
      : task
        ? `task:${task.id}`
        : extension
          ? `extension:${extension.id}`
          : undefined
  const agentOf = (id: string) => agents.find((item) => item.id === id)
  const needle = query.trim().toLowerCase()
  const visibleTasks = tasks.filter((item) => matches(needle, item.title, agentOf(item.agentId)?.name))
  const visibleExtensions = extensions.filter((item) => matches(needle, item.name, item.description))
  const openTasks = visibleTasks.filter(isTaskOpen)
  const taskGroups = (['attention', 'active', 'paused'] as const satisfies readonly TaskGroup[])
    .map((group) => ({ group, items: openTasks.filter((item) => taskGroup(item) === group) }))
    .filter((entry) => entry.items.length > 0)

  const list = (
    <ListPane
      title="工坊"
      barTitle
      label="工坊"
      actions={
        <>
          <IconButton label="添加 MCP 服务" size="small" onClick={() => setAddingMcp(true)}>
            <Plug size={15} />
          </IconButton>
          <IconButton label="导入扩展" size="small" onClick={() => importer.current?.click()}>
            <Upload size={15} />
          </IconButton>
        </>
      }
      toolbar={<SearchField value={query} onChange={setQuery} label="搜索任务和扩展" placeholder="搜索任务和扩展" />}
    >
      <div
        className={styles.dropZone}
        data-extension-drop-zone=""
        data-dragging={dragging || undefined}
        onDragEnter={(event) => {
          if (!event.dataTransfer.types.includes('Files')) return
          event.preventDefault()
          setDragging(true)
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes('Files')) event.preventDefault()
        }}
        onDragLeave={(event) => {
          if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
          setDragging(false)
        }}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          const file = event.dataTransfer.files[0]
          if (file) setDropped(file)
        }}
      >
        <SelectionList selectedKey={selected}>
          {requests.length > 0 ? (
            <Link
              to="/workshop/requests"
              className={styles.row}
              data-selected={selected === 'requests'}
              aria-current={selected === 'requests' ? 'page' : undefined}
            >
              <span className={styles.rowGlyph}>
                <ShieldQuestion size={14} />
              </span>
              <span className={styles.rowName}>等待确认的请求</span>
              <span className={styles.rowState}>
                <StatusDot tone="warn" />
              </span>
              <span className={styles.rowSub}>{requests.length} 个智能体的扩展操作等管理员同意</span>
            </Link>
          ) : null}
          <h3 className={styles.group}>创造任务</h3>
          {openTasks.length === 0 ? <p className={styles.groupEmpty}>没有进行中的创造任务</p> : null}
          {taskGroups.map(({ group, items }) => (
            <TaskGroupRows
              key={group}
              label={openTasks.length > 3 || group === 'paused' ? TASK_GROUP_LABEL[group] : undefined}
            >
              {items.map((item) => {
                const status = taskStatus(item)
                const agent = agentOf(item.agentId)
                const key = `task:${item.id}`
                return (
                  <Link
                    key={key}
                    to={`/workshop/tasks/${item.id}`}
                    className={styles.row}
                    data-selected={key === selected}
                    aria-current={key === selected ? 'page' : undefined}
                  >
                    {agent ? (
                      <AgentAvatar
                        name={agent.name}
                        hue={agentHue(agent)}
                        size="sm"
                        live={isTaskOpen(item) && status.tone === 'accent'}
                      />
                    ) : (
                      <span className={styles.rowGlyph}>
                        <Hammer size={14} />
                      </span>
                    )}
                    <span className={styles.rowName}>{item.title}</span>
                    <span className={styles.rowState}>
                      <StatusDot tone={status.tone} />
                    </span>
                    <span className={styles.rowSub}>
                      {taskPurpose(item, extensions)} · {status.label} · {relativeTime(item.updatedAt)}
                    </span>
                  </Link>
                )
              })}
            </TaskGroupRows>
          ))}

          <h3 className={styles.group}>扩展库</h3>
          <Link
            to="/workshop/updates"
            className={styles.row}
            data-selected={selected === 'updates'}
            aria-current={selected === 'updates' ? 'page' : undefined}
          >
            <span className={styles.rowGlyph}>
              <RefreshCw size={14} />
            </span>
            <span className={styles.rowName}>社区更新</span>
            {updates.size > 0 ? (
              <span className={styles.rowState}>
                <span className={styles.rowCount} aria-label={`${updates.size} 个扩展有更新`}>
                  {updates.size}
                </span>
              </span>
            ) : null}
            <span className={styles.rowSub}>
              {updates.size > 0 ? `${updates.size} 个扩展有更新` : '从社区安装和发布的扩展'}
            </span>
          </Link>
          {extensions.length === 0 ? (
            <p className={styles.groupEmpty}>
              还没有扩展。可以
              <Pressable className={styles.inlineLink} onClick={() => importer.current?.click()}>
                导入
              </Pressable>
              一个，或把文件拖到这里。
            </p>
          ) : null}
          {visibleExtensions.map((item) => {
            const usage = extensionUsage(item)
            const key = `extension:${item.id}`
            return (
              <Link
                key={key}
                to={`/workshop/extensions/${item.id}`}
                className={styles.row}
                data-selected={key === selected}
                aria-current={key === selected ? 'page' : undefined}
              >
                <ExtensionIcon id={item.id} name={item.name} iconUrl={item.iconUrl} size="md" />
                <span className={styles.rowName}>{item.name}</span>
                <span className={styles.rowState}>
                  {updates.has(item.id) ? (
                    <span className={styles.rowUpdate}>有更新</span>
                  ) : (
                    <StatusDot tone={usage.tone} />
                  )}
                </span>
                <span className={styles.rowSub}>{usage.label}</span>
              </Link>
            )
          })}
          {needle && visibleTasks.length === 0 && visibleExtensions.length === 0 ? (
            <p className={styles.groupEmpty}>没有匹配“{query.trim()}”的任务或扩展</p>
          ) : null}
        </SelectionList>
      </div>
    </ListPane>
  )

  return (
    <WorkbenchPage
      list={list}
      narrowPane={requested ? 'main' : 'list'}
      back={{ label: '返回工坊列表', onBack: () => navigate('/workshop') }}
    >
      <ImportFlow input={importer} dropped={dropped} onImported={(id) => navigate(`/workshop/extensions/${id}`)} />
      <McpServerDialog
        open={addingMcp}
        onOpenChange={setAddingMcp}
        onCreated={(id) => navigate(`/workshop/extensions/${id}`)}
      />
      {route?.kind === 'requests' ? (
        <RequestsView />
      ) : route?.kind === 'updates' ? (
        <UpdatesView />
      ) : task ? (
        <TaskView key={task.id} task={task} />
      ) : extension ? (
        <ExtensionView key={extension.id} extension={extension} />
      ) : hostStatus === 'initializing' ? null : (
        <Start onImport={() => importer.current?.click()} onAddMcp={() => setAddingMcp(true)} />
      )}
    </WorkbenchPage>
  )
}

function TaskGroupRows({ label, children }: { readonly label: string | undefined; readonly children: ReactNode }) {
  return (
    <>
      {label ? <div className={styles.subgroup}>{label}</div> : null}
      {children}
    </>
  )
}

const EXAMPLES = [
  {
    kind: '工具',
    icon: <Wrench size={18} />,
    title: '让智能体多一项本领',
    sample: '查询本周天气并整理成三行摘要',
    request: '帮我做一个工具：查询指定城市本周天气，并整理成三行摘要发到频道里。',
  },
  {
    kind: '面板',
    icon: <LayoutPanelLeft size={18} />,
    title: '在智能体页或频道旁边多一块信息',
    sample: '频道今日话题统计面板',
    request: '帮我做一个面板：在频道检查器里显示今天的话题统计和活跃成员。',
  },
  {
    kind: '页面',
    icon: <PanelsTopLeft size={18} />,
    title: '一个独立的小应用',
    sample: '团队采购清单页面',
    request: '帮我做一个页面：记录团队采购清单，可以勾选已购并统计花费。',
  },
] as const

/**
 * Nothing made yet. Extensions are created by asking an agent in one of its channels; each example opens such a
 * channel with the request already typed.
 */
function Start({ onImport, onAddMcp }: { readonly onImport: () => void; readonly onAddMcp: () => void }) {
  const agents = useProductStore((state) => state.agents)
  const ui = useProductRuntime().uiStore
  const navigate = useGo()
  const creators = agents.filter(canCreateInChannel)
  const candidate = agents.find(supportsCreation)
  const first = creators[0]
  const ask = (request: string, channelId: string | undefined) => {
    if (!channelId) return
    ui.getState().setChannelDraft(channelId, request)
    navigate(`/channels/${channelId}`)
  }
  return (
    <MainContent width="readable">
      <div className={styles.start}>
        <EmptyState icon={<Hammer size={22} />} title="让智能体为你做新能力">
          在频道里告诉智能体你想做什么。试用满意后，把扩展保存到这里。
        </EmptyState>
        <div className={styles.examples}>
          {EXAMPLES.map((example) => (
            <Pressable
              key={example.kind}
              className={styles.example}
              disabled={!first}
              onClick={() => ask(example.request, first?.channels[0])}
            >
              <span className={styles.exampleIcon}>{example.icon}</span>
              <span className={styles.exampleKind}>{example.kind}</span>
              <b>{example.title}</b>
              <span className={styles.exampleSample}>例如：{example.sample}</span>
            </Pressable>
          ))}
        </div>
        <div className={styles.startFoot}>
          {creators.length > 0 ? (
            <div className={styles.creators}>
              <span className={styles.faint}>可以创造的智能体</span>
              {creators.map((agent) => (
                <Button
                  key={agent.id}
                  size="small"
                  onClick={() => agent.channels[0] && navigate(`/channels/${agent.channels[0]}`)}
                >
                  <AgentAvatar name={agent.name} hue={agentHue(agent)} size="xs" />
                  {agent.name}
                </Button>
              ))}
            </div>
          ) : (
            <div className={styles.creators}>
              <span className={styles.faint}>请选择使用 DSH 的智能体，开启动态创造并绑定频道。</span>
              <Button
                size="small"
                onClick={() => navigate(candidate ? `/agents/${candidate.id}#profile-capabilities` : '/agents/new')}
              >
                {candidate ? '设置智能体' : '新建智能体'}
              </Button>
            </div>
          )}
          <span className={styles.startActions}>
            <Button size="small" variant="ghost" icon={<Plug size={14} />} onClick={onAddMcp}>
              添加 MCP 服务
            </Button>
            <Button size="small" variant="ghost" icon={<Upload size={14} />} onClick={onImport}>
              导入扩展文件
            </Button>
          </span>
        </div>
      </div>
    </MainContent>
  )
}

/** Imports a `.nxt-extension` chosen with a button or dropped anywhere on the workshop list. */
function ImportFlow({
  input,
  dropped,
  onImported,
}: {
  readonly input: RefObject<HTMLInputElement>
  readonly dropped: File | undefined
  readonly onImported: (extensionId: string) => void
}) {
  const [inspection, setInspection] = useState<Inspection>()

  const inspect = async (file: File) => {
    try {
      setInspection(
        await callHostApi(
          HostApiContracts.inspectExtensionImport,
          {},
          { bytes: new Uint8Array(await file.arrayBuffer()) },
        ),
      )
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { tone: 'bad' })
    }
  }
  useEffect(() => {
    if (dropped) void inspect(dropped)
    // A new drop is a new File object; inspect each one once.
  }, [dropped])

  return (
    <>
      <FileChooser ref={input} accept=".nxt-extension,.zip,application/zip" onFile={(file) => void inspect(file)} />
      <ImportDialog
        inspection={inspection}
        note={null}
        onClose={() => setInspection(undefined)}
        onImported={(id) => {
          setInspection(undefined)
          onImported(id)
        }}
      />
    </>
  )
}

import {
  ArrowRight,
  Check,
  EyeOff,
  FilePlus2,
  LockKeyhole,
  Paperclip,
  Plug,
  Plus,
  RotateCcw,
  Send,
  X,
} from 'lucide-react'
import type { ConsoleAudience } from '@nekro-nxt/contracts'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { commandApi, type CommandCatalog } from '../../command-api.js'
import { EMPTY_CHANNEL_DRAFT, isReadyAttachment, type ChannelAttachment } from '../../channel-drafts.js'
import {
  connectionDisplayName,
  useProductRuntime,
  useUiStateStore,
  type AgentSummary,
  type ChannelSummary,
  type ConnectionSummary,
} from '../../product-runtime.js'
import { FileChooser, InfoTip, Menu, Pressable, Textarea, toast, usePhone } from '../../ui-kit/index.js'
import { connectionStatus } from '../model/connection-status.js'
import { useProductApi } from '../model/store.js'
import { randomId } from '../../random-id.js'
import { ResourcePreviewDialog } from './resource-preview.js'
import styles from './channels.module.css'

const sizeLabel = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KiB`
      : `${(bytes / 1024 / 1024).toFixed(1)} MiB`

function Attachment({
  item,
  channelId,
  sending,
}: {
  readonly item: ChannelAttachment
  readonly channelId: string
  readonly sending: boolean
}) {
  const ui = useProductRuntime().uiStore
  const [localUrl, setLocalUrl] = useState<string>()
  const [preview, setPreview] = useState(false)
  const [broken, setBroken] = useState(false)
  useEffect(() => {
    if (!item.file || item.partType !== 'image') return
    const url = URL.createObjectURL(item.file)
    setLocalUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [item.file, item.partType])
  const url = item.assetId
    ? `/api/channels/${encodeURIComponent(channelId)}/assets/${encodeURIComponent(item.assetId)}`
    : item.file
      ? localUrl
      : undefined
  useEffect(() => {
    setBroken(false)
  }, [url])
  const image = item.partType === 'image'
  const status =
    item.status === 'uploading'
      ? '上传中…'
      : item.status === 'failed'
        ? '上传失败'
        : item.status === 'removing'
          ? '移除中…'
          : sizeLabel(item.byteSize)
  return (
    <div className={styles.attachment} role="listitem" aria-label={item.name}>
      <Pressable
        type="button"
        className={styles.attachmentPreview}
        aria-label={`预览${item.name}`}
        disabled={!url || broken}
        onClick={() => setPreview(true)}
      >
        {image && url && !broken ? (
          <img src={url} alt={item.name} onError={() => setBroken(true)} />
        ) : (
          <FilePlus2 aria-hidden="true" />
        )}
      </Pressable>
      <div className={styles.attachmentInfo}>
        <span title={item.name}>{item.name}</span>
        <small aria-live="polite">{status}</small>
        {broken ? <small>预览不可用，附件可能已过期，请重新添加。</small> : null}
        {item.error ? (
          <small className={styles.attachmentError} role="status">
            {item.error}
          </small>
        ) : null}
      </div>
      {item.status === 'failed' && item.file ? (
        <Pressable
          type="button"
          className={styles.attachmentAction}
          aria-label={`重试上传${item.name}`}
          title="重试上传"
          disabled={sending}
          onClick={() => ui.getState().retryChannelAttachment(channelId, item.id)}
        >
          <RotateCcw aria-hidden="true" />
        </Pressable>
      ) : null}
      <Pressable
        type="button"
        className={styles.attachmentAction}
        aria-label={`移除${item.name}`}
        title="移除附件"
        disabled={sending || item.status === 'removing'}
        onClick={() => void ui.getState().removeChannelAttachment(channelId, item.id)}
      >
        <X aria-hidden="true" />
      </Pressable>
      <ResourcePreviewDialog
        open={preview}
        onOpenChange={setPreview}
        resource={url ? { name: item.name, url, ...(image ? { kind: 'image' as const } : {}) } : null}
      />
    </div>
  )
}

const AGENT_ONLY: ConsoleAudience = 'agent-only'
const CHANNEL_ONLY: ConsoleAudience = 'channel-only'

function SendMode({
  channel,
  account,
  audience,
  sending,
}: {
  readonly channel: ChannelSummary
  readonly account: string
  readonly audience: ConsoleAudience | undefined
  readonly sending: boolean
}) {
  const ui = useProductRuntime().uiStore
  const recipients = channel.kind === 'group' ? '群成员' : '对方'
  const modes = [
    { value: undefined, Icon: Plug, label: '普通发送', detail: `${recipients}和智能体可见` },
    { value: AGENT_ONLY, Icon: LockKeyhole, label: '内部消息', detail: '仅智能体可见，可按需在频道回复' },
    { value: CHANNEL_ONLY, Icon: EyeOff, label: '隔离发送', detail: `${recipients}可见，智能体不可见` },
  ] as const
  const current = modes.find(({ value }) => value === audience) ?? modes[0]
  return (
    <Menu
      label="发送方式"
      align="start"
      trigger={
        <Pressable
          type="button"
          className={styles.sender}
          data-audience={audience}
          disabled={sending}
          aria-label={`发送方式，当前为${current.label}`}
          title={audience === AGENT_ONLY ? current.detail : `以「${account}」发出，${current.detail}`}
        >
          <current.Icon aria-hidden="true" />
        </Pressable>
      }
      items={modes.map(({ value, Icon, label, detail }) => ({
        key: value ?? 'normal',
        icon: <Icon aria-hidden="true" />,
        label: (
          <span className={styles.sendModeOption}>
            <span>
              <b>{label}</b>
              {value === undefined ? <span title={account}>{account}</span> : null}
              {audience === value ? <Check aria-label="已选" /> : null}
            </span>
            <small>{detail}</small>
          </span>
        ),
        onSelect: () => ui.getState().setChannelAudience(channel.id, value),
      }))}
    />
  )
}

export function Composer({
  channel,
  agent,
  connection,
  dropArea,
}: {
  readonly channel: ChannelSummary
  readonly agent: AgentSummary | undefined
  readonly connection: ConnectionSummary | undefined
  /** Where dropped files are taken (#97): the whole channel pane; the composer itself when absent. */
  readonly dropArea?: RefObject<HTMLElement | null>
}) {
  const api = useProductApi()
  const ui = useProductRuntime().uiStore
  const state = useUiStateStore((current) => current.channelDrafts[channel.id] ?? EMPTY_CHANNEL_DRAFT)
  const draft = state.text
  const attachments = state.attachments ?? []
  const sending = state.pending !== undefined
  const incomplete = attachments.some((item) => !isReadyAttachment(item))
  const composing = useRef(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const filePicker = useRef<HTMLInputElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const [dragging, setDragging] = useState(false)
  const phone = usePhone()
  const dragDepth = useRef(0)
  const external = channel.kind !== 'internal'
  const audience = state.audience
  const internalInput = audience === AGENT_ONLY
  const binding = channel.bindings[0]
  const commandRequest = useRef<{ channelId: string; revision: number; id: string } | undefined>(undefined)
  const commandList = useRef<HTMLDivElement>(null)
  const [commands, setCommands] = useState<CommandCatalog['commands']>([])
  const [commandError, setCommandError] = useState('')
  const [selected, setSelected] = useState(0)
  const [commandFocus, setCommandFocus] = useState(0)
  const [commandChannel, setCommandChannel] = useState<CommandCatalog['channel']>()
  const trimmed = draft.trimStart()
  const commandMode =
    audience === undefined && trimmed.startsWith('/') && !trimmed.startsWith('//') && attachments.length === 0
  const commandQuery = trimmed.slice(1)
  const completing = commandMode && !/\s/u.test(commandQuery)
  const suggestions = commands.filter(
    (command) =>
      command.available &&
      (command.fullName.startsWith(commandQuery) ||
        command.definition.name.startsWith(commandQuery) ||
        command.definition.aliases.some((alias) => alias.startsWith(commandQuery))),
  )
  const currentCommand = commands.find((command) => command.fullName === commandQuery.split(/\s/u)[0])
  useEffect(() => {
    if (!commandMode) return
    const controller = new AbortController()
    setCommandError('')
    void commandApi
      .list(channel.id, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setCommands(result.commands)
          setCommandChannel(result.channel)
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) setCommandError(error instanceof Error ? error.message : '读取命令失败。')
      })
    return () => controller.abort()
  }, [channel.id, commandMode, commandFocus])
  useEffect(() => setSelected(0), [commandQuery, channel.id])
  useLayoutEffect(() => {
    const list = commandList.current
    const option = list?.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!list || !option) return
    const viewport = list.getBoundingClientRect()
    const bounds = option.getBoundingClientRect()
    if (bounds.top < viewport.top) list.scrollTop -= viewport.top - bounds.top
    else if (bounds.bottom > viewport.bottom) list.scrollTop += bounds.bottom - viewport.bottom
  }, [selected, completing, commandQuery, commands])
  const choose = (index: number) => {
    const command = suggestions[index]
    if (command) ui.getState().setChannelDraft(channel.id, '/' + command.fullName + ' ')
    input.current?.focus()
  }
  // `short` leaves out the account: a phone has one row for the field and no room for the full sentence.
  const refusal: { readonly full: string; readonly short: string } | undefined = commandMode
    ? undefined
    : !agent
      ? { full: '还没有智能体响应这个频道', short: '还没有智能体响应' }
      : internalInput
        ? binding?.paused
          ? { full: '这个频道已暂停响应', short: '已暂停响应' }
          : binding?.triggerPolicy === 'observe-only'
            ? { full: '智能体只观察这个频道，无法处理内部消息', short: '智能体只观察这个频道' }
            : undefined
        : connection && connectionStatus(connection).health === 'attention'
          ? {
              full: `${connectionDisplayName(connection)}：${connectionStatus(connection).reason ?? '需要处理'}`,
              short: connectionStatus(connection).reason ?? '账号需要处理',
            }
          : external && connection && !connection.proactiveSend
            ? { full: `${connectionDisplayName(connection)} 不支持主动发送`, short: '不支持主动发送' }
            : undefined
  const blocked = refusal?.full ?? ''
  const blockedHint = audience === undefined ? `${blocked}，仍可输入 /help 或 /status` : blocked
  useLayoutEffect(() => {
    const element = input.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, 180)}px`
  }, [draft, audience])
  const send = async () => {
    if (blocked) return
    const token = ui.getState().beginChannelSend(channel.id)
    if (!token) return
    let success = false
    try {
      if (commandMode && token.audience === undefined) {
        if (commandRequest.current?.channelId !== channel.id || commandRequest.current.revision !== token.revision)
          commandRequest.current = { channelId: channel.id, revision: token.revision, id: randomId() }
        await commandApi.execute(channel.id, token.text, commandRequest.current.id)
        commandRequest.current = undefined
      } else await api.getState().sendMessage(channel.id, token.text, token.attachments, token.audience)
      success = true
    } catch (error) {
      toast(`${error instanceof Error ? error.message : String(error)}，草稿已保留`, { tone: 'bad' })
    } finally {
      ui.getState().finishChannelSend(channel.id, token.revision, token.request, success)
      input.current?.focus()
    }
  }
  const addFiles = (files: readonly File[]) => {
    if (blocked || sending) return
    try {
      ui.getState().addChannelFiles(channel.id, files)
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), { tone: 'bad' })
    }
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (completing && suggestions.length && !composing.current && !event.nativeEvent.isComposing) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        setSelected((index) => (index + (event.key === 'ArrowDown' ? 1 : suggestions.length - 1)) % suggestions.length)
        return
      }
      if (event.key === 'Tab' || event.key === 'Enter') {
        event.preventDefault()
        choose(selected)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !composing.current && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void send()
    }
  }
  // Native listeners on the drop area, reading the latest state through a ref so they attach once per area.
  const dropState = useRef({ addFiles, refusal: blocked || (sending ? '正在发送' : '') })
  dropState.current = { addFiles, refusal: blocked || (sending ? '正在发送' : '') }
  useEffect(() => {
    const area = dropArea?.current ?? form.current
    if (!area) return
    const carriesFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') === true
    const show = (on: boolean) => {
      setDragging(on)
      if (on) {
        area.dataset['fileDrop'] = dropState.current.refusal ? 'refused' : 'ready'
        area.dataset['dropHint'] = dropState.current.refusal || '松手添加为附件'
      } else {
        delete area.dataset['fileDrop']
        delete area.dataset['dropHint']
      }
    }
    const enter = (event: DragEvent) => {
      if (!carriesFiles(event)) return
      event.preventDefault()
      dragDepth.current += 1
      show(true)
    }
    const leave = (event: DragEvent) => {
      if (!carriesFiles(event)) return
      dragDepth.current = Math.max(0, dragDepth.current - 1)
      if (!dragDepth.current) show(false)
    }
    const over = (event: DragEvent) => {
      if (!carriesFiles(event) || !event.dataTransfer) return
      event.preventDefault()
      event.dataTransfer.dropEffect = dropState.current.refusal ? 'none' : 'copy'
    }
    const drop = (event: DragEvent) => {
      if (!carriesFiles(event)) return
      event.preventDefault()
      dragDepth.current = 0
      show(false)
      dropState.current.addFiles([...(event.dataTransfer?.files ?? [])])
    }
    area.addEventListener('dragenter', enter)
    area.addEventListener('dragleave', leave)
    area.addEventListener('dragover', over)
    area.addEventListener('drop', drop)
    return () => {
      area.removeEventListener('dragenter', enter)
      area.removeEventListener('dragleave', leave)
      area.removeEventListener('dragover', over)
      area.removeEventListener('drop', drop)
      dragDepth.current = 0
      show(false)
    }
  }, [dropArea])
  return (
    <form
      ref={form}
      className={[styles.composer, dragging ? styles.composerDragging : ''].join(' ')}
      aria-label="消息输入"
      data-external={external || undefined}
      onSubmit={(event) => {
        event.preventDefault()
        void send()
      }}
    >
      {attachments.length ? (
        <>
          <div className={styles.attachments} role="list" aria-label="待发送附件">
            {attachments.map((item) => (
              <Attachment key={item.id} item={item} channelId={channel.id} sending={sending} />
            ))}
          </div>
          <span className={styles.attachmentHint}>
            {attachments.length}/20 · 合计 {sizeLabel(attachments.reduce((sum, item) => sum + item.byteSize, 0))} ·
            未发送附件保留 7 天
          </span>
        </>
      ) : null}
      {audience ? (
        <span role="status" className={styles.sendModeHint} data-audience={audience}>
          {internalInput
            ? '内部消息 · 仅智能体可见'
            : `隔离发送 · ${channel.kind === 'group' ? '群成员' : '对方'}可见，智能体不可见`}
        </span>
      ) : null}
      {blocked ? <span className={styles.blocked}>{blockedHint}</span> : null}
      {commandMode && commandError ? <span role="alert">{commandError}</span> : null}
      {completing && suggestions.length ? (
        <div
          ref={commandList}
          className={styles.commandSuggestions}
          role="listbox"
          id={`commands-${channel.id}`}
          aria-label="可用命令"
        >
          {suggestions.map((command, index) => (
            <Pressable
              type="button"
              role="option"
              key={command.fullName}
              id={`command-${channel.id}-${index}`}
              aria-selected={selected === index}
              className={styles.commandOption}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(index)}
            >
              <b>/{command.fullName}</b> · {command.definition.description}
            </Pressable>
          ))}
        </div>
      ) : null}
      {commandMode && currentCommand ? (
        <span role="status" className={styles.commandHint}>
          用法：{currentCommand.usage}
          {external
            ? currentCommand.definition.consoleReply === 'channel'
              ? ' · 结果也会发送到频道'
              : ' · 只在这里显示，不发送到频道'
            : ''}
        </span>
      ) : null}
      {commandMode && !currentCommand && external ? (
        <span role="status" className={styles.commandHint}>
          在这里执行的命令不会发送到频道{commandChannel?.requiresMention ? '；群成员需要先 @机器人' : ''}
        </span>
      ) : null}
      <div className={styles.composerRow}>
        {external ? (
          <SendMode
            key={channel.id}
            channel={channel}
            account={connection ? connectionDisplayName(connection) : channel.connectionName}
            audience={audience}
            sending={sending}
          />
        ) : null}
        {commandMode ? <span className={styles.as}>执行当前频道命令</span> : null}
        <Textarea
          bare
          ref={input}
          className={styles.input}
          rows={1}
          value={draft}
          onChange={(event) => ui.getState().setChannelDraft(channel.id, event.target.value)}
          onPaste={(event) => {
            const files = [...event.clipboardData.files]
            if (files.length) {
              event.preventDefault()
              addFiles(files)
            }
          }}
          onKeyDown={onKeyDown}
          onFocus={() => {
            if (commandMode) setCommandFocus((n) => n + 1)
          }}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={() => (composing.current = false)}
          placeholder={
            dragging
              ? '松开以添加附件'
              : internalInput
                ? '仅发给智能体'
                : audience === CHANNEL_ONLY
                  ? '仅发到频道'
                  : phone
                    ? // The top bar already names the channel and who answers; the field says only what it is for.
                      '发消息'
                    : external
                      ? `发到 ${channel.name}，或输入 / 执行命令`
                      : `给 ${agent?.name ?? '智能体'} 发消息，或输入 / 执行命令`
          }
          // Enter sends (Shift+Enter starts a new line); the on-screen keyboard labels its key to match.
          enterKeyHint="send"
          aria-label="消息"
          aria-autocomplete="list"
          aria-controls={completing ? `commands-${channel.id}` : undefined}
          aria-activedescendant={completing && suggestions.length ? `command-${channel.id}-${selected}` : undefined}
        />
        <FileChooser
          ref={filePicker}
          label="选择文件"
          disabled={Boolean(blocked) || sending}
          onFiles={(files) => addFiles(files)}
        />
        {/* Any kind of file goes through one button: pictures are told apart by their type once chosen, and a phone's
            own chooser already offers its photo library, camera and files. */}
        <Pressable
          type="button"
          className={styles.attach}
          disabled={Boolean(blocked) || sending}
          aria-label="添加附件"
          title={phone ? undefined : '添加附件（也可粘贴或拖入，合计不超过 64 MiB）'}
          onClick={() => filePicker.current?.click()}
        >
          {phone ? <Plus aria-hidden="true" /> : <Paperclip aria-hidden="true" />}
        </Pressable>
        {refusal ? (
          <span className={styles.blockedShort}>
            <span>{refusal.short}</span>
            <InfoTip label="不能发送的原因" side="top">
              {blockedHint}
            </InfoTip>
          </span>
        ) : null}
        <Pressable
          type="submit"
          className={styles.send}
          disabled={Boolean(blocked) || (!draft.trim() && !attachments.length) || sending || incomplete}
          aria-label="发送"
          title={incomplete ? '请完成上传或移除未完成的附件' : '发送'}
        >
          {phone ? <Send aria-hidden="true" /> : <ArrowRight aria-hidden="true" />}
        </Pressable>
      </div>
    </form>
  )
}

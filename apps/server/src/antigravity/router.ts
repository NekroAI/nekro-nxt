import type { ChannelTurnTrigger } from '../channel-turn-origin.js'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { client, RequestError, type ClientConnection } from '@agentclientprotocol/sdk'
import { SessionModelUnavailableError, type AgentSessionDriver } from '@nekro-nxt/channel-runtime'
import { ANTIGRAVITY_ENGINE, type ChannelId, type HostApiRequest, type HostApiResponse } from '@nekro-nxt/contracts'
import type { AgentModelSelection, AssetService } from '@nekro-nxt/core'
import type { SqliteCoreRepository, SubConversationRecord } from '@nekro-nxt/storage-sqlite'
import type { AgentImageDiagnostics, ChannelMemberRelations } from '../session-image-context.js'
import { readCompactionSettings } from '../compaction-settings.js'
import { isOfficialImage } from '../command-host.js'
import { LocalAntigravity } from './local.js'
import { AntigravityAccount } from './account.js'
import { ExtensionSessionMountError } from '../persistent-extension-mounts.js'
import { AcpDriver, AcpReplyError, AcpToolMountError } from './driver.js'
import { AcpJournal } from '@nekro-nxt/storage-sqlite'
import { AcpChannel } from './channel.js'
import type { AcpPort } from './tools.js'
import { availableOptions, configureSession, defaultModel, AcpConfigError } from './model.js'
import { launchAntigravity, type AcpLaunch } from './transport.js'

type Catalog = HostApiResponse<'antigravityOptions'>
const catalogLifetime = 5 * 60_000
function catalogOf(settings: ReturnType<typeof availableOptions>, image: boolean, audio: boolean): Catalog | undefined {
  const options = settings.find((o) => o.id === 'model')
  const levels = settings.find((o) => o.id === 'thought_level')
  if (!options?.values.includes(options.current)) return
  return {
    models: options.values,
    model: options.current,
    efforts: levels?.values ?? [],
    ...(levels ? { effort: levels.current } : {}),
    image,
    audio,
  }
}
type Opening = Parameters<AgentSessionDriver['createSession']>[0]
type Peer = {
  key: string
  cwd: string
  driver: AcpDriver
  connection: ClientConnection
  close: () => Promise<void>
  image: boolean
  audio: boolean
}
export const isAcpSession = (id: string) => id.startsWith('acp-')
const message = (error: unknown) =>
  error instanceof AcpConfigError
    ? error.message
    : error instanceof RequestError && error.code === -32000
      ? '尚未登录。请在「设置 → 运行引擎 → Antigravity」中登录。'
      : error instanceof RequestError && error.code === -32002
        ? '找不到原来的 Antigravity 会话。请清空上下文后重试。'
        : '无法连接 Antigravity，请检查登录状态和网络。'

// Bind by immutable revision at creation, then by the persisted local session id, even after the agent changes engines.
export class SessionRouter implements AgentSessionDriver {
  private readonly local: LocalAntigravity | undefined
  private readonly account: AntigravityAccount
  private changingAccount = false
  private opening = 0
  // Each live Episode has its own ACP transport and timeout domain. Model probes never share a conversation.
  private readonly peers = new Map<string, Peer>()
  private readonly starting = new Map<string, Promise<Peer>>()
  private readonly retiring = new Map<string, Promise<void>>()
  private journal: AcpJournal | undefined
  private readonly owners = new Map<string, Opening>()
  private readonly failures = new Map<
    ChannelId,
    {
      agentId: Opening['agentId']
      episodeId?: Opening['episodeId']
      detail: string
      at: number
    }
  >()
  private readonly listeners = new Set<(channel: ChannelId) => void>()
  private disposed = false
  private readonly dirty = new Set<ChannelId>()
  private timer: NodeJS.Timeout | undefined
  private readonly runningChecks = new Map<string, Promise<Catalog>>()
  private readonly catalogs = new Map<string, { at: number; version: number; value: Catalog }>()
  constructor(
    private readonly dsh: AgentSessionDriver & { turnTrigger?(id: string): ChannelTurnTrigger },
    private readonly repository: SqliteCoreRepository,
    private readonly root: string,
    private readonly assets: AssetService,
    private readonly members: ChannelMemberRelations,
    private readonly port: AcpPort,
    private readonly launch: AcpLaunch = launchAntigravity,
  ) {
    this.local = isOfficialImage() && launch === launchAntigravity ? new LocalAntigravity(root) : undefined
    this.account = this.local ? AntigravityAccount.local(this.local) : new AntigravityAccount()
  }

  subscribe(listener: (channel: ChannelId) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  private changed = (channel: ChannelId) => {
    if (this.disposed) return
    this.dirty.add(channel)
    this.timer ??= setTimeout(() => {
      this.timer = undefined
      const channels = [...this.dirty]
      this.dirty.clear()
      for (const id of channels) for (const listener of this.listeners) listener(id)
    }, 80)
  }

  private async limited<T>(connection: ClientConnection, operation: Promise<T>, ms = 35000) {
    const timer = setTimeout(() => connection.close(new Error('Antigravity 请求超时。')), ms)
    try {
      return await operation
    } finally {
      clearTimeout(timer)
    }
  }

  private async start(key: string): Promise<Peer> {
    const old = this.peers.get(key)
    if (old) await this.stop(old)
    await this.retiring.get(key)
    if (this.disposed || this.changingAccount) throw new AcpConfigError('服务正在重启，请稍后重试。')
    let driver: AcpDriver | undefined
    const transport = await this.launch(
      key === 'catalog' ? undefined : (event) => driver?.hook(event) ?? false,
      this.local,
    )
    const app = client()
      .onNotification('session/update', ({ params }) => driver?.observe(params))
      .onRequest('session/request_permission', () => ({ outcome: { outcome: 'cancelled' } }))
    const connection = 'readable' in transport.target ? app.connect(transport.target) : app.connect(transport.target)
    try {
      const init = await this.limited(
        connection,
        connection.agent.request('initialize', { protocolVersion: 1, clientCapabilities: {} }),
      )
      const capabilities = init.agentCapabilities
      const meta = capabilities?._meta?.['antigravity']
      if (
        init.protocolVersion !== 1 ||
        !capabilities?.mcpCapabilities?.http ||
        !capabilities.sessionCapabilities?.close ||
        !capabilities.sessionCapabilities.resume ||
        !meta ||
        typeof meta !== 'object' ||
        !('systemPrompt' in meta) ||
        !meta.systemPrompt ||
        typeof meta.systemPrompt !== 'object' ||
        !('append' in meta.systemPrompt) ||
        meta.systemPrompt.append !== true
      )
        throw new AcpConfigError('当前版本不支持此操作，请联系管理员更新 Antigravity。')
      const folder = join(this.root, 'antigravity')
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      this.journal ??= new AcpJournal(join(folder, 'sessions.sqlite'), this.repository)
      const channel = new AcpChannel(this.repository, this.members, this.assets, capabilities.promptCapabilities ?? {})
      driver = new AcpDriver(
        connection.agent,
        !this.local && 'readable' in transport.target ? 'host.docker.internal' : '127.0.0.1',
        this.port,
        channel,
        true,
        this.journal,
        true,
        undefined,
        () => true,
        this.changed,
        () => connection.close(),
        (error) => {
          if (error instanceof RequestError && error.code === -32000)
            this.account.warn('login', '登录已失效，请重新登录。')
          else if (this.launch === launchAntigravity) this.account.checkAfterTurn()
        },
        transport.activate,
        transport.cwd,
      )
      const peer = {
        key,
        cwd: transport.cwd ?? '/tmp',
        driver,
        connection,
        close: transport.close,
        image: !!capabilities.promptCapabilities?.image,
        audio: !!capabilities.promptCapabilities?.audio,
      }
      connection.signal.addEventListener(
        'abort',
        () => {
          for (const session of peer.driver.sessions.values()) session.children.close()
        },
        { once: true },
      )
      this.peers.set(key, peer)
      return peer
    } catch (error) {
      connection.close()
      await transport.close()
      throw error
    }
  }

  private readonly alertListeners = new Set<() => void>()
  subscribeAlerts(listener: () => void) {
    this.alertListeners.add(listener)
    const unsubscribe = this.account.subscribe(listener)
    return () => {
      this.alertListeners.delete(listener)
      unsubscribe()
    }
  }
  private failureChanged(channel: ChannelId) {
    this.changed(channel)
    for (const listener of this.alertListeners) listener()
  }
  accountAlert() {
    return this.account.alert()
  }
  recoveryIssue(channel: ChannelId, agentId: Opening['agentId'], detail?: string) {
    if (detail === undefined) {
      const old = this.failures.get(channel)
      if (old?.agentId !== agentId) return
      this.failures.delete(channel)
    } else {
      this.failures.set(channel, { agentId, detail, at: Date.now() })
    }
    this.failureChanged(channel)
  }
  sessionFailure(channel: ChannelId, agent: Opening['agentId'], episode?: Opening['episodeId']) {
    const failure = this.failures.get(channel)
    if (failure?.agentId !== agent || (episode && failure.episodeId && episode !== failure.episodeId)) return
    return failure
  }
  sessionNotice(id: string) {
    const driver = this.current(id)
    const session = driver?.sessions.get(id)
    if (!driver || !session) return
    const count = driver.uncertainCount(id)
    if (!count && !session.recovered) return
    return { count, recovered: !!session.recovered }
  }

  quota() {
    return this.account.quota()
  }
  async manageAccount(input: HostApiRequest<'antigravityAccount'>) {
    if (this.disposed || this.changingAccount) throw new AcpConfigError('账号操作尚未结束，请稍后重试。')
    if (this.local && (input.action === 'status' || input.action === 'install')) {
      const view = await this.local.installation(input.action === 'install')
      if (view) return view
      if (input.action === 'install') return this.account.request({ action: 'status', refresh: true })
    }
    if (input.action === 'install') throw new AcpConfigError('请在官方 Docker 镜像中安装 Antigravity。')
    if (input.action === 'status' || input.action === 'usage' || input.action === 'cancel')
      return this.account.request(input)
    if (
      this.starting.size ||
      this.retiring.size ||
      this.runningChecks.size ||
      this.opening ||
      [...this.peers.values()].some((peer) =>
        [...peer.driver.sessions.values()].some((s) => !!s.draining || !!s.active || s.children.busy),
      )
    ) {
      throw new AcpConfigError('Antigravity 正在工作，请等当前任务结束再试。')
    }
    this.changingAccount = true
    try {
      return await this.account.request(input, async () => {
        await Promise.all([...this.peers.values()].map((peer) => this.stop(peer)))
      })
    } finally {
      this.changingAccount = false
    }
  }

  private async ready(key = 'catalog') {
    if (this.changingAccount) throw new AcpConfigError('正在更新 Antigravity 账号，请稍后重试。')
    if (this.disposed) throw new Error('服务已停止。')
    const peer = this.peers.get(key)
    if (peer && !peer.connection.signal.aborted) return peer
    const existing = this.starting.get(key)
    if (existing) return existing
    const job = this.start(key).finally(() => this.starting.delete(key))
    this.starting.set(key, job)
    return job
  }

  options(model?: string, refresh = false): Promise<Catalog> {
    if (this.changingAccount || this.disposed)
      return Promise.reject(new AcpConfigError('正在更新登录状态，请稍后重试。'))
    const key = model ?? defaultModel.model
    const version = this.account.version
    const cached = this.catalogs.get(key)
    if (!refresh && cached?.version === version)
      return Promise.resolve(
        Date.now() - cached.at < catalogLifetime ? cached.value : { ...cached.value, recheck: true },
      )
    const existing = this.runningChecks.get(key)
    if (existing) return existing
    const task = this.inspect(key)
      .then(({ initial, value }) => {
        if (version === this.account.version) {
          const at = Date.now()
          for (const [id, item] of this.catalogs) {
            if (item.version !== version || !value.models.includes(item.value.model)) this.catalogs.delete(id)
          }
          if (initial) {
            this.catalogs.set(defaultModel.model, { at, version, value: initial })
            this.catalogs.set(initial.model, { at, version, value: initial })
          }
          this.catalogs.set(value.model, { at, version, value })
        }
        return value
      })
      .catch((error: unknown) => {
        this.catalogs.clear()
        if (error instanceof RequestError && error.code === -32000) {
          this.account.warn('login', '登录已失效，请重新登录。')
          this.peers.get('catalog')?.connection.close()
        }
        throw new AcpConfigError(message(error))
      })
      .finally(() => this.runningChecks.delete(key))
    this.runningChecks.set(key, task)
    return task
  }
  private async inspect(model: string) {
    const { connection, image, audio, cwd } = await this.ready()
    const ctx = connection.agent
    const { sessionId, configOptions } = await this.limited(
      connection,
      ctx.request('session/new', { cwd, mcpServers: [] }),
    )
    try {
      const settings = await this.limited(
        connection,
        configureSession(ctx, sessionId, configOptions ?? [], { ...defaultModel, model }),
      )
      const value = catalogOf(settings, image, audio)
      if (!value) throw new AcpConfigError('没有可用的模型，请检查 Antigravity 账号。')
      const initial =
        model === defaultModel.model ? value : catalogOf(availableOptions(configOptions ?? []), image, audio)
      return { value, initial }
    } finally {
      await this.limited(connection, ctx.request('session/close', { sessionId }))
    }
  }
  async validate(selection: AgentModelSelection) {
    // Never authorize a saved revision from the display cache.
    const available = await this.options(selection.model, true)
    if (
      selection.model !== available.model ||
      (selection.reasoningEffort && !available.efforts.includes(selection.reasoningEffort))
    )
      throw new AcpConfigError('请重新选择 Antigravity 模型和思考强度。')
  }
  async compatibility(selection: AgentModelSelection) {
    // Existing Antigravity agents already need a live catalog on startup. Read sign-in state in parallel.
    if (this.launch === launchAntigravity && !this.changingAccount)
      void this.account.request({ action: 'status' }).catch(() => undefined)
    try {
      await this.validate(selection)
      return undefined
    } catch (error) {
      return message(error)
    }
  }
  private async open(input: Opening, signal?: AbortSignal) {
    this.opening++
    const key = 'acp-' + input.episodeId
    try {
      const { driver, connection } = await this.ready(key)
      signal?.throwIfAborted()
      const id = await this.limited(connection, driver.createSession(input))
      // The runtime retires late handles. They must not overwrite a successor's owner or diagnostic.
      if (signal?.aborted) return id
      this.owners.set(id, input)
      if (this.failures.delete(input.channelId)) this.failureChanged(input.channelId)
      return id
    } catch (error) {
      if (error instanceof RequestError && error.code === -32000) this.account.warn('login', '登录已失效，请重新登录。')
      const peer = this.peers.get(key)
      if (peer && !peer.driver.sessions.size) await this.stop(peer).catch(() => undefined)
      signal?.throwIfAborted()
      let detail = message(error)
      if (error instanceof AcpToolMountError) {
        detail = error.message
        if (error.cause instanceof ExtensionSessionMountError) {
          const name = this.repository.getExtension(error.cause.extensionId)?.displayName
          detail = '无法加载扩展' + (name ? '「' + name + '」' : '') + '，请检查扩展设置或暂时停用它。'
        }
      }
      const { channelId, agentId, episodeId } = input
      this.failures.set(channelId, { agentId, episodeId, detail, at: Date.now() })
      this.failureChanged(channelId)
      throw new SessionModelUnavailableError(detail, { cause: error })
    } finally {
      this.opening--
    }
  }
  createSession(input: Opening, signal?: AbortSignal) {
    const revision = this.repository.getAgentRevision(input.agentRevisionId)
    if (!revision || revision.agentId !== input.agentId) throw new Error('找不到会话的智能体版本。')
    if (revision.model.provider === ANTIGRAVITY_ENGINE) return this.open(input, signal)
    return this.dsh.createSession(input, signal).catch((error: unknown) => {
      if (!signal?.aborted && error instanceof SessionModelUnavailableError)
        this.recoveryIssue(input.channelId, input.agentId, error.message)
      throw error
    })
  }
  private async ensure(id: string) {
    const owner = this.owners.get(id)
    if (!owner) throw new Error('Antigravity 会话已关闭。')
    const peer = await this.ready(id)
    const existing = peer.driver.sessions.get(id)
    if (existing?.failed && !(existing.failed instanceof AcpReplyError)) {
      // Retire the failed session's bridge. Only a new admission may reopen it, never a transport retry.
      await this.limited(peer.connection, peer.driver.cancelSession(id), 12000)
    }
    if (!peer.driver.sessions.has(id)) await this.open(owner)
    return peer.driver
  }
  private current(id: string) {
    const driver = this.peers.get(id)?.driver
    return driver?.sessions.has(id) ? driver : undefined
  }
  imageDiagnostics(input: Opening['agentId'], model: AgentModelSelection): AgentImageDiagnostics {
    const image = [...this.peers.values()].some(
      (p) =>
        p.image && !p.connection.signal.aborted && (p.key === 'catalog' || this.owners.get(p.key)?.agentId === input),
    )
    return {
      route: image ? { mode: 'direct', provider: model.provider, model: model.model } : { mode: 'unavailable' },
      activeSessions: [...this.owners.values()].filter((owner) => owner.agentId === input).length,
      residentImages: 0,
      duplicateImagesSkipped: 0,
      blockers: image ? [] : ['当前 Antigravity 会话未提供图片输入。'],
    }
  }
  projection(id: string) {
    return this.current(id)?.sessions.get(id)?.projection
  }
  snapshot(id: string) {
    return this.current(id)?.snapshot(id)
  }
  turnTrigger(id: string | undefined): ChannelTurnTrigger {
    if (!id) return { kind: 'unknown' }
    if (!isAcpSession(id)) return this.dsh.turnTrigger?.(id) ?? { kind: 'unknown' }
    const eventId = this.current(id)?.sessions.get(id)?.active?.triggerEventId
    return eventId ? { kind: 'channel-event', eventId } : { kind: 'unknown' }
  }
  canInjectContext(id: string) {
    return isAcpSession(id)
      ? this.current(id)?.canInjectContext(id) === true
      : (this.dsh.canInjectContext?.(id) ?? true)
  }
  admissionMode(id: string) {
    if (!isAcpSession(id) && this.dsh.admissionMode) return this.dsh.admissionMode(id)
    return this.sessionStatus(id) === 'running' ? ('inject' as const) : ('followup' as const)
  }
  sessionStatus(id: string) {
    return isAcpSession(id) ? (this.current(id)?.sessionStatus(id) ?? 'idle') : this.dsh.sessionStatus(id)
  }
  shouldCompactIdleSession(id: string) {
    return !isAcpSession(id) && !!this.dsh.shouldCompactIdleSession?.(id)
  }
  listPendingAdmissions(id: string) {
    return isAcpSession(id) ? (this.current(id)?.listPendingAdmissions(id) ?? []) : this.dsh.listPendingAdmissions(id)
  }
  findAdmissionMessage(id: string, key: Parameters<AgentSessionDriver['findAdmissionMessage']>[1]) {
    return isAcpSession(id) ? this.current(id)?.findAdmissionMessage(id, key) : this.dsh.findAdmissionMessage(id, key)
  }
  async whenIdle(id: string) {
    if (!isAcpSession(id)) return this.dsh.whenIdle?.(id)
    await this.current(id)
      ?.whenIdle(id)
      .catch(() => {
        this.changedFor(id)
      })
  }
  private changedFor(id: string) {
    const owner = this.owners.get(id)
    if (owner) this.changed(owner.channelId)
  }
  async admit(input: Parameters<AgentSessionDriver['admit']>[0]) {
    if (!isAcpSession(input.dshSessionId)) return this.dsh.admit(input)
    const driver = await this.ensure(input.dshSessionId)
    return driver.admit(input)
  }
  async notifyConsoleOutbound(input: Parameters<AgentSessionDriver['notifyConsoleOutbound']>[0]) {
    if (!isAcpSession(input.dshSessionId)) return this.dsh.notifyConsoleOutbound(input)
    return (await this.ensure(input.dshSessionId)).notifyConsoleOutbound(input)
  }
  async applyCompatibleRevision(input: Parameters<AgentSessionDriver['applyCompatibleRevision']>[0]) {
    const id = input.dshSessionId
    if (!isAcpSession(id)) return this.dsh.applyCompatibleRevision(input)
    const driver = await this.ensure(id)
    await driver.applyCompatibleRevision(input)
    this.owners.set(id, driver.sessions.get(id)!.owner)
  }
  async createHandoffSummary(input: Parameters<AgentSessionDriver['createHandoffSummary']>[0]) {
    const sourceAcp = isAcpSession(input.dshSessionId)
    const target = input.targetRevision ?? this.repository.getAgent(input.episode.agentId)?.revision
    const targetAcp = target?.model.provider === ANTIGRAVITY_ENGINE
    const policy =
      target && sourceAcp !== targetAcp
        ? (readCompactionSettings({ get: (key) => this.repository.getSystemSetting(key) }).engineHandoff ?? 'quick')
        : undefined
    if (!input.sourceClosed && (sourceAcp || targetAcp)) {
      // An unavailable old session can still hand off durable history. Never downgrade 'fresh' to a history fallback.
      try {
        await this.whenIdle(input.dshSessionId)
      } catch (error) {
        if (!policy) throw error
      }
    }
    if (policy) {
      if (policy === 'fresh')
        return { summary: '已开始全新会话。', provider: 'nekro-nxt', model: 'fresh', omitRecentEvents: true }
      if (policy === 'summary') return this.dsh.createHandoffSummary(input)
      const channel = new AcpChannel(this.repository, this.members, this.assets, {})
      const result = channel.handoff(input, this.journal?.queuedEvents(input.episode.id) ?? new Set())
      return { ...result, summary: this.port.secrets?.redact(result.summary) ?? result.summary }
    }
    if (!sourceAcp) return this.dsh.createHandoffSummary(input)
    // Manual compaction already retired the old bridge.
    const channel = new AcpChannel(this.repository, this.members, this.assets, {})
    const result = channel.handoff(input, this.journal?.queuedEvents(input.episode.id) ?? new Set())
    return { ...result, summary: this.port.secrets?.redact(result.summary) ?? result.summary }
  }
  async interruptTurn(id: string, reason: string) {
    if (!isAcpSession(id)) return this.dsh.interruptTurn(id, reason)
    const peer = this.peers.get(id)
    if (!peer?.driver.sessions.has(id)) return { interrupted: false, retainedPending: 0 }
    return this.limited(peer.connection, peer.driver.interruptTurn(id), 12000)
  }
  async cancelSession(id: string, reason: Parameters<AgentSessionDriver['cancelSession']>[1]) {
    if (!isAcpSession(id)) return this.dsh.cancelSession(id, reason)
    this.owners.delete(id)
    const peer = this.peers.get(id)
    if (peer) await this.stop(peer)
  }
  private stop(peer: Peer) {
    const key = peer.key
    if (this.peers.get(key) !== peer) return this.retiring.get(key) ?? Promise.resolve()
    this.peers.delete(key)
    const job = this.shutdown(peer).finally(() => this.retiring.delete(key))
    this.retiring.set(key, job)
    return job
  }
  private async shutdown(peer: Peer) {
    try {
      await this.limited(
        peer.connection,
        Promise.allSettled([...peer.driver.sessions.keys()].map((id) => peer.driver.cancelSession(id))),
        12000,
      )
    } finally {
      peer.connection.close()
      await peer.close()
    }
  }
  childActivity(record: SubConversationRecord) {
    return this.existingJournal()?.readChild(record.id, record.episodeId)
  }
  forgetChild(id: SubConversationRecord['id']) {
    this.existingJournal()?.forgetChild(id)
  }
  private existingJournal() {
    const file = join(this.root, 'antigravity', 'sessions.sqlite')
    if (!this.disposed && !this.journal && existsSync(file)) this.journal = new AcpJournal(file, this.repository)
    return this.disposed ? undefined : this.journal
  }
  purge(channel: ChannelId) {
    if (this.failures.delete(channel)) this.failureChanged(channel)
    this.existingJournal()?.purge(channel)
  }
  async dispose() {
    this.disposed = true
    clearTimeout(this.timer)
    this.listeners.clear()
    this.alertListeners.clear()
    await this.local?.dispose()
    await this.account.dispose()
    await Promise.allSettled(this.starting.values())
    await Promise.allSettled(this.runningChecks.values())
    try {
      await Promise.allSettled([...this.retiring.values(), ...[...this.peers.values()].map((peer) => this.stop(peer))])
    } finally {
      this.journal?.close()
    }
  }
}

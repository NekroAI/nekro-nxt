import { ConnectionLogObserver } from './logs/connection.js'
import { randomUUID } from 'node:crypto'
import {
  parseAdapterCapabilities,
  type AdapterConnectionLoginStatus,
  type AdapterConnectionDiagnostic,
  type AdapterConnectionHostContext,
  type AdapterConnectionRuntime,
  type AdapterHostContributionV2,
  type AdapterTransportService,
  type RegisteredAdapterHandle,
} from '@nekro-nxt/adapter-sdk'
import {
  configFields,
  configSecretKeys,
  parseConfigValue,
  JsonValueSchema,
  LogicalMessageIdSchema,
  ExtensionIdSchema,
  type HostLogScope,
  PhysicalDeliveryIdSchema,
  type AdapterActivityKey,
  type ChannelId,
  type ConnectionId,
  type JsonValue,
} from '@nekro-nxt/contracts'
import { SELF_PLACEHOLDER_PLATFORM_USER_ID, type ConnectionEventRecord, type ConnectionRecord } from '@nekro-nxt/core'
import { readFile } from 'node:fs/promises'
import { fetchAdapterRemoteBytes } from './adapter-remote-assets.js'
import type { NekroRuntime } from './bootstrap.js'
const parseStoredAdapterConfiguration = (value: JsonValue): Readonly<Record<string, string | number | boolean>> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Connection configuration must be an object.')
  }
  const configuration: Record<string, string | number | boolean> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string' && typeof entry !== 'number' && typeof entry !== 'boolean') {
      throw new TypeError(`Stored connection field ${key} is invalid.`)
    }
    configuration[key] = entry
  }
  return configuration
}
export type ConnectionTestResult =
  | { readonly status: 'received'; readonly channelId: ChannelId; readonly platformMessageId: string }
  | { readonly status: 'sent'; readonly channelId: ChannelId; readonly platformMessageId?: string }
  | {
      readonly status: 'waiting-for-message' | 'needs-channel' | 'needs-target' | 'not-connected'
      readonly message: string
    }
  | { readonly status: 'failed'; readonly kind: string; readonly message: string; readonly retryAfterMs?: number }

export type ConnectionLoginSessionStatus = AdapterConnectionLoginStatus | 'confirmed' | 'failed' | 'cancelled'

export interface ConnectionLoginSessionView {
  readonly loginId: string
  readonly status: ConnectionLoginSessionStatus
  readonly qrCodeUrl?: string
  readonly connectionId?: ConnectionId
  readonly adapterKey: string
  readonly message?: string
}

interface ConnectionLoginSession {
  readonly loginId: string
  readonly adapterKey: string
  readonly targetConnectionId?: ConnectionId
  readonly abortController: AbortController
  status: ConnectionLoginSessionStatus
  qrCodeUrl?: string
  connectionId?: ConnectionId
  message?: string
  done: Promise<void>
}

export class ConnectionApplicationService {
  readonly #connectionLogs = new ConnectionLogObserver()
  readonly #loginCleanupTimers = new Set<ReturnType<typeof setTimeout>>()
  readonly #connectionLoginSessions = new Map<string, ConnectionLoginSession>()
  readonly #connectionChanges = new Map<ConnectionId, Promise<unknown>>()
  readonly #adapterHandles: RegisteredAdapterHandle[] = []
  readonly #adapterRuntimes: Map<ConnectionId, AdapterConnectionRuntime>
  readonly #quiescingAdapterKeys = new Set<string>()
  readonly #adapterTransport: AdapterTransportService
  readonly #adapterDiagnostics = new Map<ConnectionId, AdapterConnectionDiagnostic>()
  readonly #connectionTests = new Map<
    ConnectionId,
    { readonly receive?: ConnectionTestResult; readonly send?: ConnectionTestResult }
  >()
  readonly #lastInboundByConnection = new Map<
    ConnectionId,
    { readonly channelId: ChannelId; readonly platformMessageId?: string; readonly receivedAt: number }
  >()
  readonly #connectionListeners = new Set<(event?: ConnectionEventRecord) => void>()
  constructor(
    private readonly ports: Pick<
      NekroRuntime,
      | 'adapters'
      | 'core'
      | 'repository'
      | 'credentials'
      | 'channels'
      | 'assetService'
      | 'internalConnectionId'
      | 'extensionService'
      | 'logs'
    >,
    readonly now: () => number,
    runtimes: Map<ConnectionId, AdapterConnectionRuntime>,
    transport: AdapterTransportService,
    handles: readonly RegisteredAdapterHandle[],
    private readonly lifecycle: () => { started: boolean; disposed: boolean },
  ) {
    this.#adapterRuntimes = runtimes
    this.#adapterTransport = transport
    this.#adapterHandles.push(...handles)
    this.#recordDiagnostic(ports.internalConnectionId, {
      status: 'connected',
      credentialConfigured: true,
      proactiveSend: true,
    })
    ports.channels.subscribeProcessingFeedbackStatus(() => this.#notifyConnectionChanges())
  }
  localChannel(id: ConnectionId) {
    return this.#adapterRuntimes.get(id)?.localChannel
  }
  clearObservers() {
    this.#connectionListeners.clear()
  }
  async stopAll() {
    for (const session of this.#connectionLoginSessions.values())
      session.abortController.abort(new Error('Host disposed.'))
    await Promise.allSettled([...this.#connectionLoginSessions.values()].map((session) => session.done))
    this.#connectionLoginSessions.clear()
    await Promise.allSettled(this.#connectionChanges.values())
    for (const timer of this.#loginCleanupTimers) clearTimeout(timer)
    this.#loginCleanupTimers.clear()
    return Promise.allSettled([...this.#adapterRuntimes.values()].map((runtime) => runtime.stop()))
  }
  async disposeRegistrations() {
    const outcomes = await Promise.allSettled(this.#adapterHandles.map((handle) => handle.dispose()))
    this.#adapterHandles.length = 0
    this.#adapterDiagnostics.clear()
    this.#connectionTests.clear()
    this.#lastInboundByConnection.clear()
    this.#adapterRuntimes.clear()
    return outcomes
  }
  async waitUntilSafe(adapterKey: string) {
    this.#quiescingAdapterKeys.add(adapterKey)
    try {
      await Promise.allSettled(
        this.ports.repository.listConnectionIdsByAdapter(adapterKey).flatMap((id) => {
          const pending = this.#connectionChanges.get(id)
          return pending ? [pending] : []
        }),
      )
      await this.ports.channels.waitUntilConnectionsSafe(this.ports.repository.listConnectionIdsByAdapter(adapterKey))
    } catch (error) {
      this.#quiescingAdapterKeys.delete(adapterKey)
      throw error
    }
  }
  subscribeConnectionChanges(listener: (event?: ConnectionEventRecord) => void): () => void {
    this.#connectionListeners.add(listener)
    return () => this.#connectionListeners.delete(listener)
  }
  adapterConnectionDiagnostic(connectionId: ConnectionId): AdapterConnectionDiagnostic | undefined {
    return this.#adapterDiagnostics.get(connectionId)
  }
  lastInbound(connectionId: ConnectionId) {
    return this.#lastInboundByConnection.get(connectionId)
  }
  connectionTests(connectionId: ConnectionId) {
    return this.#connectionTests.get(connectionId)
  }
  listConnectionAdapters() {
    return this.ports.adapters.list().map(({ descriptor }) => descriptor)
  }
  async createConnection(input: {
    readonly adapterKey: string
    readonly alias?: string | undefined
    readonly configuration?: Readonly<Record<string, unknown>>
    readonly credentials?: Readonly<Record<string, unknown>>
  }) {
    if (!this.lifecycle().started || this.lifecycle().disposed)
      throw new Error('NekroRuntime is not accepting new Connections.')
    const contribution = this.ports.adapters.get(input.adapterKey)
    if (contribution?.descriptor.provisioning !== 'user-created')
      throw new Error('This platform does not support user-created connections.')
    if (contribution.descriptor.creation?.mode === 'qr-login') throw new Error('This platform requires QR login.')
    const descriptor = contribution.descriptor
    const configurationInput = input.configuration ?? {}
    const credentialsInput = input.credentials ?? {}
    const configuration: Record<string, string | number | boolean> = {}
    const rawCredentials: Array<{ readonly key: string; readonly value: string }> = []
    const fields = configFields(descriptor.configSchema)
    const secretKeys = configSecretKeys(descriptor.configSchema)
    for (const key of Object.keys(configurationInput)) {
      if (!fields.some((field) => field.key === key) || secretKeys.includes(key))
        throw new TypeError(`Unknown connection field: ${key}`)
    }
    for (const key of Object.keys(credentialsInput)) {
      if (!secretKeys.includes(key)) throw new TypeError(`Unknown credential field: ${key}`)
    }
    for (const field of fields) {
      if (field.kind !== 'secret') continue
      const raw = credentialsInput[field.key]
      if (raw === undefined && field.required) throw new TypeError(`请填写${field.title}。`)
      if (raw !== undefined) {
        if (typeof raw !== 'string' || !raw.trim()) throw new TypeError(`请填写${field.title}。`)
        rawCredentials.push({ key: field.key, value: raw })
      }
    }
    Object.assign(
      configuration,
      parseStoredAdapterConfiguration(
        parseConfigValue(descriptor.configSchema, JsonValueSchema.parse(configurationInput), { skipKeys: secretKeys }),
      ),
    )
    const credentialRefs: Record<string, string> = {}
    try {
      for (const credential of rawCredentials)
        credentialRefs[credential.key] = await this.ports.credentials.save(credential.value)
      const connection = this.ports.core.createConnection({
        adapterKey: descriptor.key,
        ...(input.alias === undefined ? {} : { alias: input.alias }),
        config: configuration,
        credentialRefs,
      })
      await this.mountAdapter(connection.id)
      return connection
    } catch (error) {
      await Promise.allSettled(
        Object.values(credentialRefs).map((reference) => this.ports.credentials.delete(reference)),
      )
      throw error
    }
  }
  updateConnectionAlias(connectionId: ConnectionId, alias?: string): ConnectionRecord {
    if (this.lifecycle().disposed) throw new Error('NekroRuntime is disposed.')
    const connection = this.ports.core.getConnection(connectionId)
    if (!connection) throw new Error('连接不存在。')
    const descriptor = this.ports.adapters.get(connection.adapterKey)?.descriptor
    if (!descriptor?.aliasEditable) throw new Error('System connections have no editable alias.')
    const updated = this.ports.core.updateConnectionAlias(connectionId, alias)
    this.#notifyConnectionChanges()
    return updated
  }
  updateConnectionActivityTriggerDefaults(
    connectionId: ConnectionId,
    activityKeys: readonly AdapterActivityKey[],
  ): ConnectionRecord {
    if (this.lifecycle().disposed) throw new Error('NekroRuntime is disposed.')
    const connection = this.ports.core.getConnection(connectionId)
    if (!connection) throw new Error('连接不存在。')
    const descriptor = this.ports.adapters.get(connection.adapterKey)?.descriptor
    if (!descriptor) throw new Error('这个连接的平台扩展没有安装，暂时不能修改。')
    if (new Set(activityKeys).size !== activityKeys.length) throw new Error('Duplicate activity keys.')
    for (const activityKey of activityKeys) {
      const definition = descriptor.activities.find((activity) => activity.key === activityKey)
      const capability = this.connectionCapabilities(connectionId)?.activities[activityKey]
      if (
        definition?.scope !== 'channel' ||
        !definition.triggerable ||
        capability?.state === 'disabled' ||
        capability?.state === 'unsupported'
      ) {
        throw new Error(`当前连接不支持活动触发：${activityKey}`)
      }
    }
    const updated = this.ports.core.updateConnectionActivityTriggerDefaults(connectionId, activityKeys)
    this.#notifyConnectionChanges()
    return updated
  }
  async updateConnectionConfiguration(
    connectionId: ConnectionId,
    configurationPatch: Readonly<Record<string, unknown>>,
    credentialsPatch: Readonly<Record<string, string | null>> = {},
  ): Promise<ConnectionRecord> {
    return this.#editConnection(connectionId, () =>
      this.#saveConnectionConfiguration(connectionId, configurationPatch, credentialsPatch),
    )
  }

  async #editConnection<T>(connectionId: ConnectionId, edit: () => Promise<T>): Promise<T> {
    if (this.lifecycle().disposed) throw new Error('NekroRuntime is disposed.')
    const previous = this.#connectionChanges.get(connectionId) ?? Promise.resolve()
    const pending = previous.catch(() => undefined).then(edit)
    this.#connectionChanges.set(connectionId, pending)
    try {
      return await pending
    } finally {
      if (this.#connectionChanges.get(connectionId) === pending) this.#connectionChanges.delete(connectionId)
    }
  }

  async #saveConnectionConfiguration(
    connectionId: ConnectionId,
    configurationPatch: Readonly<Record<string, unknown>>,
    credentialsPatch: Readonly<Record<string, string | null>>,
  ): Promise<ConnectionRecord> {
    if (this.lifecycle().disposed) throw new Error('NekroRuntime is disposed.')
    const connection = this.ports.core.getConnection(connectionId)
    if (!connection) throw new Error('连接不存在。')
    const contribution = this.ports.adapters.get(connection.adapterKey)
    if (!contribution) throw new Error('这个连接的适配器未安装，无法修改配置。')
    if (contribution.descriptor.provisioning !== 'user-created') throw new Error('内置连接不能修改这些设置。')
    if (this.#quiescingAdapterKeys.has(connection.adapterKey)) throw new Error('平台扩展正在更新，请稍后重试。')
    if (
      [...this.#connectionLoginSessions.values()].some(
        (session) =>
          session.targetConnectionId === connectionId && (session.status === 'pending' || session.status === 'scanned'),
      )
    )
      throw new Error('这个账号正在重新登录，请完成后再修改设置。')
    const storedConfig = { ...parseStoredAdapterConfiguration(connection.config) }
    const schema = contribution.descriptor.configSchema
    const secretKeys = configSecretKeys(schema)
    const secretFields = configFields(schema).filter((field) => field.kind === 'secret')
    for (const [key, value] of Object.entries(credentialsPatch)) {
      const field = secretFields.find((item) => item.key === key)
      if (!field) throw new Error(`Unknown credential field: ${key}`)
      if (value === null && field.required) throw new Error(`${field.title}不能为空。`)
      if (value !== null && (typeof value !== 'string' || !value.trim())) throw new Error(`请填写${field.title}。`)
    }
    for (const field of secretFields) {
      if (
        field.required &&
        credentialsPatch[field.key] === undefined &&
        connection.credentialRefs[field.key] === undefined
      )
        throw new Error(`请填写${field.title}。`)
    }
    for (const key of Object.keys(configurationPatch)) {
      if (!Object.hasOwn(schema.dict, key) || secretKeys.includes(key))
        throw new Error(`Unknown connection field: ${key}`)
    }
    // Only declared, non-secret fields are validated and replaced. Undeclared keys stay: Adapters keep private
    // state there (an account id from a login, credential references).
    const nextConfig = parseStoredAdapterConfiguration(
      parseConfigValue(
        schema,
        JsonValueSchema.parse({
          ...Object.fromEntries(
            Object.entries(storedConfig).filter(
              ([key]) => Object.hasOwn(schema.dict, key) && !secretKeys.includes(key),
            ),
          ),
          ...configurationPatch,
        }),
        { skipKeys: secretKeys },
      ),
    )
    Object.assign(storedConfig, nextConfig)
    const mounted = this.#adapterRuntimes.get(connectionId)
    const credentialRefs = { ...connection.credentialRefs }
    const staged: string[] = []
    let stopped = false
    let updated: ConnectionRecord
    try {
      for (const [key, value] of Object.entries(credentialsPatch)) {
        if (value === null) delete credentialRefs[key]
        else {
          const reference = await this.ports.credentials.save(value)
          staged.push(reference)
          credentialRefs[key] = reference
        }
      }
      if (this.lifecycle().disposed) throw new Error('NekroRuntime is disposed.')
      if (mounted) {
        await mounted.stop()
        stopped = true
        this.#adapterRuntimes.delete(connectionId)
      }
      if (this.lifecycle().disposed) throw new Error('NekroRuntime is disposed.')
      // Configuration and references are committed in one row. New credential files become owned here.
      updated = this.ports.core.updateConnectionProvisioning(connectionId, { config: storedConfig, credentialRefs })
    } catch (error) {
      await Promise.allSettled(staged.map((reference) => this.ports.credentials.delete(reference)))
      if (stopped && this.lifecycle().started && !this.lifecycle().disposed) await this.mountAdapter(connectionId)
      throw new Error('连接设置未保存，请稍后重试。', { cause: error })
    }
    if (this.lifecycle().started && !this.lifecycle().disposed) await this.mountAdapter(connectionId)
    // Connection failures are reported by diagnostics; committed settings remain editable for correction.
    const retained = new Set(Object.values(credentialRefs))
    await Promise.allSettled(
      Object.values(connection.credentialRefs)
        .filter((reference) => !retained.has(reference))
        .map((reference) => this.ports.credentials.delete(reference)),
    )
    this.#notifyConnectionChanges()
    return updated
  }

  async startConnectionLogin(input: {
    readonly adapterKey: string
    readonly alias?: string | undefined
    readonly connectionId?: ConnectionId | undefined
  }): Promise<ConnectionLoginSessionView> {
    if (!this.lifecycle().started || this.lifecycle().disposed)
      throw new Error('NekroRuntime is not accepting new Connections.')
    const contribution = this.ports.adapters.get(input.adapterKey)
    if (contribution?.descriptor.provisioning !== 'user-created')
      throw new Error('This platform does not support user-created connections.')
    const connectionLogin = contribution.connectionLogin
    if (contribution.descriptor.creation?.mode !== 'qr-login' || !connectionLogin) {
      throw new Error('This platform does not support QR login.')
    }
    if (input.connectionId !== undefined) {
      if (this.#connectionChanges.has(input.connectionId)) throw new Error('连接设置正在保存，请稍后重试。')
      const existing = this.ports.core.getConnection(input.connectionId)
      if (!existing || existing.adapterKey !== input.adapterKey) throw new Error('要重新认证的连接不存在。')
      if (!existing.accountKey) throw new Error('无法确认原来登录的是哪个账号，请删除后重新添加。')
      const alreadyReauthenticating = [...this.#connectionLoginSessions.values()].some(
        (session) =>
          session.targetConnectionId === input.connectionId &&
          (session.status === 'pending' || session.status === 'scanned'),
      )
      if (alreadyReauthenticating) throw new Error('这个账号正在重新登录。')
    }
    const loginId = 'connection-login-' + randomUUID()
    const abortController = new AbortController()
    const session: ConnectionLoginSession = {
      loginId,
      adapterKey: input.adapterKey,
      ...(input.connectionId === undefined ? {} : { targetConnectionId: input.connectionId }),
      abortController,
      status: 'pending',
      done: Promise.resolve(),
    }
    this.#connectionLoginSessions.set(loginId, session)

    let firstQrSettled = false
    let settleFirstQr: (() => void) | undefined
    let rejectFirstQr: ((error: unknown) => void) | undefined
    const firstQr = new Promise<void>((resolve, reject) => {
      settleFirstQr = resolve
      rejectFirstQr = reject
    })
    const resolveFirstQrOnce = (): void => {
      if (firstQrSettled) return
      firstQrSettled = true
      settleFirstQr?.()
    }
    const rejectFirstQrOnce = (error: unknown): void => {
      if (firstQrSettled) return
      firstQrSettled = true
      rejectFirstQr?.(error)
    }
    const firstQrTimeout = setTimeout(() => {
      if (firstQrSettled) return
      const error = new Error('扫码登录超时，未生成二维码。')
      session.status = 'failed'
      session.message = error.message
      abortController.abort(error)
      rejectFirstQrOnce(error)
    }, 15_000)

    session.done = (async () => {
      try {
        const result = await connectionLogin.start({
          signal: abortController.signal,
          onQrCode: (qrCodeUrl) => {
            if (abortController.signal.aborted || session.status === 'cancelled') return
            session.qrCodeUrl = qrCodeUrl
            session.status = 'pending'
            session.message = '请使用平台应用扫码并确认登录。'
            resolveFirstQrOnce()
            this.#notifyConnectionChanges()
          },
          onStatus: (status, message) => {
            if (abortController.signal.aborted || session.status === 'cancelled') return
            session.status = status
            session.message =
              message ??
              (status === 'scanned'
                ? '已扫码，请在平台应用内确认登录。'
                : status === 'expired'
                  ? '二维码已过期，请重新扫码登录。'
                  : '请使用平台应用扫码并确认登录。')
            this.#notifyConnectionChanges()
          },
        })
        if (abortController.signal.aborted) return
        if (!session.qrCodeUrl) throw new Error('扫码登录流程未返回二维码。')
        const connection =
          input.connectionId === undefined
            ? await this.#createConnectionFromLogin(input.adapterKey, input.alias, result, abortController.signal)
            : await this.#reauthenticateConnectionFromLogin(input.connectionId, result, abortController.signal)
        if (abortController.signal.aborted) return
        session.status = 'confirmed'
        session.connectionId = connection.id
        session.message = input.connectionId === undefined ? '登录成功，连接已创建。' : '登录成功，原连接已重新认证。'
      } catch (error) {
        if (abortController.signal.aborted || session.status === 'cancelled') {
          session.status = 'cancelled'
          session.message = '已取消扫码登录。'
          rejectFirstQrOnce(error)
          return
        }
        session.status = 'failed'
        session.message = error instanceof Error ? error.message : String(error)
        rejectFirstQrOnce(error)
      } finally {
        this.#notifyConnectionChanges()
        if (session.status !== 'pending' && session.status !== 'scanned') {
          this.#scheduleConnectionLoginSessionRemoval(loginId)
        }
      }
    })()

    try {
      await firstQr
    } finally {
      clearTimeout(firstQrTimeout)
    }
    return this.#projectConnectionLoginSession(session)
  }

  getConnectionLogin(loginId: string): ConnectionLoginSessionView {
    const session = this.#connectionLoginSessions.get(loginId)
    if (!session) throw new Error('扫码登录会话不存在。')
    return this.#projectConnectionLoginSession(session)
  }

  cancelConnectionLogin(loginId: string): ConnectionLoginSessionView {
    const session = this.#connectionLoginSessions.get(loginId)
    if (!session) throw new Error('扫码登录会话不存在。')
    if (session.status === 'cancelled') return this.#projectConnectionLoginSession(session)
    if (session.status !== 'pending' && session.status !== 'scanned') {
      throw new Error('扫码登录会话已经结束，不能取消。')
    }
    session.status = 'cancelled'
    session.message = '已取消扫码登录。'
    session.abortController.abort(new Error(session.message))
    this.#notifyConnectionChanges()
    this.#scheduleConnectionLoginSessionRemoval(loginId)
    return this.#projectConnectionLoginSession(session)
  }

  #projectConnectionLoginSession(session: ConnectionLoginSession): ConnectionLoginSessionView {
    return {
      loginId: session.loginId,
      status: session.status,
      adapterKey: session.adapterKey,
      ...(session.qrCodeUrl === undefined ? {} : { qrCodeUrl: session.qrCodeUrl }),
      ...(session.connectionId === undefined ? {} : { connectionId: session.connectionId }),
      ...(session.message === undefined ? {} : { message: session.message }),
    }
  }

  #scheduleConnectionLoginSessionRemoval(loginId: string): void {
    const timer = setTimeout(() => {
      this.#loginCleanupTimers.delete(timer)
      const session = this.#connectionLoginSessions.get(loginId)
      if (!session) return
      if (session.status === 'pending' || session.status === 'scanned') return
      this.#connectionLoginSessions.delete(loginId)
    }, 60_000)
    this.#loginCleanupTimers.add(timer)
    timer.unref?.()
  }

  async #saveProvisionedCredentials(credentials: Readonly<Record<string, string>>): Promise<Record<string, string>> {
    const credentialRefs: Record<string, string> = {}
    try {
      for (const [key, value] of Object.entries(credentials)) {
        if (!key.trim() || !value.trim()) throw new Error('扫码登录结果包含无效凭据。')
        credentialRefs[key] = await this.ports.credentials.save(value)
      }
      return credentialRefs
    } catch (error) {
      await Promise.allSettled(
        Object.values(credentialRefs).map((reference) => this.ports.credentials.delete(reference)),
      )
      throw error
    }
  }

  async #createConnectionFromLogin(
    adapterKey: string,
    alias: string | undefined,
    result: {
      readonly accountKey: string
      readonly configuration: Readonly<Record<string, string | number | boolean>>
      readonly credentials: Readonly<Record<string, string>>
    },
    signal: AbortSignal,
  ): Promise<ConnectionRecord> {
    const accountKey = result.accountKey.trim()
    if (!accountKey) throw new Error('扫码登录结果缺少账号身份。')
    const configuration = parseStoredAdapterConfiguration(result.configuration)
    const duplicateMessage = '这个平台账号已经添加过了。'
    const findDuplicate = (): ConnectionRecord | undefined =>
      this.ports.core.listConnectionsByAdapter(adapterKey).find((candidate) => candidate.accountKey === accountKey)
    if (findDuplicate()) throw new Error(duplicateMessage)
    if (signal.aborted) throw signal.reason
    const credentialRefs = await this.#saveProvisionedCredentials(result.credentials)
    let connection: ConnectionRecord | undefined
    try {
      if (signal.aborted) throw signal.reason
      connection = this.ports.core.createConnection({
        adapterKey,
        accountKey,
        ...(alias === undefined ? {} : { alias }),
        config: configuration,
        credentialRefs,
      })
      if (signal.aborted) throw signal.reason
      await this.mountAdapter(connection.id)
      const diagnostic = this.#adapterDiagnostics.get(connection.id)
      if (diagnostic?.status === 'failed') throw new Error(diagnostic.message ?? '连接启动失败。')
      if (signal.aborted) throw signal.reason
      return connection
    } catch (error) {
      if (connection) {
        await this.deleteConnection(connection.id, { deleteChannelData: true })
      } else {
        await Promise.allSettled(
          Object.values(credentialRefs).map((reference) => this.ports.credentials.delete(reference)),
        )
      }
      if (!connection && findDuplicate()) throw new Error(duplicateMessage, { cause: error })
      throw error
    }
  }

  async #reauthenticateConnectionFromLogin(
    connectionId: ConnectionId,
    result: {
      readonly accountKey: string
      readonly configuration: Readonly<Record<string, string | number | boolean>>
      readonly credentials: Readonly<Record<string, string>>
    },
    signal: AbortSignal,
  ): Promise<ConnectionRecord> {
    const current = this.ports.core.getConnection(connectionId)
    if (!current) throw new Error('要重新认证的连接不存在。')
    if (!current.accountKey || current.accountKey !== result.accountKey.trim()) {
      throw new Error('扫码登录的不是原来的账号，没有替换。')
    }
    const configuration = { ...parseStoredAdapterConfiguration(result.configuration) }
    const savedConfiguration = parseStoredAdapterConfiguration(current.config)
    const descriptor = this.ports.adapters.get(current.adapterKey)?.descriptor
    // Login refreshes protocol routing and credentials, not the user's public settings.
    for (const field of descriptor === undefined ? [] : configFields(descriptor.configSchema)) {
      const key = field.key
      if (field.kind !== 'secret' && savedConfiguration[key] !== undefined) {
        configuration[key] = savedConfiguration[key]
      }
    }
    if (signal.aborted) throw signal.reason
    const credentialRefs = await this.#saveProvisionedCredentials(result.credentials)
    const mounted = this.#adapterRuntimes.get(connectionId)
    try {
      if (signal.aborted) throw signal.reason
      if (mounted) {
        await mounted.stop()
        this.#adapterRuntimes.delete(connectionId)
      }
      if (signal.aborted) throw signal.reason
      const updated = this.ports.core.updateConnectionProvisioning(connectionId, {
        config: configuration,
        credentialRefs,
      })
      if (this.lifecycle().started) {
        await this.mountAdapter(connectionId)
        const diagnostic = this.#adapterDiagnostics.get(connectionId)
        if (diagnostic?.status === 'failed') throw new Error(diagnostic.message ?? '重新连接失败。')
      }
      if (signal.aborted) throw signal.reason
      await Promise.allSettled(
        Object.values(current.credentialRefs).map((reference) => this.ports.credentials.delete(reference)),
      )
      this.#notifyConnectionChanges()
      return updated
    } catch (error) {
      // A cancelled mount may already be running. Drain it before losing ownership.
      const replacement = this.#adapterRuntimes.get(connectionId)
      if (replacement && replacement !== mounted) await replacement.stop()
      this.#adapterRuntimes.delete(connectionId)
      this.ports.core.updateConnectionProvisioning(connectionId, {
        config: current.config,
        credentialRefs: current.credentialRefs,
      })
      this.#adapterRuntimes.delete(connectionId)
      if (this.lifecycle().started) await this.mountAdapter(connectionId)
      await Promise.allSettled(
        Object.values(credentialRefs).map((reference) => this.ports.credentials.delete(reference)),
      )
      throw error
    }
  }

  async deleteConnection(
    connectionId: ConnectionId,
    options: { readonly deleteChannelData: boolean },
  ): Promise<{ readonly archived: boolean }> {
    return this.#editConnection(connectionId, () => this.#deleteConnection(connectionId, options))
  }

  async #deleteConnection(
    connectionId: ConnectionId,
    options: { readonly deleteChannelData: boolean },
  ): Promise<{ readonly archived: boolean }> {
    if (this.lifecycle().disposed) throw new Error('NekroRuntime is disposed.')
    if (connectionId === this.ports.internalConnectionId) throw new Error('内置频道的连接不能删除。')
    const connection =
      this.ports.core.getConnection(connectionId) ?? this.ports.repository.getArchivedConnection(connectionId)
    if (!connection) throw new Error('连接不存在。')
    const active = this.ports.core.getConnection(connectionId)
    if (active) {
      for (const channel of this.ports.core.listChannelsByConnection(connectionId))
        await this.ports.channels.suspendChannel(channel.id)
      await this.ports.channels.waitUntilConnectionsSafe([connectionId])
      const runtime = this.#adapterRuntimes.get(connectionId)
      await runtime?.stop()
      this.#adapterRuntimes.delete(connectionId)
    }
    this.#adapterDiagnostics.delete(connectionId)
    this.#connectionTests.delete(connectionId)
    if (options.deleteChannelData) {
      this.ports.core.purgeConnection(connectionId)
      await Promise.allSettled(
        Object.values(connection.credentialRefs).map((reference) => this.ports.credentials.delete(reference)),
      )
      this.#notifyConnectionChanges()
      return { archived: false }
    }
    if (active) this.ports.core.archiveConnection(connectionId)
    this.#notifyConnectionChanges()
    return { archived: true }
  }
  async restoreConnection(connectionId: ConnectionId): Promise<ConnectionRecord> {
    if (!this.lifecycle().started || this.lifecycle().disposed)
      throw new Error('NekroRuntime is not accepting restored Connections.')
    const archived = this.ports.repository.getArchivedConnection(connectionId)
    if (!archived) throw new Error('可恢复的连接不存在。')
    if (this.ports.adapters.get(archived.adapterKey)?.descriptor.provisioning !== 'user-created') {
      throw new Error('这个连接当前无法恢复。')
    }
    const connection = this.ports.core.restoreConnection(connectionId)
    await this.mountAdapter(connectionId)
    this.#notifyConnectionChanges()
    return connection
  }
  async testConnection(
    connectionId: ConnectionId,
    direction: 'send' | 'receive',
    targetChannelId?: ChannelId,
  ): Promise<ConnectionTestResult> {
    const connection = this.ports.core.listConnections().find((candidate) => candidate.id === connectionId)
    if (!connection) throw new Error('Connection does not exist.')
    const descriptor = this.ports.adapters.get(connection.adapterKey)?.descriptor
    if (!descriptor?.diagnostics[direction]) throw new Error('This platform does not provide this test.')
    const runtime = this.#adapterRuntimes.get(connectionId)
    const diagnostic = this.#adapterDiagnostics.get(connectionId)
    if (!runtime || diagnostic?.status !== 'connected') {
      return { status: 'not-connected', message: diagnostic?.message ?? '尚未连接到该平台。' }
    }
    if (direction === 'receive') {
      const inbound = this.#lastInboundByConnection.get(connectionId)
      const result: ConnectionTestResult = inbound?.platformMessageId
        ? {
            status: 'received',
            channelId: inbound.channelId,
            platformMessageId: inbound.platformMessageId,
          }
        : { status: 'waiting-for-message', message: '请先从平台发送一条消息，再重新测试接收。' }
      this.#recordConnectionTest(connectionId, direction, result)
      return result
    }
    const channels = this.ports.core.listChannelsByConnection(connectionId)
    if (targetChannelId !== undefined && !channels.some(({ id }) => id === targetChannelId)) {
      throw new Error('测试目标不属于这个连接。')
    }
    const channelId = targetChannelId ?? (channels.length === 1 ? channels[0]?.id : undefined)
    if (!channelId) {
      return channels.length === 0
        ? { status: 'needs-channel', message: '尚未发现频道；请先从平台发送一条消息。' }
        : { status: 'needs-target', message: '该连接发现了多个频道，请选择发送测试的目标频道。' }
    }
    try {
      const parts = [{ type: 'text' as const, text: 'NekroNXT 连接诊断测试消息。' }]
      const plans = runtime.planOutbound ? await runtime.planOutbound({ connectionId, channelId, parts }) : [{ parts }]
      let platformMessageId: string | undefined
      for (const [index, plan] of plans.entries()) {
        const receipt = await runtime.deliver(
          {
            deliveryId: PhysicalDeliveryIdSchema.parse(`phy_TEST${this.now()}${index}`),
            logicalMessageId: LogicalMessageIdSchema.parse(`msg_TEST${this.now()}${index}`),
            connectionId,
            channelId,
            parts: plan.parts,
            ...(plan.adapterContext === undefined ? {} : { adapterContext: plan.adapterContext }),
          },
          AbortSignal.timeout(15_000),
        )
        if (receipt.status === 'failed') {
          return { status: 'failed', kind: receipt.failure.kind, message: receipt.failure.message }
        }
        if (receipt.status === 'unknown') return { status: 'failed', kind: 'transient', message: receipt.message }
        platformMessageId = receipt.platformMessageId ?? platformMessageId
      }
      const result: ConnectionTestResult = {
        status: 'sent',
        channelId,
        ...(platformMessageId === undefined ? {} : { platformMessageId }),
      }
      this.#recordConnectionTest(connectionId, direction, result)
      return result
    } catch (error) {
      return { status: 'failed', kind: 'transient', message: error instanceof Error ? error.message : String(error) }
    }
  }
  connectionCapabilities(connectionId: ConnectionId) {
    const capabilities = this.#adapterRuntimes.get(connectionId)?.capabilities
    // A failure the host saw outranks the adapter's static claim until the next success clears it.
    const feedback = this.ports.channels.processingFeedbackStatus(connectionId)
    return capabilities?.processingFeedback === undefined || feedback === undefined
      ? capabilities
      : { ...capabilities, processingFeedback: feedback }
  }
  #recordConnectionTest(connectionId: ConnectionId, direction: 'send' | 'receive', result: ConnectionTestResult): void {
    this.#connectionTests.set(connectionId, { ...this.#connectionTests.get(connectionId), [direction]: result })
    this.#notifyConnectionChanges()
  }
  registerAdapter(owner: string, contribution: AdapterHostContributionV2): Promise<RegisteredAdapterHandle> {
    const registered = this.ports.adapters.register(owner, contribution)
    this.#cleanAdapterBindings(contribution.descriptor.key)
    this.#notifyConnectionChanges()
    return Promise.resolve({
      ...registered,
      dispose: async () => {
        await this.stopAdapterConnections(contribution.descriptor.key)
        await registered.dispose()
        this.#notifyConnectionChanges()
      },
    })
  }
  async mountAdapterConnections(adapterKey: string): Promise<void> {
    this.#quiescingAdapterKeys.delete(adapterKey)
    for (const connectionId of this.ports.repository.listConnectionIdsByAdapter(adapterKey))
      await this.mountAdapter(connectionId)
  }
  async stopAdapterConnections(adapterKey: string): Promise<void> {
    const connectionIds = this.ports.repository.listConnectionIdsByAdapter(adapterKey)
    const outcomes = await Promise.allSettled(
      connectionIds.map(async (connectionId) => {
        const runtime = this.#adapterRuntimes.get(connectionId)
        await runtime?.stop()
        this.#adapterRuntimes.delete(connectionId)
        this.#recordDiagnostic(connectionId, { status: 'stopped', message: '这个连接的平台扩展没有安装。' })
      }),
    )
    this.#notifyConnectionChanges()
    const failures = outcomes
      .map((outcome, index) => ({ outcome, connectionId: connectionIds[index]! }))
      .filter(
        (item): item is { outcome: PromiseRejectedResult; connectionId: ConnectionId } =>
          item.outcome.status === 'rejected',
      )
    if (failures.length) {
      this.#quiescingAdapterKeys.delete(adapterKey)
      for (const { connectionId, outcome } of failures) {
        this.#recordDiagnostic(connectionId, {
          status: 'failed',
          message: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
        })
      }
      const remounts = await Promise.allSettled(
        outcomes.flatMap((outcome, index) =>
          outcome.status === 'fulfilled' ? [this.mountAdapter(connectionIds[index]!)] : [],
        ),
      )
      const remountFailures = remounts
        .filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
        .map((outcome): unknown => outcome.reason)
      this.#notifyConnectionChanges()
      throw new AggregateError(
        [
          ...failures.map(({ outcome }) =>
            outcome.reason instanceof Error ? outcome.reason : new Error(String(outcome.reason)),
          ),
          ...remountFailures,
        ],
        'Adapter connections did not stop; installation unchanged.',
      )
    }
  }
  async mountAdapter(connectionId: ConnectionId): Promise<void> {
    if (this.#adapterRuntimes.has(connectionId)) return
    const connection = this.ports.core.getConnection(connectionId)
    if (!connection) throw new Error('Connection does not exist.')
    const contribution = this.ports.adapters.get(connection.adapterKey)
    if (!contribution) {
      const unavailable = this.ports.repository.listHostInstallations().some((installation) => {
        const revision = this.ports.repository.getExtensionRevision(installation.extensionRevisionId)
        return (
          revision &&
          this.ports.repository.getExtensionRevisionVerification(revision.id)?.adapter?.key === connection.adapterKey &&
          this.ports.extensionService.revisionFormat(revision) === 'unavailable'
        )
      })
      this.#recordDiagnostic(connectionId, {
        status: 'stopped',
        message: unavailable
          ? '这个平台扩展的版本已不可用，请安装新版。频道和消息都还在。'
          : '这个连接的平台扩展没有安装。',
      })
      this.#notifyConnectionChanges()
      return
    }
    this.#cleanConnectionBindings(connectionId, contribution)
    let credentialsAvailable = true
    try {
      for (const reference of Object.values(connection.credentialRefs)) {
        let available = false
        try {
          available = await this.ports.credentials.has(reference)
        } catch {
          available = false
        }
        if (!available) {
          credentialsAvailable = false
          throw new Error('这个连接的凭据不可用。')
        }
      }
      const configuration = parseStoredAdapterConfiguration(connection.config)
      const runtime = await contribution.create(this.#adapterContext(connectionId), {
        configuration,
        credentialRefs: connection.credentialRefs,
      })
      const capabilities = parseAdapterCapabilities(runtime.capabilities)
      const declaredActivityKeys = new Set(contribution.descriptor.activities.map((activity) => activity.key))
      const capabilityKeys = Object.keys(capabilities.activities)
      if (
        capabilityKeys.some((key) => !declaredActivityKeys.has(key)) ||
        contribution.descriptor.activities.some((activity) => capabilities.activities[activity.key] === undefined)
      ) {
        throw new Error('Adapter runtime activity capabilities do not match its Descriptor.')
      }
      if (
        (contribution.descriptor.features.processingFeedback === undefined) !==
        (capabilities.processingFeedback === undefined)
      ) {
        throw new Error('Adapter runtime processing-feedback capability does not match its Descriptor.')
      }
      this.#adapterRuntimes.set(connectionId, runtime)
      this.#recordDiagnostic(connectionId, {
        status: 'connecting',
        credentialConfigured: Object.keys(connection.credentialRefs).length > 0,
        proactiveSend: runtime.capabilities.outbound.proactiveSend,
      })
      await runtime.start()
      if (this.#adapterDiagnostics.get(connectionId)?.status === 'connecting') {
        this.#recordDiagnostic(connectionId, {
          status: 'connected',
          credentialConfigured: Object.keys(connection.credentialRefs).length > 0,
          proactiveSend: runtime.capabilities.outbound.proactiveSend,
        })
      }
    } catch (error) {
      const runtime = this.#adapterRuntimes.get(connectionId)
      this.#adapterRuntimes.delete(connectionId)
      await runtime?.stop().catch(() => undefined)
      this.#recordDiagnostic(connectionId, {
        status: 'failed',
        message: error instanceof Error ? error.message : String(error),
        credentialConfigured: credentialsAvailable && Object.keys(connection.credentialRefs).length > 0,
      })
    }
    this.#notifyConnectionChanges()
  }
  #cleanAdapterBindings(adapterKey: string): void {
    const contribution = this.ports.adapters.get(adapterKey)
    if (!contribution) return
    for (const connectionId of this.ports.repository.listConnectionIdsByAdapter(adapterKey)) {
      this.#cleanConnectionBindings(connectionId, contribution)
    }
  }
  #cleanConnectionBindings(connectionId: ConnectionId, contribution: AdapterHostContributionV2): void {
    const connection = this.ports.core.getConnection(connectionId)
    if (connection) {
      const activityTriggerDefaults = connection.activityTriggerDefaults.filter((key) => {
        const definition = contribution.descriptor.activities.find((activity) => activity.key === key)
        return definition?.scope === 'channel' && definition.triggerable
      })
      if (activityTriggerDefaults.length !== connection.activityTriggerDefaults.length) {
        this.ports.repository.updateConnectionActivityTriggerDefaults(connectionId, activityTriggerDefaults)
      }
    }
    for (const channel of this.ports.core.listChannelsByConnection(connectionId)) {
      const binding = this.ports.repository.getBinding(channel.id)
      if (!binding) continue
      const activityTriggerOverrides = Object.fromEntries(
        Object.entries(binding.activityTriggerOverrides).filter(([key]) => {
          const definition = contribution.descriptor.activities.find((activity) => activity.key === key)
          return (
            definition?.scope === 'channel' &&
            definition.triggerable &&
            definition.channelKinds?.includes(channel.kind) === true
          )
        }),
      )
      if (Object.keys(activityTriggerOverrides).length !== Object.keys(binding.activityTriggerOverrides).length) {
        this.ports.repository.replaceBinding({ ...binding, activityTriggerOverrides })
      }
    }
  }
  #adapterContext(connectionId: ConnectionId): AdapterConnectionHostContext {
    const rejectEvent = (message: string): never => {
      const current = this.#adapterDiagnostics.get(connectionId)
      this.#recordDiagnostic(connectionId, {
        status: current?.status ?? 'connected',
        message,
        credentialConfigured: current?.credentialConfigured ?? false,
        proactiveSend: current?.proactiveSend ?? false,
        details: { eventRejected: true },
      })
      this.#notifyConnectionChanges()
      throw new Error(message)
    }
    const resolveOwnedDescriptor = (adapterKey: string) => {
      const connection = this.ports.core.getConnection(connectionId)
      if (!connection || connection.adapterKey !== adapterKey) {
        return rejectEvent('Event does not belong to this connection.')
      }
      const descriptor = this.ports.adapters.get(connection.adapterKey)?.descriptor
      if (!descriptor) return rejectEvent('Adapter is not registered.')
      return descriptor
    }
    return {
      connectionId,
      ...(this.ports.logs === undefined
        ? {}
        : {
            logger: this.ports.logs.logger(
              {
                kind: 'connection',
                id: connectionId,
                name: this.ports.core.getConnection(connectionId)?.alias ?? '平台连接',
              },
              this.#logScope(connectionId),
            ),
          }),
      now: this.now,
      acceptChannelInbound: async (event) => {
        if (event.connectionId !== connectionId) return rejectEvent('Channel event belongs to another connection.')
        const adapterKey = this.ports.core.getConnection(connectionId)?.adapterKey
        if (adapterKey && this.#quiescingAdapterKeys.has(adapterKey)) {
          throw new Error('Adapter is quiescing; event rejected.')
        }
        const descriptor = resolveOwnedDescriptor(event.adapterKey)
        const channel = this.ports.core.getChannel(event.channelId)
        if (!channel || channel.connectionId !== connectionId) {
          return rejectEvent('Channel event belongs to another connection.')
        }
        if (event.activityKey !== undefined) {
          const activity = descriptor.activities.find((candidate) => candidate.key === event.activityKey)
          if (activity?.scope !== 'channel') return rejectEvent(`Undeclared channel activity: ${event.activityKey}`)
          if (activity.channelKinds?.includes(channel.kind) !== true) {
            return rejectEvent(`Activity ${event.activityKey} does not apply to this channel kind.`)
          }
        }
        this.#lastInboundByConnection.set(connectionId, {
          channelId: event.channelId,
          ...(event.platformMessageId === undefined ? {} : { platformMessageId: event.platformMessageId }),
          receivedAt: event.receivedAt,
        })
        return this.ports.channels.acceptChannelInbound(event)
      },
      acceptConnectionInbound: (event) => {
        if (event.connectionId !== connectionId)
          return rejectEvent('Connection activity belongs to another connection.')
        const descriptor = resolveOwnedDescriptor(event.adapterKey)
        const activity = descriptor.activities.find((candidate) => candidate.key === event.activityKey)
        if (activity?.scope !== 'connection') {
          return rejectEvent(`Undeclared connection activity: ${event.activityKey}`)
        }
        const commit = this.ports.core.appendConnectionInbound(event)
        if (commit.inserted) this.#notifyConnectionChanges(commit.event)
        return Promise.resolve({ connectionEventId: commit.event.id, inserted: commit.inserted })
      },
      channels: {
        ensure: (input) => {
          const previous = this.ports.core.getChannelByPlatformId(connectionId, input.platformChannelId)
          const channel = this.ports.core.ensureChannel({
            connectionId,
            platformChannelId: input.platformChannelId,
            kind: input.kind,
            ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
            observedAt: input.observedAt,
          })
          if (
            !previous ||
            previous.platformDisplayName !== channel.platformDisplayName ||
            previous.kind !== channel.kind
          )
            this.#notifyConnectionChanges()
          return Promise.resolve(channel.id)
        },
        updateDisplayName: (channelId, displayName) => {
          const channel = this.ports.core.getChannel(channelId)
          if (channel?.connectionId !== connectionId)
            throw new Error('Adapter cannot update another Connection channel.')
          if (channel.platformDisplayName === displayName.trim()) return Promise.resolve()
          this.ports.core.updateChannelDisplayName(channelId, displayName, 'platform')
          this.#notifyConnectionChanges()
          return Promise.resolve()
        },
        resolvePlatformChannelId: (channelId) => {
          const channel = this.ports.core.getChannel(channelId)
          return Promise.resolve(channel?.connectionId === connectionId ? channel.platformChannelId : undefined)
        },
        resolveKind: (channelId) => {
          const channel = this.ports.core.getChannel(channelId)
          return Promise.resolve(
            channel?.connectionId !== connectionId || channel.kind === 'internal' ? undefined : channel.kind,
          )
        },
      },
      identities: {
        ensure: (input) =>
          Promise.resolve(
            this.ports.core.ensurePlatformIdentity({
              connectionId,
              platformUserId: input.platformUserId,
              ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
              observedAt: input.observedAt,
            }).id,
          ),
      },
      members: {
        ensure: (input) =>
          Promise.resolve(
            this.ports.core.observeChannelMember({
              connectionId,
              channelId: input.channelId,
              platformUserId: input.platformUserId,
              ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
              observedAt: input.observedAt,
              ...(input.self === true ? { self: true } : {}),
            }).member.id,
          ),
        resolvePlatformUserId: (channelId, memberId) => {
          const platformUserId = this.ports.core.resolveChannelMemberIdentity(
            connectionId,
            channelId,
            memberId,
          )?.platformUserId
          return Promise.resolve(platformUserId === SELF_PLACEHOLDER_PLATFORM_USER_ID ? undefined : platformUserId)
        },
        isSelf: (channelId, memberId) =>
          Promise.resolve(
            this.ports.core.resolveChannelMemberIdentity(connectionId, channelId, memberId)?.self !== undefined,
          ),
      },
      account: {
        report: (input) => {
          this.ports.core.reportConnectionAccount({
            connectionId,
            platformUserId: input.platformUserId,
            ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
            observedAt: input.observedAt,
          })
          return Promise.resolve()
        },
      },
      messages: {
        resolvePlatformMessage: (channelId, platformMessageId) =>
          Promise.resolve(this.ports.core.resolvePlatformMessage(connectionId, channelId, platformMessageId)),
        resolvePlatformMessageId: (channelId, logicalMessageId) =>
          Promise.resolve(this.ports.core.resolveLogicalMessagePlatformId(connectionId, channelId, logicalMessageId)),
        resolveLogicalMessage: (channelId, logicalMessageId) =>
          Promise.resolve(this.ports.repository.resolveLogicalMessage(connectionId, channelId, logicalMessageId)),
      },
      assets: {
        importBytes: async (input) => {
          const prepared = await this.ports.assetService.prepare(input)
          return {
            assetId: prepared.asset.id,
            mediaType: prepared.asset.mediaType,
            byteSize: prepared.asset.byteSize,
          }
        },
        read: async ({ assetId, channelId }) => {
          if (!this.ports.repository.canAccessAsset(assetId, channelId, 'adapter')) {
            throw new Error('Adapter Asset is not authorized for this Channel.')
          }
          const asset = this.ports.repository.getAssetById(assetId)
          if (!asset) throw new Error('Adapter Asset is unavailable.')
          return {
            bytes: new Uint8Array(await readFile(this.ports.assetService.blobPath(asset))),
            mediaType: asset.mediaType,
            byteSize: asset.byteSize,
          }
        },
        fetchRemoteBytes: fetchAdapterRemoteBytes,
      },
      credentials: { resolve: (reference) => this.ports.credentials.resolve(reference) },
      state: {
        load: (key) => this.ports.repository.load(connectionId, key),
        save: (key, value) => this.ports.repository.save(connectionId, key, value, this.now()),
        clear: (key) => this.ports.repository.clear(connectionId, key),
      },
      diagnostics: {
        publish: (diagnostic) => {
          this.#recordDiagnostic(connectionId, {
            ...diagnostic,
            credentialConfigured:
              Object.keys(this.ports.core.getConnection(connectionId)?.credentialRefs ?? {}).length > 0,
            proactiveSend: this.#adapterRuntimes.get(connectionId)?.capabilities.outbound.proactiveSend ?? false,
          })
          this.#notifyConnectionChanges()
        },
      },
      transport: this.#adapterTransport,
    }
  }
  #logScope(connectionId: ConnectionId): HostLogScope {
    const connection = this.ports.core.getConnection(connectionId)
    const contribution = connection && this.ports.adapters.get(connection.adapterKey)
    const handle = this.#adapterHandles.find(
      (item) => item.contribution === contribution && item.owner.startsWith('extension:'),
    )
    const owner = handle && ExtensionIdSchema.safeParse(handle.owner.slice('extension:'.length))
    if (!owner?.success) return { connectionId }
    const installation = this.ports.repository.getHostInstallation(owner.data)
    return {
      connectionId,
      extensionId: owner.data,
      ...(installation ? { revisionId: installation.extensionRevisionId } : {}),
    }
  }
  #recordDiagnostic(connectionId: ConnectionId, diagnostic: AdapterConnectionDiagnostic): void {
    const previous = this.#adapterDiagnostics.get(connectionId)
    this.#adapterDiagnostics.set(connectionId, diagnostic)
    const connection = this.ports.core.getConnection(connectionId)
    const name =
      connection?.alias ||
      (connection && this.ports.adapters.get(connection.adapterKey)?.descriptor.displayName) ||
      '平台连接'
    const entry = this.#connectionLogs.observe(
      connectionId,
      name,
      this.#logScope(connectionId),
      diagnostic,
      previous,
      this.now(),
    )
    if (entry) this.ports.logs?.write(entry)
  }

  #notifyConnectionChanges(event?: ConnectionEventRecord): void {
    for (const listener of this.#connectionListeners) {
      try {
        listener(event)
      } catch {
        // A diagnostic observer cannot interrupt the owned Connection lifecycle.
      }
    }
  }
}

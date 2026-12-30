import { AccessSettings } from './access-settings.js'
import { LlmProviderRemovalResultUnknown } from './host-model-settings.js'
import {
  DshNxtHostUiSchema,
  DshPluginEntryIdSchema,
  DshPluginPackageIdSchema,
  HostApiContracts,
  HostUiPageInstanceIdSchema,
} from '@nekro-nxt/contracts'
import { hostUiPermissionDigest, scopeHostUiCss } from '@nekro-nxt/extension-runtime'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  createDshPluginExport,
  parseDshPluginTransfer,
  projectDshPlugins,
  readBinaryBody,
  readJsonBody,
  writeContractJson,
  writeDownload,
  writeError,
  writeJson,
  type HostRouteContext,
} from './host-route-support.js'

// DSH starts its per-namespace revisions at zero with each new settings service. Keep the conflict
// and the draft intact. Product-level conflicts (e.g. removal blockers) already explain the next step.
function settingsFailure(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  if ('code' in error && error.code === 'SETTINGS_CONFLICT' && 'actual' in error && 'expected' in error) {
    return error.actual === 0
      ? '页面中的配置版本已过期，服务可能已重启。请保留未保存的修改，刷新页面后核对配置再保存。'
      : '配置已更改。请保留未保存的修改，刷新页面后核对配置再保存。'
  }
  return error.message
}

export function registerSettingsRoutes({
  runtime,
  registerRoute,
  broadcast,
  broadcastExtensionsChanged,
}: HostRouteContext): () => void {
  // A sign-in advances in the background; the page re-reads the status when it changes.
  const unsubscribeSubscriptions = runtime.host.onSubscriptionsChanged(() =>
    broadcast({ event: 'snapshot-changed', data: { changed: true } }),
  )
  registerRoute({
    kind: 'prefix',
    path: '/api/llm/subscriptions',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const match = /^\/api\/llm\/subscriptions\/([^/]+)$/u.exec(url.pathname)
      if (match?.[1] === undefined) {
        writeError(res, 404, 'not-found', `Unknown route: ${req.method} ${url.pathname}`)
        return
      }
      const provider = decodeURIComponent(match[1])
      try {
        if (req.method === 'GET') {
          const params = HostApiContracts.llmSubscriptionStatus.parseParams({ provider })
          writeContractJson(
            res,
            200,
            HostApiContracts.llmSubscriptionStatus,
            await runtime.host.subscriptionStatus(params.provider),
          )
          return
        }
        if (req.method !== 'POST') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        const params = HostApiContracts.llmSubscriptionAction.parseParams({ provider })
        const input = HostApiContracts.llmSubscriptionAction.parseRequest(await readJsonBody(req))
        writeContractJson(
          res,
          200,
          HostApiContracts.llmSubscriptionAction,
          await runtime.host.subscriptionAction(params.provider, input),
        )
      } catch (error) {
        const code = error instanceof Error && 'code' in error && error.code === 'SETTINGS_CONFLICT' ? 409 : 400
        writeError(res, code, 'llm-subscription-failed', settingsFailure(error))
      }
    },
  })
  registerRoute({
    kind: 'exact',
    path: '/api/runtime/compatibility/retry',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        const input = HostApiContracts.retryRuntimeCompatibility.parseRequest(await readJsonBody(req))
        const result = await runtime.retryCompatibility(input)
        broadcast({ event: 'snapshot-changed', data: { changed: true } })
        writeContractJson(res, 200, HostApiContracts.retryRuntimeCompatibility, result)
      } catch (error) {
        writeError(
          res,
          400,
          'compatibility-retry-failed',
          error instanceof Error ? error.message : '兼容性检查未通过。',
        )
      }
    },
  })
  const dshPluginOperation = (
    operationId: string,
    kind: 'inspect' | 'install',
  ): {
    readonly progress: (
      phase: 'download' | 'dependencies' | 'build-scripts' | 'validation' | 'publish',
      message: string,
    ) => void
    readonly done: () => void
    readonly failed: (message: string) => void
  } => {
    let phase: 'download' | 'dependencies' | 'build-scripts' | 'validation' | 'publish' =
      kind === 'inspect' ? 'download' : 'publish'
    let message = kind === 'inspect' ? '正在检查插件。' : '正在安装插件。'
    const publish = (status: 'running' | 'done' | 'failed'): void =>
      broadcast({ event: 'dsh-plugin-operation', data: { operationId, kind, phase, status, message } })
    publish('running')
    return {
      progress: (nextPhase, nextMessage) => {
        phase = nextPhase
        message = nextMessage
        publish('running')
      },
      done: () => {
        message = kind === 'inspect' ? '检查完成。' : '插件已安装，尚未启用。'
        publish('done')
      },
      failed: (failure) => {
        message = failure
        publish('failed')
      },
    }
  }
  registerRoute({
    kind: 'exact',
    path: '/api/client-notifications',
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const rawCursor = url.searchParams.get('cursor')
        const boot = url.searchParams.get('boot')
        const rawWait = url.searchParams.get('wait')
        const rawEvents = url.searchParams.get('events')
        const params = HostApiContracts.listClientNotifications.parseParams({
          ...(rawCursor === null ? {} : { cursor: Number(rawCursor) }),
          ...(boot === null ? {} : { boot }),
          ...(rawWait === null ? {} : { wait: Number(rawWait) }),
          ...(rawEvents === null ? {} : { events: Number(rawEvents) }),
        })
        const closed = new AbortController()
        res.once('close', () => closed.abort())
        const feed = await runtime.notifications.waitClientNotifications({
          ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
          ...(params.boot === undefined ? {} : { boot: params.boot }),
          waitMs: (params.wait ?? 0) * 1_000,
          signal: closed.signal,
          withEvents: params.events === 1,
        })
        if (closed.signal.aborted) return
        writeContractJson(res, 200, HostApiContracts.listClientNotifications, feed)
      } catch (error) {
        writeError(res, 400, 'client-notifications-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/settings/notifications',
    handler: async (req, res) => {
      if (req.method !== 'PUT') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        const parsed = HostApiContracts.updateNotificationSettings.parseRequest(await readJsonBody(req))
        const settings = await runtime.notifications.updateSettings({
          ...(parsed.expectedRevision === undefined ? {} : { expectedRevision: parsed.expectedRevision }),
          system: parsed.system,
          bark: {
            enabled: parsed.bark.enabled,
            serverUrl: parsed.bark.serverUrl,
            ...(parsed.bark.deviceKey === undefined ? {} : { deviceKey: parsed.bark.deviceKey }),
            ...(parsed.bark.clearDeviceKey === undefined ? {} : { clearDeviceKey: parsed.bark.clearDeviceKey }),
          },
          ...(parsed.browserPush === undefined ? {} : { browserPush: parsed.browserPush }),
          ...(parsed.wecom === undefined
            ? {}
            : {
                wecom: {
                  enabled: parsed.wecom.enabled,
                  ...(parsed.wecom.webhookUrl === undefined ? {} : { webhookUrl: parsed.wecom.webhookUrl }),
                  ...(parsed.wecom.clearWebhookUrl === undefined
                    ? {}
                    : { clearWebhookUrl: parsed.wecom.clearWebhookUrl }),
                },
              }),
          ...(parsed.ntfy === undefined
            ? {}
            : {
                ntfy: {
                  enabled: parsed.ntfy.enabled,
                  serverUrl: parsed.ntfy.serverUrl,
                  ...(parsed.ntfy.topic === undefined ? {} : { topic: parsed.ntfy.topic }),
                  ...(parsed.ntfy.token === undefined ? {} : { token: parsed.ntfy.token }),
                  ...(parsed.ntfy.clearToken === undefined ? {} : { clearToken: parsed.ntfy.clearToken }),
                },
              }),
          events: parsed.events,
        })
        writeContractJson(res, 200, HostApiContracts.updateNotificationSettings, settings)
      } catch (error) {
        writeError(res, 400, 'notification-settings-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/settings/notifications/test',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        const parsed = HostApiContracts.testBarkNotification.parseRequest(await readJsonBody(req))
        await runtime.notifications.testBark({
          serverUrl: parsed.serverUrl,
          ...(parsed.deviceKey === undefined ? {} : { deviceKey: parsed.deviceKey }),
        })
        writeContractJson(res, 200, HostApiContracts.testBarkNotification, { sent: true })
      } catch (error) {
        writeError(res, 400, 'notification-test-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/settings/access',
    handler: async (req, res) => {
      const access = new AccessSettings(runtime.repository)
      try {
        if (req.method === 'GET') {
          const publicOrigin = access.publicOrigin()
          writeContractJson(
            res,
            200,
            HostApiContracts.getAccessSettings,
            publicOrigin === undefined ? {} : { publicOrigin },
          )
          return
        }
        if (req.method === 'PUT') {
          const parsed = HostApiContracts.updateAccessSettings.parseRequest(await readJsonBody(req))
          const publicOrigin = access.setPublicOrigin(parsed.publicOrigin ?? undefined)
          writeContractJson(
            res,
            200,
            HostApiContracts.updateAccessSettings,
            publicOrigin === undefined ? {} : { publicOrigin },
          )
          return
        }
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
      } catch (error) {
        writeError(res, 400, 'access-settings-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/settings/notifications/test-wecom',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        const parsed = HostApiContracts.testWecomNotification.parseRequest(await readJsonBody(req))
        await runtime.notifications.testWecom(parsed.webhookUrl === undefined ? {} : { webhookUrl: parsed.webhookUrl })
        writeContractJson(res, 200, HostApiContracts.testWecomNotification, { sent: true })
      } catch (error) {
        writeError(res, 400, 'notification-test-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/settings/notifications/test-ntfy',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        const parsed = HostApiContracts.testNtfyNotification.parseRequest(await readJsonBody(req))
        await runtime.notifications.testNtfy({
          serverUrl: parsed.serverUrl,
          ...(parsed.topic === undefined ? {} : { topic: parsed.topic }),
          ...(parsed.token === undefined ? {} : { token: parsed.token }),
        })
        writeContractJson(res, 200, HostApiContracts.testNtfyNotification, { sent: true })
      } catch (error) {
        writeError(res, 400, 'notification-test-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/settings/notifications/test-system',
    handler: (req, res) => {
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        HostApiContracts.testSystemNotification.parseRequest(undefined)
        runtime.notifications.publishSystemTest()
        writeContractJson(res, 200, HostApiContracts.testSystemNotification, { published: true })
      } catch (error) {
        writeError(res, 400, 'system-notification-test-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/dsh/plugins',
    handler: (req, res) => {
      if (req.method !== 'GET') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        HostApiContracts.dshPlugins.parseParams({})
        HostApiContracts.dshPlugins.parseRequest(undefined)
        writeContractJson(res, 200, HostApiContracts.dshPlugins, {
          plugins: projectDshPlugins(runtime),
        })
      } catch (error) {
        writeError(res, 500, 'dsh-plugins-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/dsh/settings',
    handler: (req, res) => {
      if (req.method !== 'GET') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        HostApiContracts.dshSettings.parseParams({})
        HostApiContracts.dshSettings.parseRequest(undefined)
        writeContractJson(res, 200, HostApiContracts.dshSettings, {
          namespaces: runtime.host.listDshSettings(),
        })
      } catch (error) {
        writeError(res, 500, 'dsh-settings-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/dsh/plugin-installs/inspect',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        const input = HostApiContracts.inspectDshPluginInstall.parseRequest(await readJsonBody(req))
        const operationId = input.operationId ?? randomUUID()
        const operation = dshPluginOperation(operationId, 'inspect')
        try {
          const inspection = await runtime.dshPluginInstaller.inspectRegistry(input.spec, operation.progress)
          operation.done()
          writeContractJson(res, 200, HostApiContracts.inspectDshPluginInstall, { ...inspection, operationId })
        } catch (error) {
          operation.failed(error instanceof Error ? error.message : String(error))
          throw error
        }
      } catch (error) {
        writeError(res, 400, 'dsh-plugin-inspect-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/dsh/plugin-installs/inspect-tarball',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        const requestedOperationId = req.headers['x-operation-id']
        const operationId =
          typeof requestedOperationId === 'string' && z.string().uuid().safeParse(requestedOperationId).success
            ? requestedOperationId
            : randomUUID()
        const operation = dshPluginOperation(operationId, 'inspect')
        const content = await readBinaryBody(req, 64 * 1024 * 1024)
        try {
          const isNxtArchive = content[0] === 0x50 && content[1] === 0x4b
          const imported = isNxtArchive ? parseDshPluginTransfer(content) : undefined
          const inspection = imported
            ? await runtime.dshPluginInstaller.inspectImportedTarball(
                imported.tarball,
                imported.expected,
                operation.progress,
              )
            : await runtime.dshPluginInstaller.inspectTarball(content, operation.progress)
          operation.done()
          writeJson(res, 200, HostApiContracts.inspectDshPluginInstall.parseResponse({ ...inspection, operationId }))
        } catch (error) {
          operation.failed(error instanceof Error ? error.message : String(error))
          throw error
        }
      } catch (error) {
        writeError(res, 400, 'dsh-plugin-inspect-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/dsh/plugin-installs',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        const input = HostApiContracts.commitDshPluginInstall.parseRequest(await readJsonBody(req))
        const operationId = input.operationId ?? randomUUID()
        const operation = dshPluginOperation(operationId, 'install')
        try {
          const installed = await runtime.dshPluginInstaller.commit(
            input.token,
            input.approvedBuilds,
            operation.progress,
          )
          operation.done()
          broadcast({ event: 'dsh-plugins-changed', data: { changed: true } })
          writeContractJson(res, 200, HostApiContracts.commitDshPluginInstall, {
            packageId: installed.id,
            operationId,
          })
        } catch (error) {
          operation.failed(error instanceof Error ? error.message : String(error))
          throw error
        }
      } catch (error) {
        writeError(res, 400, 'dsh-plugin-install-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'prefix',
    path: '/api/dsh/plugin-entries',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const hostUiClientMatch =
        /^\/api\/dsh\/plugin-entries\/([^/]+)\/host-ui\/client\/([a-f0-9]{64})\.(mjs|css)$/u.exec(url.pathname)
      if (hostUiClientMatch) {
        if (req.method !== 'GET') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        try {
          const entryId = DshPluginEntryIdSchema.parse(decodeURIComponent(hostUiClientMatch[1] ?? ''))
          const activation = runtime.repository
            .listDshPluginActivations(entryId)
            .find((candidate) => candidate.target === 'host')
          if (!activation) throw new Error('对应 DSH Host 入口未启用。')
          const client = await runtime.dshPluginInstaller.readHostUiClient(entryId)
          if (client.packageDigest !== hostUiClientMatch[2]) throw new Error('DSH page client digest is stale.')
          const css = hostUiClientMatch[3] === 'css'
          res.writeHead(200, {
            'content-type': css ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
            'cache-control': 'private, no-cache',
          })
          res.end(css ? scopeHostUiCss(client.css ?? '', client.packageDigest) : client.source)
        } catch (error) {
          writeError(res, 409, 'dsh-host-ui-client-unavailable', error instanceof Error ? error.message : String(error))
        }
        return
      }
      const hostUiAssetMatch = /^\/api\/dsh\/plugin-entries\/([^/]+)\/host-ui\/assets\/([a-f0-9]{64})\.svg$/u.exec(
        url.pathname,
      )
      if (hostUiAssetMatch) {
        if (req.method !== 'GET') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        try {
          const entryId = DshPluginEntryIdSchema.parse(decodeURIComponent(hostUiAssetMatch[1] ?? ''))
          const activation = runtime.repository
            .listDshPluginActivations(entryId)
            .find((candidate) => candidate.target === 'host')
          if (!activation) throw new Error('对应 DSH Host 入口未启用。')
          const source = await runtime.dshPluginInstaller.readHostUiSvg(entryId, hostUiAssetMatch[2] ?? '')
          res.writeHead(200, {
            'content-type': 'image/svg+xml; charset=utf-8',
            'cache-control': 'private, max-age=31536000, immutable',
          })
          res.end(source)
        } catch (error) {
          writeError(res, 409, 'dsh-host-ui-icon-unavailable', error instanceof Error ? error.message : String(error))
        }
        return
      }
      const activationMatch = /^\/api\/dsh\/plugin-entries\/([^/]+)\/activation$/u.exec(url.pathname)
      const configMatch = /^\/api\/dsh\/plugin-entries\/([^/]+)\/config\/inspect$/u.exec(url.pathname)
      const encodedEntryId = activationMatch?.[1] ?? configMatch?.[1]
      if (!encodedEntryId) {
        writeError(res, 404, 'not-found', `Unknown route: ${req.method} ${url.pathname}`)
        return
      }
      try {
        const entryId = DshPluginEntryIdSchema.parse(decodeURIComponent(encodedEntryId))
        if (configMatch) {
          if (req.method !== 'POST') {
            writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
            return
          }
          HostApiContracts.inspectDshPluginEntryConfig.parseRequest(undefined)
          writeContractJson(
            res,
            200,
            HostApiContracts.inspectDshPluginEntryConfig,
            await runtime.host.inspectInstalledDshPluginConfig(entryId),
          )
          return
        }
        if (req.method === 'PUT') {
          const input = HostApiContracts.activateDshPluginEntry.parseRequest(await readJsonBody(req))
          const entry = runtime.repository.getDshPluginEntry(entryId)
          const packageRecord = entry ? runtime.repository.getDshPluginPackage(entry.packageId) : undefined
          const manifest = packageRecord?.manifest
          const nekroNxt =
            typeof manifest === 'object' && manifest !== null && !Array.isArray(manifest)
              ? manifest['nekroNxt']
              : undefined
          const metadata = DshNxtHostUiSchema.safeParse(
            typeof nekroNxt === 'object' && nekroNxt !== null && !Array.isArray(nekroNxt)
              ? nekroNxt['hostUi']
              : undefined,
          )
          const permissionDigest = metadata.success ? hostUiPermissionDigest(metadata.data.permissions) : undefined
          if (metadata.success && metadata.data.entryKey === entry?.entryKey && input.target === 'host') {
            const grant = runtime.repository.getHostUiPermissionGrant(`dsh:${entryId}`)
            const approved =
              grant?.artifactDigest === packageRecord?.packageDigest && grant?.permissionDigest === permissionDigest
            if (!approved && input.permissionApproval?.permissionDigest !== permissionDigest) {
              throw new Error(`permission-approval-required:${permissionDigest}`)
            }
          }
          const activation = await runtime.host.activateInstalledDshPlugin({
            entryId,
            target: input.target,
            config: input.config,
            ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
            ...(input.target === 'host' &&
            metadata.success &&
            metadata.data.entryKey === entry?.entryKey &&
            packageRecord &&
            permissionDigest
              ? {
                  hostUi: {
                    grant: {
                      ownerKey: `dsh:${entryId}`,
                      artifactDigest: packageRecord.packageDigest,
                      permissionDigest,
                      declaration: metadata.data.permissions,
                      approvedAt: Date.now(),
                    },
                    artifactDigest: packageRecord.packageDigest,
                    pages: metadata.data.pages,
                    clientBuildKey: packageRecord.packageDigest,
                    now: Date.now(),
                    nextPageInstanceId: () =>
                      HostUiPageInstanceIdSchema.parse(`hup_${randomUUID().replaceAll('-', '')}`),
                  },
                }
              : {}),
          })
          broadcast({ event: 'dsh-plugins-changed', data: { changed: true } })
          broadcastExtensionsChanged()
          writeContractJson(res, 200, HostApiContracts.activateDshPluginEntry, {
            targetKey: activation.targetKey,
          })
          return
        }
        if (req.method === 'DELETE') {
          const input = HostApiContracts.deactivateDshPluginEntry.parseRequest(await readJsonBody(req))
          await runtime.host.assertInstalledDshPluginConversationsIndependent([entryId], '关闭')
          await runtime.host.disableInstalledDshPlugin(entryId, input.targetKey)
          broadcast({ event: 'dsh-plugins-changed', data: { changed: true } })
          broadcastExtensionsChanged()
          writeContractJson(res, 200, HostApiContracts.deactivateDshPluginEntry, { disabled: true })
          return
        }
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
      } catch (error) {
        writeError(res, 400, 'dsh-plugin-activation-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'prefix',
    path: '/api/dsh/plugin-installs',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const exportMatch = /^\/api\/dsh\/plugin-installs\/([^/]+)\/export$/u.exec(url.pathname)
      if (exportMatch) {
        if (req.method !== 'GET') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        try {
          const packageId = DshPluginPackageIdSchema.parse(decodeURIComponent(exportMatch[1] ?? ''))
          const exported = await createDshPluginExport(runtime, packageId)
          writeDownload(res, exported.filename, exported.body)
        } catch (error) {
          writeError(res, 400, 'dsh-plugin-export-failed', error instanceof Error ? error.message : String(error))
        }
        return
      }
      const imagesMatch = /^\/api\/dsh\/plugin-installs\/([^/]+)\/image-submission$/u.exec(url.pathname)
      if (imagesMatch) {
        if (req.method !== 'PUT') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        try {
          const packageId = DshPluginPackageIdSchema.parse(decodeURIComponent(imagesMatch[1] ?? ''))
          const input = HostApiContracts.setDshPluginImageSubmission.parseRequest(await readJsonBody(req))
          await runtime.host.setDshPluginImageSubmission(packageId, input.allowed)
          broadcast({ event: 'dsh-plugins-changed', data: { changed: true } })
          writeContractJson(res, 200, HostApiContracts.setDshPluginImageSubmission, { allowed: input.allowed })
        } catch (error) {
          writeError(res, 400, 'dsh-plugin-images-failed', error instanceof Error ? error.message : String(error))
        }
        return
      }
      const match = /^\/api\/dsh\/plugin-installs\/([^/]+)$/u.exec(url.pathname)
      if (!match?.[1]) {
        writeError(res, 404, 'not-found', `Unknown route: ${req.method} ${url.pathname}`)
        return
      }
      if (req.method !== 'DELETE') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        const packageId = DshPluginPackageIdSchema.parse(decodeURIComponent(match[1]))
        HostApiContracts.removeDshPluginPackage.parseRequest(undefined)
        await runtime.removeDshPluginPackage(packageId)
        broadcast({ event: 'dsh-plugins-changed', data: { changed: true } })
        writeContractJson(res, 200, HostApiContracts.removeDshPluginPackage, { removed: true })
      } catch (error) {
        writeError(res, 400, 'dsh-plugin-remove-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'prefix',
    path: '/api/dsh/settings',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const match = /^\/api\/dsh\/settings\/([^/]+)\/mutate$/u.exec(url.pathname)
      if (!match) {
        writeError(res, 404, 'not-found', `Unknown route: ${req.method} ${url.pathname}`)
        return
      }
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        const encodedNamespace = match[1]
        if (encodedNamespace === undefined) {
          writeError(res, 404, 'not-found', `Unknown route: ${req.method} ${url.pathname}`)
          return
        }
        const params = HostApiContracts.dshSettingsMutate.parseParams({
          namespace: decodeURIComponent(encodedNamespace),
        })
        const input = HostApiContracts.dshSettingsMutate.parseRequest(await readJsonBody(req))
        writeContractJson(
          res,
          200,
          HostApiContracts.dshSettingsMutate,
          await runtime.host.mutateDshSettings(params.namespace, input.expectedRevision, input.ops),
        )
      } catch (error) {
        const conflict = error instanceof Error && 'code' in error && error.code === 'SETTINGS_CONFLICT'
        writeError(
          res,
          conflict ? 409 : 400,
          conflict ? 'dsh-settings-conflict' : 'dsh-settings-rejected',
          settingsFailure(error),
        )
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/dsh/credentials/describe',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        HostApiContracts.dshCredentialsDescribe.parseParams({})
        const input = HostApiContracts.dshCredentialsDescribe.parseRequest(await readJsonBody(req))
        writeContractJson(res, 200, HostApiContracts.dshCredentialsDescribe, {
          credentials: await runtime.host.describeDshCredentials(input.refs),
        })
      } catch (error) {
        writeError(res, 400, 'dsh-credentials-rejected', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'prefix',
    path: '/api/dsh/credentials',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const match = /^\/api\/dsh\/credentials\/([^/]+)$/u.exec(url.pathname)
      if (!match) {
        writeError(res, 404, 'not-found', `Unknown route: ${req.method} ${url.pathname}`)
        return
      }
      try {
        const encodedRef = match[1]
        if (encodedRef === undefined) {
          writeError(res, 404, 'not-found', `Unknown route: ${req.method} ${url.pathname}`)
          return
        }
        const ref = decodeURIComponent(encodedRef)
        if (req.method === 'PUT') {
          const params = HostApiContracts.dshCredentialSet.parseParams({ ref })
          const input = HostApiContracts.dshCredentialSet.parseRequest(await readJsonBody(req))
          writeContractJson(
            res,
            200,
            HostApiContracts.dshCredentialSet,
            await runtime.host.setDshCredential(params.ref, input.value),
          )
          return
        }
        if (req.method === 'DELETE') {
          const params = HostApiContracts.dshCredentialUnset.parseParams({ ref })
          HostApiContracts.dshCredentialUnset.parseRequest(undefined)
          writeContractJson(
            res,
            200,
            HostApiContracts.dshCredentialUnset,
            await runtime.host.unsetDshCredential(params.ref),
          )
          return
        }
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
      } catch (error) {
        writeError(res, 400, 'dsh-credentials-rejected', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/llm/providers',
    handler: async (req, res) => {
      if (req.method !== 'GET') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        HostApiContracts.llmProviders.parseParams({})
        HostApiContracts.llmProviders.parseRequest(undefined)
        writeContractJson(res, 200, HostApiContracts.llmProviders, await runtime.host.getLlmProviderSettings())
      } catch (error) {
        writeError(res, 500, 'llm-settings-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/llm/discover-models',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        HostApiContracts.llmDiscoverModels.parseParams({})
        const parsed = HostApiContracts.llmDiscoverModels.parseRequest(await readJsonBody(req))
        writeContractJson(res, 200, HostApiContracts.llmDiscoverModels, {
          models: await runtime.host.discoverLlmProviderModels({
            ...(parsed.provider === undefined ? {} : { provider: parsed.provider }),
            ...(parsed.settingsNs === undefined ? {} : { settingsNs: parsed.settingsNs }),
            ...(parsed.baseURL === undefined ? {} : { baseURL: parsed.baseURL }),
            ...(parsed.api === undefined ? {} : { api: parsed.api }),
            ...(parsed.apiKey === undefined ? {} : { apiKey: parsed.apiKey }),
          }),
        })
      } catch (error) {
        writeError(res, 400, 'model-discovery-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'exact',
    path: '/api/llm/test-provider',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        HostApiContracts.llmTestProvider.parseParams({})
        const parsed = HostApiContracts.llmTestProvider.parseRequest(await readJsonBody(req))
        writeContractJson(
          res,
          200,
          HostApiContracts.llmTestProvider,
          await runtime.host.testLlmProvider({
            provider: parsed.provider,
            model: parsed.model,
            ...(parsed.settingsNs === undefined ? {} : { settingsNs: parsed.settingsNs }),
            ...(parsed.apiKey === undefined ? {} : { apiKey: parsed.apiKey }),
            ...(parsed.baseURL === undefined ? {} : { baseURL: parsed.baseURL }),
            ...(parsed.api === undefined ? {} : { api: parsed.api }),
            ...(parsed.models === undefined
              ? {}
              : {
                  models: parsed.models.map((entry) => ({
                    id: entry.id,
                    ...(entry.name === undefined ? {} : { name: entry.name }),
                    ...(entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }),
                    ...(entry.maxTokens === undefined ? {} : { maxTokens: entry.maxTokens }),
                    ...(entry.inputModalities === undefined ? {} : { inputModalities: entry.inputModalities }),
                  })),
                }),
          }),
        )
      } catch (error) {
        writeError(res, 400, 'llm-provider-test-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'prefix',
    path: '/api/llm/providers',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const match = /^\/api\/llm\/providers\/([^/]+)(\/removal-impact|\/restore-models)?$/.exec(url.pathname)
      if (!match) {
        writeError(res, 404, 'not-found', `Unknown route: ${req.method} ${url.pathname}`)
        return
      }
      const restoreModels = match[2] === '/restore-models'
      const removalImpact = match[2] === '/removal-impact'
      if (
        removalImpact
          ? req.method !== 'GET'
          : restoreModels
            ? req.method !== 'POST'
            : req.method !== 'POST' && req.method !== 'DELETE'
      ) {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      try {
        const encodedProvider = match[1]
        if (encodedProvider === undefined) {
          writeError(res, 404, 'not-found', `Unknown route: ${req.method} ${url.pathname}`)
          return
        }
        if (restoreModels) {
          const params = HostApiContracts.llmRestoreProviderModels.parseParams({
            provider: decodeURIComponent(encodedProvider),
          })
          const input = HostApiContracts.llmRestoreProviderModels.parseRequest(await readJsonBody(req))
          writeContractJson(
            res,
            200,
            HostApiContracts.llmRestoreProviderModels,
            await runtime.host.restoreLlmProviderModels(params.provider, input.expectedRevision),
          )
          return
        }
        if (removalImpact) {
          const params = HostApiContracts.llmProviderRemovalImpact.parseParams({
            provider: decodeURIComponent(encodedProvider),
          })
          writeContractJson(
            res,
            200,
            HostApiContracts.llmProviderRemovalImpact,
            await runtime.host.getLlmProviderRemovalImpact(params.provider),
          )
          return
        }
        if (req.method === 'DELETE') {
          const params = HostApiContracts.llmRemoveProvider.parseParams({
            provider: decodeURIComponent(encodedProvider),
          })
          const input = HostApiContracts.llmRemoveProvider.parseRequest(await readJsonBody(req))
          writeContractJson(
            res,
            200,
            HostApiContracts.llmRemoveProvider,
            await runtime.host.removeLlmProvider(params.provider, input.expectedRevision),
          )
          return
        }
        const params = HostApiContracts.llmSaveProvider.parseParams({ provider: decodeURIComponent(encodedProvider) })
        const parsed = HostApiContracts.llmSaveProvider.parseRequest(await readJsonBody(req))
        writeContractJson(
          res,
          200,
          HostApiContracts.llmSaveProvider,
          await runtime.host.saveLlmProvider({
            provider: params.provider,
            expectedRevision: parsed.expectedRevision,
            ...(parsed.apiKey === undefined ? {} : { apiKey: parsed.apiKey }),
            ...(parsed.displayName === undefined ? {} : { displayName: parsed.displayName }),
            ...(parsed.baseURL === undefined ? {} : { baseURL: parsed.baseURL }),
            ...(parsed.api === undefined ? {} : { api: parsed.api }),
            ...(parsed.models === undefined
              ? {}
              : {
                  models: parsed.models.map((model) => ({
                    id: model.id,
                    ...(model.name === undefined ? {} : { name: model.name }),
                    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
                    ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
                    ...(model.inputModalities === undefined ? {} : { inputModalities: model.inputModalities }),
                    ...(model.reasoningEfforts === undefined ? {} : { reasoningEfforts: model.reasoningEfforts }),
                    ...(model.reasoningEffortValues === undefined
                      ? {}
                      : { reasoningEffortValues: model.reasoningEffortValues }),
                  })),
                }),
          }),
        )
      } catch (error) {
        const code =
          error instanceof LlmProviderRemovalResultUnknown
            ? 503
            : error instanceof Error && 'code' in error && error.code === 'SETTINGS_CONFLICT'
              ? 409
              : 400
        writeError(res, code, 'llm-provider-mutation-failed', settingsFailure(error))
      }
    },
  })
  return unsubscribeSubscriptions
}

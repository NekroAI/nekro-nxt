import { validateComposerAssets } from './channel-composer-assets.js'
import {
  AgentIdSchema,
  AssetIdSchema,
  ChannelIdSchema,
  ConnectionIdSchema,
  ExtensionIdSchema,
  ExtensionRevisionIdSchema,
  HostApiContracts,
  HostPageContributionSchema,
  JsonValueSchema,
  configSecretKeys,
  type AgentId,
  type HostUiPermission,
} from '@nekro-nxt/contracts'
import {
  extensionIconContentType,
  manifestAdapter,
  resourceContent,
  scopeHostUiCss,
  validateExtensionIcon,
  validateHostUiSvg,
  type ExtensionCaller,
} from '@nekro-nxt/extension-runtime'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { DEEPSEEK_HARNESS_VERSION } from './dsh-version.js'
import {
  assertAuxiliaryImageModel,
  assertReasoningEffort,
  assertCompactionPolicy,
  assertSubConversationModels,
  assertFallbackModels,
  buildSnapshotMessage,
  createExtensionRevisionExport,
  HOST_UI_PRODUCT_MUTATIONS,
  projectDshPlugins,
  readBinaryBody,
  readJsonBody,
  settleWithin,
  writeContractJson,
  writeDownload,
  writeError,
  writeJson,
  type HostRouteContext,
} from './host-route-support.js'
import { clientCapabilities, knownAccountGrants } from './host-routes-linked-accounts.js'
import { performHostUiNetworkRequest } from './host-ui-network.js'
import { activationManifest } from './host-queries.js'
import { handleGovernanceExtensionRoute } from './host-routes-governance.js'
import { maskExtensionSecrets } from './extension-secret-config.js'
import { ACTIVATION_RESPONSE_GRACE_MS } from './host-routes-workspace.js'
import { parseFallbackModels, parseSubConversationModelPolicy } from '@nekro-nxt/core'

/**
 * Resolves and checks where a panel call comes from (扩展形态统一 §5): agent panels need the agent to have the extension
 * enabled; channel panels need the channel's responding agent to have it enabled, or the channel to belong to the
 * extension's own adapter; connection panels need the extension's adapter; extension panels need this extension.
 */
const resolvePanelCaller = (
  runtime: HostRouteContext['runtime'],
  extensionId: z.output<typeof ExtensionIdSchema>,
  revisionId: z.output<typeof ExtensionRevisionIdSchema>,
  anchor: { readonly kind: 'agent' | 'channel' | 'extension' | 'connection'; readonly id: string },
  requestedAgentId: AgentId | undefined,
): ExtensionCaller => {
  const attached = (agentId: AgentId) => runtime.repository.getActivation(agentId, extensionId) !== undefined
  const adapterKey = (() => {
    const manifest = activationManifest(runtime, revisionId)
    return manifest === undefined ? undefined : manifestAdapter(manifest)?.key
  })()
  switch (anchor.kind) {
    case 'agent': {
      const agentId = AgentIdSchema.parse(anchor.id)
      if (!attached(agentId)) throw new Error('这个扩展没有启用给该智能体。')
      return { surface: 'panel', anchor, agentId }
    }
    case 'channel': {
      const channel = runtime.repository.getChannel(ChannelIdSchema.parse(anchor.id))
      if (!channel) throw new Error('频道不存在。')
      const agentId = runtime.repository.getBinding(channel.id)?.agentId
      if (requestedAgentId !== undefined && requestedAgentId !== agentId)
        throw new Error('这个频道不归这个智能体回复。')
      const ownAdapter =
        adapterKey !== undefined && runtime.repository.getConnection(channel.connectionId)?.adapterKey === adapterKey
      const agentAttached = agentId !== undefined && attached(agentId)
      if (!agentAttached && !ownAdapter) throw new Error('这个扩展在该频道没有启用。')
      return {
        surface: 'panel',
        anchor,
        channelId: channel.id,
        connectionId: channel.connectionId,
        ...(agentAttached ? { agentId } : {}),
      }
    }
    case 'connection': {
      if (adapterKey === undefined) throw new Error('这个扩展没有适配器，不能提供连接面板。')
      // While adding an account there is no connection yet; the setup panel is anchored on the adapter key.
      if (anchor.id === adapterKey) return { surface: 'panel', anchor }
      const parsed = ConnectionIdSchema.safeParse(anchor.id)
      const connection = parsed.success ? runtime.repository.getConnection(parsed.data) : undefined
      if (connection?.adapterKey !== adapterKey) throw new Error('这个连接不属于该扩展的适配器。')
      return { surface: 'panel', anchor, connectionId: connection.id }
    }
    case 'extension':
      if (anchor.id !== extensionId) throw new Error('A panel can only call its own extension.')
      return { surface: 'panel', anchor }
  }
}
export function registerExtensionsRoutes({
  runtime,
  registerRoute,
  broadcast,
  broadcastExtensionsChanged,
  extensionImports,
}: HostRouteContext): () => void {
  const pendingHostUiCredentials = new Map<
    string,
    {
      readonly ownerKey: string
      readonly adapterKey: string
      readonly credentials: Readonly<Record<string, string>>
      readonly expiresAt: number
    }
  >()
  const pruneExpiredHostUiCredentials = (now = Date.now()): void => {
    for (const [token, pending] of pendingHostUiCredentials) {
      if (pending.expiresAt <= now) pendingHostUiCredentials.delete(token)
    }
  }
  registerRoute({
    kind: 'prefix',
    path: '/api/host-ui',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname === '/api/host-ui/page-preferences') {
        if (req.method !== 'PUT') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        try {
          const input = HostApiContracts.updateHostUiPagePreferences.parseRequest(await readJsonBody(req))
          const revision = runtime.updateHostUiPagePreferences(input)
          writeContractJson(res, 200, HostApiContracts.updateHostUiPagePreferences, { revision })
          broadcastExtensionsChanged()
        } catch (error) {
          writeError(res, 409, 'host-ui-preference-conflict', error instanceof Error ? error.message : String(error))
        }
        return
      }
      const pageMatch = /^\/api\/host-ui\/pages\/([^/]+)\/(call|diagnostic)$/u.exec(url.pathname)
      if (!pageMatch) {
        writeError(res, 404, 'not-found', `Unknown route: ${req.method} ${url.pathname}`)
        return
      }
      const page = runtime.repository
        .listHostUiPageEntries()
        .find(({ pageInstanceId }) => pageInstanceId === decodeURIComponent(pageMatch[1] ?? ''))
      if (!page) {
        writeError(res, 404, 'host-ui-page-missing', '页面入口不存在或已撤销。')
        return
      }
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      if (pageMatch[2] === 'call') {
        try {
          HostApiContracts.callHostUiPage.parseParams({ pageInstanceId: page.pageInstanceId })
          const input = HostApiContracts.callHostUiPage.parseRequest(await readJsonBody(req))
          const ownerKey =
            page.owner.kind === 'extension' ? `extension:${page.owner.extensionId}` : `dsh:${page.owner.entryId}`
          const grant = runtime.repository.getHostUiPermissionGrant(ownerKey)
          const artifactDigest =
            page.owner.kind === 'extension'
              ? runtime.repository.getExtensionRevision(page.owner.revisionId)?.payloadDigest
              : page.owner.artifactDigest
          if (!grant || grant.artifactDigest !== artifactDigest) throw new Error('页面的权限批准已过期，请重新批准。')
          const permissionByMethod: ReadonlyMap<string, HostUiPermission> = new Map([
            ['agents.list', 'agents.read'],
            ['agents.create', 'agents.manage'],
            ['agents.revise', 'agents.manage'],
            ['agents.capabilities', 'agents.manage'],
            ['channels.list', 'channels.read'],
            ['channels.create', 'channels.manage'],
            ['channels.rename', 'channels.manage'],
            ['channels.bind', 'channels.manage'],
            ['channels.unbind', 'channels.manage'],
            ['connections.list', 'connections.read'],
            ['connections.create', 'connections.manage'],
            ['connections.rename', 'connections.manage'],
            ['connections.test', 'connections.manage'],
            ['credentials.write', 'credentials.write'],
            ['extensions.list', 'extensions.read'],
            ['dsh-plugins.list', 'dsh-plugins.read'],
            ['runtime.list', 'runtime.read'],
            ['messages.list', 'messages.read'],
            ['messages.send', 'messages.send'],
            ['assets.get', 'assets.read'],
            ['notifications.publish', 'notifications.publish'],
            ['network.request', 'network.request'],
          ])
          const topicPermission: ReadonlyMap<string, HostUiPermission> = new Map([
            ['agents', 'agents.read'],
            ['channels', 'channels.read'],
            ['connections', 'connections.read'],
            ['extensions', 'extensions.read'],
            ['dsh-plugins', 'dsh-plugins.read'],
            ['runtime', 'runtime.read'],
            ['messages', 'messages.read'],
          ])
          const eventRequest =
            input.method === 'events.subscribe'
              ? z
                  .object({
                    topic: z.enum([
                      'agents',
                      'channels',
                      'connections',
                      'extensions',
                      'dsh-plugins',
                      'runtime',
                      'messages',
                    ]),
                  })
                  .strict()
                  .parse(input.input)
              : undefined
          const requiredPermission =
            eventRequest === undefined ? permissionByMethod.get(input.method) : topicPermission.get(eventRequest.topic)
          let value
          if (requiredPermission) {
            if (!grant?.declaration.permissions.includes(requiredPermission)) {
              throw new Error(`页面未获得 ${requiredPermission} 权限。`)
            }
            if (input.method === 'agents.list') {
              value = runtime.core.listAgents().map((agent) => ({
                id: agent.definition.id,
                displayName: agent.revision.displayName,
                currentRevisionId: agent.revision.id,
              }))
            } else if (input.method === 'agents.create') {
              const parsed = HostApiContracts.createAgent.parseRequest(input.input)
              const capabilities =
                (parsed.capabilities && {
                  ...parsed.capabilities,
                  commandAccounts: knownAccountGrants(runtime, parsed.capabilities.commandAccounts),
                }) ??
                ({
                  subagents: true,
                  fileTools: false,
                  webSearch: (await runtime.host.getWebSearchCapabilityStatus()).available,
                  dynamicCreation: false,
                  developmentShell: false,
                  unrestrictedFileAccess: false,
                  scheduledTasks: true,
                  codeRun: false,
                } as const)
              await assertAuxiliaryImageModel(runtime, parsed.imagePolicy)
              await assertReasoningEffort(runtime, parsed.model)
              await assertCompactionPolicy(runtime, parsed.compaction)
              await assertSubConversationModels(runtime, parsed.subConversationModels)
              await assertFallbackModels(runtime, parsed.model, parsed.fallbackModels)
              const entity = await runtime.createAgentWithInternalChannel({
                displayName: parsed.displayName,
                persona: parsed.persona,
                ...(parsed.personaDocument === undefined ? {} : { personaDocument: parsed.personaDocument }),
                model: parsed.model,
                capabilities,
                ...(parsed.imagePolicy === undefined ? {} : { imagePolicy: parsed.imagePolicy }),
                ...(parsed.dynamicClientApprovalPolicy === undefined
                  ? {}
                  : { dynamicClientApprovalPolicy: parsed.dynamicClientApprovalPolicy }),
                ...(parsed.compaction === undefined ? {} : { compaction: parsed.compaction }),
                ...(parsed.subConversationModels === undefined
                  ? {}
                  : { subConversationModels: parseSubConversationModelPolicy(parsed.subConversationModels) }),
                ...(parsed.fallbackModels === undefined
                  ? {}
                  : { fallbackModels: parseFallbackModels(parsed.fallbackModels) }),
                ...(parsed.aliases === undefined ? {} : { aliases: parsed.aliases }),
              })
              value = { agentId: entity.agentId, channelId: entity.channelId, connectionId: entity.connectionId }
            } else if (input.method === 'agents.revise') {
              const request = z.object({ agentId: AgentIdSchema, revision: z.unknown() }).strict().parse(input.input)
              const parsed = HostApiContracts.reviseAgent.parseRequest(request.revision)
              const current = runtime.repository.getAgent(request.agentId)
              if (!current || current.revision.id !== parsed.expectedCurrentRevisionId) {
                throw new Error('智能体配置刚被修改，请刷新后重试。')
              }
              await assertAuxiliaryImageModel(runtime, parsed.imagePolicy)
              await assertReasoningEffort(runtime, parsed.model)
              await assertCompactionPolicy(runtime, parsed.compaction)
              await assertSubConversationModels(runtime, parsed.subConversationModels)
              await assertFallbackModels(runtime, parsed.model, parsed.fallbackModels)
              const updated = runtime.core.reviseAgent(request.agentId, current.revision.id, {
                displayName: parsed.displayName,
                persona: parsed.persona,
                ...(parsed.personaDocument === undefined ? {} : { personaDocument: parsed.personaDocument }),
                model: parsed.model,
                capabilities: current.revision.capabilities,
                imagePolicy: parsed.imagePolicy ?? current.revision.imagePolicy,
                dynamicClientApprovalPolicy:
                  parsed.dynamicClientApprovalPolicy ?? current.revision.dynamicClientApprovalPolicy,
                ...(parsed.compaction === undefined ? {} : { compaction: parsed.compaction }),
                ...(parsed.subConversationModels === undefined
                  ? {}
                  : { subConversationModels: parseSubConversationModelPolicy(parsed.subConversationModels) }),
                ...(parsed.fallbackModels === undefined
                  ? {}
                  : { fallbackModels: parseFallbackModels(parsed.fallbackModels) }),
                ...(parsed.aliases === undefined ? {} : { aliases: parsed.aliases }),
              })
              value = { currentRevisionId: updated.revision.id }
            } else if (input.method === 'agents.capabilities') {
              const request = z
                .object({ agentId: AgentIdSchema, capabilities: z.unknown() })
                .strict()
                .parse(input.input)
              const parsed = HostApiContracts.updateAgentCapabilities.parseRequest(request.capabilities)
              const current = runtime.repository.getAgent(request.agentId)
              if (!current) throw new Error('智能体不存在。')
              const capabilities = {
                ...current.revision.capabilities,
                ...(parsed.subagents === undefined ? {} : { subagents: parsed.subagents }),
                ...(parsed.fileTools === undefined ? {} : { fileTools: parsed.fileTools }),
                ...(parsed.webSearch === undefined ? {} : { webSearch: parsed.webSearch }),
                ...(parsed.dynamicCreation === undefined ? {} : { dynamicCreation: parsed.dynamicCreation }),
                ...(parsed.developmentShell === undefined ? {} : { developmentShell: parsed.developmentShell }),
                ...(parsed.unrestrictedFileAccess === undefined
                  ? {}
                  : { unrestrictedFileAccess: parsed.unrestrictedFileAccess }),
                ...(parsed.scheduledTasks === undefined ? {} : { scheduledTasks: parsed.scheduledTasks }),
                ...(parsed.communityFeedbackAuto === undefined
                  ? {}
                  : { communityFeedbackAuto: parsed.communityFeedbackAuto }),
                ...(parsed.codeRun === undefined ? {} : { codeRun: parsed.codeRun }),
                ...(parsed.commandNetwork === undefined ? {} : { commandNetwork: parsed.commandNetwork }),
                ...(parsed.acpHostTools === undefined ? {} : { acpHostTools: parsed.acpHostTools }),
                ...(parsed.voiceTranscription === undefined ? {} : { voiceTranscription: parsed.voiceTranscription }),
                ...(parsed.communityDocs === undefined ? {} : { communityDocs: parsed.communityDocs }),
                ...(parsed.extensionAutonomy === undefined ? {} : { extensionAutonomy: parsed.extensionAutonomy }),
                ...(parsed.extensionRequesters === undefined
                  ? {}
                  : { extensionRequesters: parsed.extensionRequesters }),
                ...(parsed.extensionConfigRequesters === undefined
                  ? {}
                  : { extensionConfigRequesters: parsed.extensionConfigRequesters }),
                ...(parsed.commandAccounts === undefined
                  ? {}
                  : { commandAccounts: knownAccountGrants(runtime, parsed.commandAccounts) }),
              }
              const updated = runtime.core.reviseAgent(request.agentId, current.revision.id, {
                displayName: current.revision.displayName,
                persona: current.revision.persona,
                personaDocument: current.revision.personaDocument,
                model: current.revision.model,
                capabilities,
                imagePolicy: current.revision.imagePolicy,
                dynamicClientApprovalPolicy: current.revision.dynamicClientApprovalPolicy,
              })
              value = {
                currentRevisionId: updated.revision.id,
                capabilities: clientCapabilities(runtime, updated.revision.capabilities),
              }
            } else if (input.method === 'connections.list') {
              value = runtime.core.listConnections().map((connection) => ({
                id: connection.id,
                adapterKey: connection.adapterKey,
                ...(connection.alias === undefined ? {} : { alias: connection.alias }),
              }))
            } else if (input.method === 'credentials.write') {
              pruneExpiredHostUiCredentials()
              const request = z
                .object({
                  adapterKey: z.string().trim().min(1).max(120),
                  values: z.record(
                    z.string(),
                    z
                      .string()
                      .min(1)
                      .max(16 * 1024),
                  ),
                })
                .strict()
                .parse(input.input)
              const descriptor = runtime.adapters.get(request.adapterKey)?.descriptor
              if (descriptor?.provisioning !== 'user-created')
                throw new Error('This adapter does not create user connections.')
              const secretKeys = new Set(configSecretKeys(descriptor.configSchema))
              for (const key of Object.keys(request.values)) {
                if (!secretKeys.has(key)) {
                  throw new Error(`连接凭据包含未知字段：${key}`)
                }
              }
              const token = randomUUID()
              pendingHostUiCredentials.set(token, {
                ownerKey,
                adapterKey: request.adapterKey,
                credentials: request.values,
                expiresAt: Date.now() + 5 * 60_000,
              })
              value = { token, fields: Object.keys(request.values) }
            } else if (input.method === 'connections.create') {
              pruneExpiredHostUiCredentials()
              const request = z
                .object({
                  adapterKey: z.string().trim().min(1).max(120),
                  alias: z.string().trim().max(80).optional(),
                  configuration: z.record(z.string(), JsonValueSchema).default({}),
                  credentialToken: z.string().uuid().optional(),
                })
                .strict()
                .parse(input.input)
              const pending = request.credentialToken
                ? pendingHostUiCredentials.get(request.credentialToken)
                : undefined
              if (request.credentialToken && !pending)
                throw new Error('Credential submission is missing or already used.')
              if (
                pending &&
                (pending.ownerKey !== ownerKey ||
                  pending.adapterKey !== request.adapterKey ||
                  pending.expiresAt < Date.now())
              ) {
                pendingHostUiCredentials.delete(request.credentialToken!)
                throw new Error('登录信息已过期，请重新提交。')
              }
              const connection = await runtime.createConnection({
                adapterKey: request.adapterKey,
                ...(request.alias === undefined ? {} : { alias: request.alias }),
                configuration: request.configuration,
                credentials: pending?.credentials ?? {},
              })
              if (request.credentialToken) pendingHostUiCredentials.delete(request.credentialToken)
              value = { connectionId: connection.id, adapterKey: connection.adapterKey }
            } else if (input.method === 'connections.rename') {
              const request = z
                .object({ connectionId: ConnectionIdSchema, alias: z.string().trim().max(80).optional() })
                .strict()
                .parse(input.input)
              const connection = runtime.updateConnectionAlias(request.connectionId, request.alias)
              value = {
                connectionId: connection.id,
                ...(connection.alias === undefined ? {} : { alias: connection.alias }),
              }
            } else if (input.method === 'connections.test') {
              const request = z
                .object({
                  connectionId: ConnectionIdSchema,
                  direction: z.enum(['send', 'receive']),
                  channelId: ChannelIdSchema.optional(),
                })
                .strict()
                .parse(input.input)
              value = await runtime.testConnection(request.connectionId, request.direction, request.channelId)
            } else if (input.method === 'channels.list') {
              value = runtime.core.listConnections().flatMap((connection) =>
                runtime.core.listChannelsByConnection(connection.id).map((channel) => ({
                  id: channel.id,
                  connectionId: connection.id,
                  kind: channel.kind,
                  ...(channel.displayName === undefined ? {} : { displayName: channel.displayName }),
                })),
              )
            } else if (input.method === 'channels.create') {
              const parsed = HostApiContracts.createInternalChannel.parseRequest(input.input)
              const channel = runtime.core.createChannel({
                connectionId: runtime.internalConnectionId,
                platformChannelId: `host-ui-${randomUUID()}`,
                kind: 'internal',
                displayName: parsed.displayName,
              })
              value = { channelId: channel.id, connectionId: channel.connectionId }
            } else if (input.method === 'channels.rename') {
              const request = z
                .object({ channelId: ChannelIdSchema, displayName: z.string() })
                .strict()
                .parse(input.input)
              const parsed = HostApiContracts.renameChannel.parseRequest({ displayName: request.displayName })
              const channel = runtime.core.updateChannelDisplayName(request.channelId, parsed.displayName)
              value = { channelId: channel.id, displayName: channel.displayName }
            } else if (input.method === 'channels.bind') {
              const parsed = HostApiContracts.createBinding.parseRequest(input.input)
              value = await runtime.channels.replaceBinding({
                channelId: parsed.channelId,
                agentId: parsed.agentId,
                triggerPolicy: parsed.triggerPolicy,
                ...(parsed.processingFeedback === undefined ? {} : { processingFeedback: parsed.processingFeedback }),
                ...(parsed.localAgentMessages === undefined ? {} : { localAgentMessages: parsed.localAgentMessages }),
                ...(parsed.activityTriggerOverrides === undefined
                  ? {}
                  : { activityTriggerOverrides: parsed.activityTriggerOverrides }),
                ...(parsed.responseTiming === undefined ? {} : { responseTiming: parsed.responseTiming }),
              })
            } else if (input.method === 'channels.unbind') {
              const request = z.object({ channelId: ChannelIdSchema }).strict().parse(input.input)
              await runtime.channels.clearBinding(request.channelId)
              value = { channelId: request.channelId, cleared: true }
            } else if (input.method === 'extensions.list') {
              value = runtime.repository.listExtensions().map((extension) => ({
                id: extension.id,
                provides: extension.provides,
                displayName: extension.displayName,
                description: extension.description,
              }))
            } else if (input.method === 'dsh-plugins.list') {
              value = projectDshPlugins(runtime)
            } else if (input.method === 'runtime.list') {
              value = runtime.repository.listRecoverableEpisodes().map((episode) => ({
                id: episode.id,
                agentId: episode.agentId,
                channelId: episode.channelId,
                status: episode.status,
              }))
            } else if (input.method === 'messages.list') {
              const request = z
                .object({ channelId: ChannelIdSchema, limit: z.number().int().min(1).max(100).default(50) })
                .strict()
                .parse(input.input)
              value = buildSnapshotMessage(runtime, request.channelId, { limit: request.limit })
            } else if (input.method === 'messages.send') {
              const request = z.object({ channelId: ChannelIdSchema, message: z.unknown() }).strict().parse(input.input)
              const message = HostApiContracts.sendChannelMessage.parseRequest(request.message)
              validateComposerAssets(runtime, request.channelId, message.parts)
              const channel = runtime.repository.getChannel(request.channelId)
              if (!channel) throw new Error('频道不存在。')
              if (channel.kind === 'internal') {
                value = await runtime.internalChannel.postMessage({
                  channelId: request.channelId,
                  clientEventId: message.clientEventId ?? `host-ui-${Date.now()}`,
                  parts: message.parts,
                  ...(message.senderMemberId === undefined ? {} : { senderMemberId: message.senderMemberId }),
                })
              } else {
                if (!runtime.repository.getBinding(request.channelId)) throw new Error('频道尚未绑定智能体。')
                const connection = runtime.repository.getConnection(channel.connectionId)
                if (!connection || runtime.connectionCapabilities(connection.id)?.outbound.proactiveSend !== true) {
                  throw new Error('这个连接不允许主动发言。')
                }
                await runtime.channels.sendAdminConsoleMessage({
                  channelId: request.channelId,
                  parts: message.parts,
                  ...(message.clientEventId === undefined ? {} : { clientRequestId: message.clientEventId }),
                })
                value = { inserted: true }
              }
            } else if (input.method === 'assets.get') {
              const request = z
                .object({ channelId: ChannelIdSchema, assetId: AssetIdSchema })
                .strict()
                .parse(input.input)
              if (!runtime.repository.canAccessAsset(request.assetId, request.channelId)) {
                throw new Error('当前频道无法访问该资源。')
              }
              const asset = runtime.repository.getAssetById(request.assetId)
              if (!asset) throw new Error('资源不存在。')
              value = {
                assetId: asset.id,
                mediaType: asset.mediaType,
                byteSize: asset.byteSize,
                url: `/api/channels/${encodeURIComponent(request.channelId)}/assets/${encodeURIComponent(request.assetId)}`,
              }
            } else if (input.method === 'notifications.publish') {
              const request = z
                .object({ title: z.string(), body: z.string(), route: z.string().optional() })
                .strict()
                .parse(input.input)
              void runtime.notifications
                .publishExtensionNotification({
                  owner: ownerKey,
                  sourceName: page.title,
                  title: request.title,
                  body: request.body,
                  ...(request.route === undefined ? {} : { route: request.route }),
                })
                .catch((error: unknown) => {
                  console.warn('[nekro-nxt] 扩展通知发送失败：', error instanceof Error ? error.message : error)
                })
              value = { published: true }
            } else if (input.method === 'network.request') {
              value = await performHostUiNetworkRequest(input.input, grant.declaration.networkOrigins)
            } else {
              value = { subscribed: true, topic: eventRequest?.topic }
            }
            value = JsonValueSchema.parse(JSON.parse(JSON.stringify(value)))
          } else if (input.method === 'state.get' || input.method === 'state.set' || input.method === 'state.delete') {
            const settingKey = `host-ui-state:${createHash('sha256').update(ownerKey).digest('hex')}`
            const current = runtime.repository.getSystemSetting(settingKey)
            const document = z.record(z.string(), JsonValueSchema).parse(current?.value ?? {})
            if (input.method === 'state.get') {
              const request = z
                .object({ key: z.string().trim().min(1).max(120) })
                .strict()
                .parse(input.input)
              value = { revision: current?.revision ?? 0, value: document[request.key] ?? null }
            } else {
              const request = z
                .object({
                  key: z.string().trim().min(1).max(120),
                  expectedRevision: z.number().int().nonnegative(),
                  value: JsonValueSchema.optional(),
                })
                .strict()
                .parse(input.input)
              if ((current?.revision ?? 0) !== request.expectedRevision)
                throw new Error('扩展数据刚被修改，请刷新后重试。')
              const next = { ...document }
              if (input.method === 'state.delete') delete next[request.key]
              else next[request.key] = request.value ?? null
              if (Object.keys(next).length > 128 || JSON.stringify(next).length > 64 * 1024) {
                throw new Error('扩展状态超过 128 项或 64 KiB。')
              }
              const saved = runtime.repository.putSystemSetting(settingKey, next, current?.revision, Date.now())
              value = { revision: saved.revision }
            }
          } else {
            if (page.owner.kind !== 'extension') throw new Error('DSH pages do not register custom RPC.')
            value = await runtime.extensions.call(page.owner.extensionId, input.method, input.input, {
              surface: 'page',
            })
          }
          writeContractJson(res, 200, HostApiContracts.callHostUiPage, { value })
          if (HOST_UI_PRODUCT_MUTATIONS.has(input.method)) {
            broadcast({ event: 'snapshot-changed', data: { changed: true } })
          }
        } catch (error) {
          runtime.repository.upsertHostUiDiagnostic({
            pageInstanceId: page.pageInstanceId,
            status: 'rpc-failed',
            message: error instanceof Error ? error.message : String(error),
            observedAt: Date.now(),
          })
          writeError(res, 400, 'host-ui-call-failed', error instanceof Error ? error.message : String(error))
        }
        return
      }
      try {
        const input = HostApiContracts.reportHostUiPageDiagnostic.parseRequest(await readJsonBody(req))
        runtime.repository.upsertHostUiDiagnostic({
          pageInstanceId: page.pageInstanceId,
          status: input.status,
          ...(input.message === undefined ? {} : { message: input.message }),
          observedAt: Date.now(),
        })
        writeContractJson(res, 200, HostApiContracts.reportHostUiPageDiagnostic, { recorded: true })
        broadcastExtensionsChanged()
      } catch (error) {
        writeError(res, 400, 'host-ui-diagnostic-failed', error instanceof Error ? error.message : String(error))
      }
    },
  })

  registerRoute({
    kind: 'prefix',
    path: '/api/extensions',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (await handleGovernanceExtensionRoute({ runtime, broadcastExtensionsChanged }, req, res, url)) return
      const deleteMatch = /^\/api\/extensions\/([^/]+)$/u.exec(url.pathname)
      if (deleteMatch) {
        if (req.method !== 'DELETE') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        try {
          const extensionId = ExtensionIdSchema.parse(decodeURIComponent(deleteMatch[1] ?? ''))
          HostApiContracts.deleteLocalExtension.parseRequest(undefined)
          await runtime.deleteLocalExtension(extensionId)
          broadcastExtensionsChanged()
          writeContractJson(res, 200, HostApiContracts.deleteLocalExtension, { deleted: true })
        } catch (error) {
          writeError(res, 400, 'extension-delete-failed', error instanceof Error ? error.message : String(error))
        }
        return
      }
      if (url.pathname === '/api/extensions/imports/inspect') {
        if (req.method !== 'POST') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        try {
          writeContractJson(
            res,
            200,
            HostApiContracts.inspectExtensionImport,
            extensionImports.inspect(runtime, await readBinaryBody(req, 16 * 1024 * 1024)),
          )
        } catch (error) {
          writeError(
            res,
            400,
            'extension-import-inspect-failed',
            error instanceof Error ? error.message : String(error),
          )
        }
        return
      }
      const importCommitMatch = /^\/api\/extensions\/imports\/([^/]+)\/commit$/u.exec(url.pathname)
      if (importCommitMatch) {
        if (req.method !== 'POST') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        try {
          const token = decodeURIComponent(importCommitMatch[1] ?? '')
          const params = HostApiContracts.commitExtensionImport.parseParams({ token })
          const input = HostApiContracts.commitExtensionImport.parseRequest(await readJsonBody(req))
          const pending = extensionImports.get(params.token)
          if (!pending) throw new Error('扩展导入检查已失效，请重新选择文件。')
          const result = await runtime.extensionService.importRevision({
            extension: pending.manifest.extension,
            revision: pending.manifest.revision,
            manifest: pending.revisionManifest,
            sources: pending.sources,
            resources: pending.resources,
            dshVersion: DEEPSEEK_HARNESS_VERSION,
            ...(input.localSlug === undefined ? {} : { localSlug: input.localSlug }),
            origin: extensionImports.source(params.token) === undefined ? 'file' : 'community',
          })
          const source = extensionImports.source(params.token)
          if (source) {
            runtime.communitySync.recordInstall(
              result.revision,
              {
                releaseId: source.releaseId,
                ...(source.number === undefined ? {} : { number: source.number }),
                publisherHandle: source.publisherHandle,
              },
              source.communityUrl,
            )
          }
          extensionImports.delete(params.token)
          broadcastExtensionsChanged()
          writeContractJson(res, 200, HostApiContracts.commitExtensionImport, {
            extensionId: result.extension.id,
            revisionId: result.revision.id,
            idempotent: result.idempotent,
          })
        } catch (error) {
          writeError(res, 400, 'extension-import-commit-failed', error instanceof Error ? error.message : String(error))
        }
        return
      }
      const exportMatch = /^\/api\/extensions\/([^/]+)\/revisions\/([^/]+)\/export$/u.exec(url.pathname)
      if (exportMatch) {
        if (req.method !== 'GET') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        try {
          const extensionId = ExtensionIdSchema.parse(decodeURIComponent(exportMatch[1] ?? ''))
          const revisionId = ExtensionRevisionIdSchema.parse(decodeURIComponent(exportMatch[2] ?? ''))
          const exported = await createExtensionRevisionExport(runtime, extensionId, revisionId)
          writeDownload(res, exported.filename, exported.body)
        } catch (error) {
          writeError(res, 400, 'extension-export-failed', error instanceof Error ? error.message : String(error))
        }
        return
      }
      const installationConfigMatch = /^\/api\/extensions\/([^/]+)\/installation\/config$/u.exec(url.pathname)
      if (installationConfigMatch) {
        if (req.method !== 'PUT') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        try {
          const params = HostApiContracts.updateHostExtensionConfig.parseParams({
            extensionId: decodeURIComponent(installationConfigMatch[1] ?? ''),
          })
          const input = HostApiContracts.updateHostExtensionConfig.parseRequest(await readJsonBody(req))
          const current = runtime.repository.getHostInstallation(params.extensionId)
          if (!current) throw new Error('这个扩展尚未安装到本机。')
          const manifest = activationManifest(runtime, current.extensionRevisionId)
          const { stored } = await runtime.extensionConfig.write({
            owner: { extensionId: params.extensionId, layer: 'host' },
            config: input.config,
            secrets: input.secrets,
            bindings: input.credentialBindings,
            meta: { source: 'console' },
          })
          writeContractJson(
            res,
            200,
            HostApiContracts.updateHostExtensionConfig,
            maskExtensionSecrets(manifest, 'host', stored),
          )
          broadcastExtensionsChanged()
        } catch (error) {
          writeError(res, 400, 'extension-config-invalid', error instanceof Error ? error.message : String(error))
        }
        return
      }
      const installationMatch = /^\/api\/extensions\/([^/]+)\/installation$/u.exec(url.pathname)
      if (installationMatch) {
        let extensionId: z.output<typeof ExtensionIdSchema>
        try {
          extensionId = ExtensionIdSchema.parse(decodeURIComponent(installationMatch[1] ?? ''))
        } catch {
          writeError(res, 400, 'invalid-extension', 'Invalid extension id.')
          return
        }
        if (req.method === 'PUT') {
          try {
            const params = HostApiContracts.installHostExtension.parseParams({ extensionId })
            const parsed = HostApiContracts.installHostExtension.parseRequest(await readJsonBody(req))
            const outcome = await settleWithin(
              runtime.installHostExtension({
                extensionId: params.extensionId,
                revisionId: parsed.revisionId,
                ...(parsed.permissionApproval === undefined ? {} : { permissionApproval: parsed.permissionApproval }),
                ...(parsed.agentPermissionApproval === undefined
                  ? {}
                  : { agentPermissionApproval: parsed.agentPermissionApproval }),
                ...(parsed.restoreDataSnapshotId === undefined
                  ? {}
                  : { restoreDataSnapshotId: parsed.restoreDataSnapshotId }),
              }),
              ACTIVATION_RESPONSE_GRACE_MS,
            )
            const transition = outcome.settled ? undefined : runtime.extensions.getInstallTransition(params.extensionId)
            if (!outcome.settled && transition?.state === 'waiting') {
              // Waiting for the agents using it to finish their replies; every view refreshes once it settles.
              outcome.result.then(broadcastExtensionsChanged, (error: unknown) => {
                console.warn('[nekro-nxt] 扩展版本切换失败：', error instanceof Error ? error.message : String(error))
                broadcastExtensionsChanged()
              })
              writeContractJson(res, 200, HostApiContracts.installHostExtension, {
                pending: {
                  extensionRevisionId: transition.extensionRevisionId,
                  state: transition.state,
                  since: transition.since,
                },
              })
              broadcastExtensionsChanged()
              return
            }
            const installation = outcome.settled ? outcome.value : await outcome.result
            const manifest = activationManifest(runtime, installation.extensionRevisionId)
            writeContractJson(res, 200, HostApiContracts.installHostExtension, {
              installation: {
                ...installation,
                config: maskExtensionSecrets(manifest, 'host', installation.config).config,
              },
            })
            broadcastExtensionsChanged()
          } catch (error) {
            // The failed switch stays in the snapshot with its reason; refresh so every view shows it.
            broadcastExtensionsChanged()
            writeError(res, 400, 'installation-failed', error instanceof Error ? error.message : String(error))
          }
          return
        }
        if (req.method === 'DELETE') {
          try {
            const params = HostApiContracts.uninstallHostExtension.parseParams({ extensionId })
            HostApiContracts.uninstallHostExtension.parseRequest(undefined)
            await runtime.uninstallHostExtension(params.extensionId)
            writeContractJson(res, 200, HostApiContracts.uninstallHostExtension, { uninstalled: true })
            broadcastExtensionsChanged()
          } catch (error) {
            writeError(res, 400, 'uninstall-failed', error instanceof Error ? error.message : String(error))
          }
          return
        }
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      const hostUiClientMatch =
        /^\/api\/extensions\/([^/]+)\/revisions\/([^/]+)\/host-ui\/client\/([a-f0-9]{64})\.(mjs|css)$/u.exec(
          url.pathname,
        )
      if (hostUiClientMatch) {
        if (req.method !== 'GET') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        try {
          const extensionId = ExtensionIdSchema.parse(decodeURIComponent(hostUiClientMatch[1] ?? ''))
          const revisionId = ExtensionRevisionIdSchema.parse(decodeURIComponent(hostUiClientMatch[2] ?? ''))
          const installation = runtime.repository.getHostInstallation(extensionId)
          if (installation?.extensionRevisionId !== revisionId) throw new Error('该扩展版本未安装到本机。')
          const revision = runtime.repository.getExtensionRevision(revisionId)
          if (!revision || revision.extensionId !== extensionId) throw new Error('找不到页面扩展版本。')
          const artifact = await runtime.extensionService.buildRevision(revision)
          if (!artifact.clientEntry || artifact.buildKey !== hostUiClientMatch[3]) {
            throw new Error('Page client build key is stale.')
          }
          const css = hostUiClientMatch[4] === 'css'
          const source = css
            ? artifact.clientCssEntry
              ? await readFile(artifact.clientCssEntry, 'utf8')
              : ''
            : await readFile(artifact.clientEntry, 'utf8')
          res.writeHead(200, {
            'content-type': css ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
            'cache-control': 'private, no-cache',
          })
          res.end(css ? scopeHostUiCss(source, artifact.buildKey) : source)
        } catch (error) {
          writeError(res, 409, 'host-ui-client-unavailable', error instanceof Error ? error.message : String(error))
        }
        return
      }
      const extensionIconMatch =
        /^\/api\/extensions\/([^/]+)\/revisions\/([^/]+)\/icon\/([a-f0-9]{64})\.(svg|png|webp)$/u.exec(url.pathname)
      if (extensionIconMatch) {
        if (req.method !== 'GET') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        try {
          const extensionId = ExtensionIdSchema.parse(decodeURIComponent(extensionIconMatch[1] ?? ''))
          const revisionId = ExtensionRevisionIdSchema.parse(decodeURIComponent(extensionIconMatch[2] ?? ''))
          const revision = runtime.repository.getExtensionRevision(revisionId)
          if (!revision || revision.extensionId !== extensionId) throw new Error('找不到扩展版本。')
          const icon = runtime.extensionService.revisionManifest(revision)?.icon
          if (!icon || icon.sha256 !== extensionIconMatch[3] || !icon.path.endsWith(`.${extensionIconMatch[4]}`)) {
            throw new Error('扩展图标不存在。')
          }
          const sourceDirectory = runtime.extensionService.revisionSourceDirectory(revision)
          const bytes = await readFile(path.join(sourceDirectory, icon.path))
          if (createHash('sha256').update(bytes).digest('hex') !== icon.sha256)
            throw new Error('Extension icon digest mismatch.')
          validateExtensionIcon(icon.path, resourceContent(icon.path, bytes))
          res.writeHead(200, {
            'content-type': extensionIconContentType(icon.path),
            'cache-control': 'private, max-age=31536000, immutable',
            'x-content-type-options': 'nosniff',
            // SVG 图标只作为图片显示；即使被直接打开也不能执行脚本或加载外部资源。
            'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
          })
          res.end(bytes)
        } catch (error) {
          writeError(res, 404, 'extension-icon-unavailable', error instanceof Error ? error.message : String(error))
        }
        return
      }
      const hostUiAssetMatch =
        /^\/api\/extensions\/([^/]+)\/revisions\/([^/]+)\/host-ui\/assets\/([a-f0-9]{64})\.svg$/u.exec(url.pathname)
      if (hostUiAssetMatch) {
        if (req.method !== 'GET') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        try {
          const extensionId = ExtensionIdSchema.parse(decodeURIComponent(hostUiAssetMatch[1] ?? ''))
          const revisionId = ExtensionRevisionIdSchema.parse(decodeURIComponent(hostUiAssetMatch[2] ?? ''))
          const installation = runtime.repository.getHostInstallation(extensionId)
          if (installation?.extensionRevisionId !== revisionId) throw new Error('该扩展版本未安装到本机。')
          const revision = runtime.repository.getExtensionRevision(revisionId)
          if (!revision || revision.extensionId !== extensionId) throw new Error('找不到页面扩展版本。')
          const sourceDirectory = runtime.extensionService.revisionSourceDirectory(revision)
          const manifest = z
            .object({ contributions: z.array(z.unknown()) })
            .passthrough()
            .parse(JSON.parse(await readFile(path.join(sourceDirectory, 'manifest.json'), 'utf8')))
          const page = manifest.contributions
            .map((candidate) => HostPageContributionSchema.safeParse(candidate))
            .find(
              (candidate) =>
                candidate.success &&
                candidate.data.icon.kind === 'svg' &&
                candidate.data.icon.sha256 === hostUiAssetMatch[3],
            )
          if (!page?.success || page.data.icon.kind !== 'svg') throw new Error('页面图标不存在。')
          const source = await readFile(path.join(sourceDirectory, page.data.icon.path), 'utf8')
          if (createHash('sha256').update(source).digest('hex') !== page.data.icon.sha256) {
            throw new Error('Page icon digest mismatch.')
          }
          validateHostUiSvg(source)
          res.writeHead(200, {
            'content-type': 'image/svg+xml; charset=utf-8',
            'cache-control': 'private, max-age=31536000, immutable',
          })
          res.end(source)
        } catch (error) {
          writeError(res, 409, 'host-ui-icon-unavailable', error instanceof Error ? error.message : String(error))
        }
        return
      }
      const match =
        /^\/api\/extensions\/([^/]+)\/revisions\/([^/]+)\/(call|client-diagnostic|host-client-diagnostic|client\/([a-f0-9]{64})\.(mjs|css))$/u.exec(
          url.pathname,
        )
      if (!match) {
        writeError(res, 404, 'not-found', `Unknown route: ${req.method} ${url.pathname}`)
        return
      }
      let extensionId: z.output<typeof ExtensionIdSchema>
      let revisionId: z.output<typeof ExtensionRevisionIdSchema>
      try {
        extensionId = ExtensionIdSchema.parse(decodeURIComponent(match[1] ?? ''))
        revisionId = ExtensionRevisionIdSchema.parse(decodeURIComponent(match[2] ?? ''))
      } catch {
        writeError(res, 400, 'invalid-extension-client-target', 'Invalid extension or revision id.')
        return
      }
      const revision = runtime.repository.getExtensionRevision(revisionId)
      if (!revision || revision.extensionId !== extensionId) {
        writeError(res, 404, 'extension-revision-missing', 'Extension revision not found.')
        return
      }
      const action = match[3]
      if (action?.startsWith('client/')) {
        if (req.method !== 'GET') {
          writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
          return
        }
        // One current version per machine: only the installed Revision serves its Client.
        if (runtime.repository.getHostInstallation(extensionId)?.extensionRevisionId !== revisionId) {
          writeError(res, 409, 'stale-client-build', 'Revision is not the installed one.')
          return
        }
        try {
          const artifact = await runtime.extensionService.buildRevision(revision)
          if (!artifact.clientEntry || artifact.buildKey !== match[4]) {
            throw new Error('Client build key is stale or the revision has no client artifact.')
          }
          // The stylesheet is scoped to this build, matching the frame the shell draws around its contributions.
          const css = match[5] === 'css'
          const source = css
            ? artifact.clientCssEntry
              ? scopeHostUiCss(await readFile(artifact.clientCssEntry, 'utf8'), artifact.buildKey)
              : ''
            : await readFile(artifact.clientEntry, 'utf8')
          res.writeHead(200, {
            'content-type': css ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8',
            'cache-control': 'private, no-cache',
          })
          res.end(source)
        } catch (error) {
          writeError(res, 409, 'client-artifact-unavailable', error instanceof Error ? error.message : String(error))
        }
        return
      }
      if (req.method !== 'POST') {
        writeError(res, 405, 'method-not-allowed', 'Method not allowed.')
        return
      }
      if (action === 'call') {
        try {
          const parsed = HostApiContracts.extensionClientCall.parseRequest(await readJsonBody(req))
          if (runtime.repository.getHostInstallation(extensionId)?.extensionRevisionId !== revisionId) {
            throw new Error('Revision is not the installed one.')
          }
          const caller = resolvePanelCaller(
            runtime,
            extensionId,
            revisionId,
            parsed.anchor ?? { kind: 'extension', id: extensionId },
            parsed.agentId,
          )
          const value = await runtime.extensions.call(extensionId, parsed.method, parsed.input ?? null, caller)
          writeJson(res, 200, HostApiContracts.extensionClientCall.parseResponse({ value }))
        } catch (error) {
          writeError(res, 400, 'extension-client-call-failed', error instanceof Error ? error.message : String(error))
        }
        return
      }
      if (action === 'client-diagnostic') {
        try {
          const parsed = HostApiContracts.extensionClientDiagnostic.parseRequest(await readJsonBody(req))
          const activation = runtime.repository.getActivation(parsed.agentId, extensionId)
          if (activation?.extensionRevisionId !== revisionId) throw new Error('Revision is not the current activation.')
          runtime.repository.upsertExtensionClientDiagnostic({
            agentId: parsed.agentId,
            extensionId,
            revisionId,
            status: parsed.status,
            ...(parsed.message === undefined ? {} : { message: parsed.message }),
            observedAt: Date.now(),
          })
          writeJson(res, 200, HostApiContracts.extensionClientDiagnostic.parseResponse({ accepted: true }))
          broadcastExtensionsChanged()
        } catch (error) {
          writeError(
            res,
            400,
            'extension-client-diagnostic-failed',
            error instanceof Error ? error.message : String(error),
          )
        }
        return
      }
      if (action === 'host-client-diagnostic') {
        try {
          const parsed = HostApiContracts.hostExtensionClientDiagnostic.parseRequest(await readJsonBody(req))
          const installation = runtime.repository.getHostInstallation(extensionId)
          if (installation?.extensionRevisionId !== revisionId) {
            throw new Error('Revision is not the installed one.')
          }
          runtime.recordHostClientDiagnostic(extensionId, {
            revisionId,
            status: parsed.status,
            ...(parsed.message === undefined ? {} : { message: parsed.message }),
          })
          writeContractJson(res, 200, HostApiContracts.hostExtensionClientDiagnostic, { accepted: true })
          broadcastExtensionsChanged()
        } catch (error) {
          writeError(res, 400, 'host-client-diagnostic-failed', error instanceof Error ? error.message : String(error))
        }
        return
      }
    },
  })
  return () => {
    extensionImports.clear()
    pendingHostUiCredentials.clear()
  }
}

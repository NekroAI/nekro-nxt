import { isAcpSession } from './antigravity/router.js'
import { snapshotSubConversations } from './host-routes-sub-conversations.js'
import { DSH_RUNTIME_RELEASE } from '@nekro-nxt/dsh-compat/release'
import { z } from 'zod'
import type { AddonId, HostApiResponse } from '@nekro-nxt/contracts'
import {
  ANTIGRAVITY_ENGINE,
  HostApiContracts,
  configFields,
  type AgentId,
  type ChannelId,
  type ChannelRuntimeProjection,
  type ExtensionRevisionId,
  type HostSnapshotMessage,
} from '@nekro-nxt/contracts'
import {
  agentPermissionRequirement,
  extensionProvides,
  extensionUiContributions,
  hasAgentLayer,
  type DynamicAuthoringAttempt,
  type DynamicAuthoringTask,
  type ExtensionActivationTransition,
  type ExtensionInstallTransition,
} from '@nekro-nxt/extension-runtime'
import { clientCapabilities } from './host-routes-linked-accounts.js'
import { maskExtensionSecrets } from './extension-secret-config.js'
import { unavailableSessionContext } from './channel-runtime-context.js'
import type { NekroRuntime } from './bootstrap.js'
import { extensionVersions } from './extension-governance/versions.js'
import type { WorkspaceProjections } from './workspace-projections.js'
import { readChannelListView } from './channel-list-view.js'
import { optionalProjection, unavailableImageDiagnostics } from './auxiliary-projections.js'
import { agentOutboundOrder } from './extension-outbound.js'
import { commandConfinementSupport } from './command-confinement.js'
import {
  emptyChannelRuntimeProjection,
  findToolCallDetail,
  projectChannelRuntime,
  worstChannelRuntimePhase,
} from './channel-runtime-projection.js'
const groupBy = <T, Key>(values: readonly T[], keyOf: (value: T) => Key): Map<Key, T[]> => {
  const groups = new Map<Key, T[]>()
  for (const value of values) {
    const key = keyOf(value)
    const group = groups.get(key) ?? []
    group.push(value)
    groups.set(key, group)
  }
  return groups
}

export const assembleChannelRuntime = (
  runtime: NekroRuntime,
  channelId: ChannelId,
  facts?: { binding: ReturnType<NekroRuntime['core']['listBindings']>[number] | undefined },
): ChannelRuntimeProjection => {
  if (!facts && !runtime.repository.getChannel(channelId)) {
    throw new Error(`Unknown Channel: ${channelId}`)
  }
  const binding = facts ? facts.binding : runtime.core.listBindings(channelId)[0]
  if (!binding) return emptyChannelRuntimeProjection(channelId)
  const episode = runtime.repository.getActiveEpisode(channelId, binding.agentId)
  const failure = runtime.sessions.sessionFailure(channelId, binding.agentId, episode?.id)
  // A corrupt admission can itself be the reason this channel is unavailable.
  const pendingInjectCount =
    episode === undefined || failure ? 0 : runtime.repository.listRecoverableAdmissions(episode.id).length
  if (failure)
    return {
      ...emptyChannelRuntimeProjection(channelId, {
        agentId: binding.agentId,
        ...(episode ? { episodeId: episode.id } : {}),
        pendingInjectCount,
      }),
      phase: 'unavailable',
      summary: failure.detail,
      ...(!binding.paused && binding.triggerPolicy !== 'observe-only'
        ? { recovery: { failedAt: failure.at, canClear: episode?.status === 'active' } }
        : {}),
    }
  const wait = runtime.host.handoffWait(channelId)
  if (episode?.dshSessionId && isAcpSession(episode.dshSessionId)) {
    if (wait)
      return projectChannelRuntime({
        channelId,
        agentId: binding.agentId,
        episodeId: episode.id,
        sessionStatus: 'idle',
        pendingInjectCount,
        events: [],
        handoffWait: wait,
        newSessionCompactionStartedAt: runtime.host.newSessionCompactionStartedAt(channelId) ?? Date.now(),
      })
    const live = runtime.sessions.snapshot(episode.dshSessionId)
    if (live) return live
    return projectChannelRuntime({
      channelId,
      agentId: binding.agentId,
      episodeId: episode.id,
      sessionStatus: 'missing',
      pendingInjectCount,
      events: [],
    })
  }
  const live = episode?.dshSessionId === undefined ? undefined : runtime.host.tryLiveSession(episode.dshSessionId)
  const metrics =
    episode?.dshSessionId === undefined ? undefined : runtime.host.sessionRuntimeMetrics(episode.dshSessionId)
  const compactionStartedAt = runtime.host.newSessionCompactionStartedAt(channelId)
  const modelFallback = runtime.host.modelFallbackOf(channelId)
  const compactionFailure = runtime.host.manualCompactionFailure(channelId)
  return projectChannelRuntime({
    channelId,
    agentId: binding.agentId,
    ...(episode === undefined ? {} : { episodeId: episode.id }),
    sessionStatus: live?.status ?? 'missing',
    pendingInjectCount,
    ...(wait ? { handoffWait: wait } : {}),
    ...(compactionStartedAt === undefined ? {} : { newSessionCompactionStartedAt: compactionStartedAt }),
    ...(modelFallback === undefined ? {} : { modelFallback }),
    ...(compactionFailure === undefined ? {} : { compactionFailure }),
    ...(metrics?.occupancy === undefined ? {} : { occupancy: metrics.occupancy }),
    ...(metrics?.performanceTotals === undefined ? {} : { performanceTotals: metrics.performanceTotals }),
    events:
      live === undefined || episode?.dshSessionId === undefined
        ? []
        : runtime.host.normalizedSessionEvents(episode.dshSessionId),
    ...(live === undefined || episode?.dshSessionId === undefined
      ? {}
      : { toolProgress: runtime.host.toolProgress(episode.dshSessionId) }),
  })
}

/** One tool call of the channel's live session in full, for the step a person opens in the timeline. */
const localAgentIdsOf = (runtime: NekroRuntime, channelId: ChannelId): { readonly localAgentIds?: AgentId[] } => {
  const localAgentIds = runtime.core.listLocalAccounts(channelId).flatMap(({ channelId: otherChannelId }) => {
    const agentId = otherChannelId === undefined ? undefined : runtime.repository.getBinding(otherChannelId)?.agentId
    return agentId === undefined ? [] : [agentId]
  })
  return localAgentIds.length === 0 ? {} : { localAgentIds }
}

export const assembleChannelToolCall = (runtime: NekroRuntime, channelId: ChannelId, callId: string) => {
  const binding = runtime.core.listBindings(channelId)[0]
  if (!binding) return undefined
  const episode = runtime.repository.getActiveEpisode(channelId, binding.agentId)
  if (episode?.dshSessionId && isAcpSession(episode.dshSessionId))
    return runtime.sessions.projection(episode.dshSessionId)?.detail(callId)
  if (episode?.dshSessionId === undefined || !runtime.host.tryLiveSession(episode.dshSessionId)) return undefined
  return findToolCallDetail(runtime.host.normalizedSessionEvents(episode.dshSessionId), callId)
}

export const assembleChannelRuntimeInput = (runtime: NekroRuntime, channelId: ChannelId, messageId: string) => {
  const binding = runtime.core.listBindings(channelId)[0]
  if (!binding) return undefined
  const episode = runtime.repository.getActiveEpisode(channelId, binding.agentId)
  if (!episode?.dshSessionId) return undefined
  if (isAcpSession(episode.dshSessionId)) return runtime.sessions.projection(episode.dshSessionId)?.input(messageId)
  return runtime.host.sessionInput(episode.dshSessionId, messageId)
}

export const assembleChannelRuntimeContext = (runtime: NekroRuntime, channelId: ChannelId) => {
  const binding = runtime.core.listBindings(channelId)[0]
  if (!binding) return unavailableSessionContext
  const episode = runtime.repository.getActiveEpisode(channelId, binding.agentId)
  if (episode?.dshSessionId === undefined || isAcpSession(episode.dshSessionId)) return unavailableSessionContext
  return runtime.host.sessionContext(episode.dshSessionId) ?? unavailableSessionContext
}

const RequestPayloadViewSchema = z.object({ autonomous: z.boolean().optional() }).passthrough()
const RequestResultViewSchema = z.object({ message: z.string().optional() }).passthrough()

/** Extension requests as pages see them; `pending` ones also travel in the snapshot. */
export const projectExtensionRequests = (runtime: NekroRuntime, status?: 'pending') =>
  runtime.extensionRequests.list(status).map((record) => {
    const payload = RequestPayloadViewSchema.safeParse(record.payload).data ?? {}
    const result = RequestResultViewSchema.safeParse(record.result).data
    return {
      number: record.number,
      kind: record.kind,
      agentId: record.agentId,
      channelId: record.channelId,
      extensionId: record.extensionId,
      summary: record.summary,
      status: record.status,
      autonomous: payload.autonomous === true,
      resultMessage: result?.message ?? null,
      decidedBy: record.decidedBy,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      decidedAt: record.decidedAt,
    }
  })

/** The Manifest of the Revision an Activation runs, when that Revision is still readable. */
export const activationManifest = (runtime: NekroRuntime, revisionId: ExtensionRevisionId | undefined) => {
  if (revisionId === undefined) return undefined
  const revision = runtime.repository.getExtensionRevision(revisionId)
  return revision === undefined ? undefined : runtime.extensionService.revisionManifest(revision)
}

/**
 * The DSH runner spreads its failure object into the diagnostic, so it can carry extra keys (e.g. `ok`) depending on
 * the failing path; the snapshot contract is strict, so project only the documented fields.
 */
const dynamicRunError = (error: {
  readonly phase: 'approval' | 'host-load' | 'host-apply' | 'client-load' | 'client-apply' | 'client-render'
  readonly message: string
  readonly stack?: string | undefined
  readonly pluginId: string
  readonly packageId: string
  readonly pluginRunId: string
}) => ({
  phase: error.phase,
  message: error.message,
  ...(error.stack === undefined ? {} : { stack: error.stack }),
  pluginId: error.pluginId,
  packageId: error.packageId,
  pluginRunId: error.pluginRunId,
})

/** 扩展图标的同源读取路径：按图标摘要寻址，内容变化时地址随之变化。 */
export const extensionIconUrl = (
  extensionId: string,
  revisionId: string,
  icon: { readonly path: string; readonly sha256: string },
): string =>
  `/api/extensions/${encodeURIComponent(extensionId)}/revisions/${encodeURIComponent(revisionId)}/icon/${icon.sha256}.${icon.path.slice(icon.path.lastIndexOf('.') + 1)}`

export const projectExtensions = (runtime: NekroRuntime) => {
  const activationsByExtension = groupBy(runtime.repository.listActivations(), (item) => item.extensionId)
  const revisionsByExtension = groupBy(runtime.repository.listExtensionRevisions(), (item) => item.extensionId)
  const installations = new Map(runtime.repository.listHostInstallations().map((item) => [item.extensionId, item]))
  return runtime.repository.listExtensions().map((extension) => {
    const installation = installations.get(extension.id)
    const revisions = revisionsByExtension.get(extension.id) ?? []
    const activations = activationsByExtension.get(extension.id) ?? []
    const readable = (revisionId: ExtensionRevisionId) => activationManifest(runtime, revisionId) !== undefined
    const hostPermission = (revisionId: ExtensionRevisionId) =>
      readable(revisionId) ? runtime.extensions.hostRequirement(extension.id, revisionId) : undefined
    const hostClientDiagnostic = runtime.hostClientDiagnostic(extension.id)
    const latestRevision = revisions.at(-1)
    const latestHostPermission = latestRevision === undefined ? undefined : hostPermission(latestRevision.id)
    const installedManifest = activationManifest(runtime, installation?.extensionRevisionId)
    const versions = extensionVersions(runtime.repository, runtime.extensionService, extension.id)
    const openTask = runtime.repository.getOpenRevisionTask(extension.id)
    const links = runtime.repository.listExtensionCommunityLinks(extension.id)
    return {
      id: extension.id,
      provides: [...extension.provides],
      slug: extension.slug,
      displayName: extension.displayName,
      description: extension.description,
      ...(extension.createdByAgentId === undefined ? {} : { createdByAgentId: extension.createdByAgentId }),
      ...(extension.branchOf === undefined
        ? {}
        : {
            branchOf: {
              ...extension.branchOf,
              ...(runtime.repository.getExtension(extension.branchOf.extensionId) === undefined
                ? {}
                : { displayName: runtime.repository.getExtension(extension.branchOf.extensionId)!.displayName }),
            },
          }),
      dataVersion: runtime.extensionData.dataVersion(extension.id),
      ...(openTask === undefined ? {} : { openRevisionTaskId: openTask.id }),
      communityLinks: links.map((link) => ({ communityUrl: link.communityUrl, role: link.role })),
      revisions: revisions.map((revision) => {
        const version = versions.get(revision.id)
        const verification = runtime.repository.getExtensionRevisionVerification(revision.id)
        const manifest = runtime.extensionService.revisionManifest(revision)
        const revisionHostPermission = hostPermission(revision.id)
        const agentPermission = manifest === undefined ? undefined : agentPermissionRequirement(manifest, undefined)
        return {
          id: revision.id,
          revisionNumber: revision.revisionNumber,
          format: manifest === undefined ? ('unavailable' as const) : ('current' as const),
          ui: extensionUiContributions(manifest),
          ...(manifest?.config?.host === undefined ? {} : { hostConfigSchema: manifest.config.host.schema }),
          ...(manifest?.config?.agent === undefined ? {} : { agentConfigSchema: manifest.config.agent.schema }),
          ...(manifest?.icon === undefined
            ? {}
            : { iconUrl: extensionIconUrl(extension.id, revision.id, manifest.icon) }),
          createdAt: revision.createdAt,
          versionLabel: version?.label ?? `v${revision.revisionNumber}`,
          ...(version?.parentRevisionId === undefined ? {} : { parentRevisionId: version.parentRevisionId }),
          origin: revision.origin,
          ...(revision.authoringTaskId === undefined ? {} : { authoringTaskId: revision.authoringTaskId }),
          dataVersion: revision.dataVersion,
          releases: (version?.releases ?? []).map((release) => ({
            communityUrl: release.communityUrl,
            releaseId: release.releaseId,
            number: release.releaseNumber,
            publisherHandle: release.publisherHandle,
            via: release.via,
            recordedAt: release.recordedAt,
          })),
          provides: manifest === undefined ? [] : [...extensionProvides(manifest)],
          agentLayer: manifest !== undefined && hasAgentLayer(manifest),
          contributions:
            verification === undefined
              ? []
              : [
                  ...(manifest?.contributions.filter((c) => c.kind === 'command').map((c) => `命令：/${c.name}`) ?? []),
                  ...verification.toolInvocations.map(({ name }) => `工具：${name}`),
                  ...verification.rpcMethods.map((method) => `RPC：${method}`),
                  ...verification.renderedPanels.map((panel) => `面板：${panel}`),
                  ...verification.renderedToolViews.map((tool) => `工具视图：${tool}`),
                  ...(verification.adapter === undefined ? [] : [`适配器：${verification.adapter.key}`]),
                  ...verification.renderedMessageRenderers.map((kind) => `富消息：${kind}`),
                  ...(verification.renderedPages ?? []).map(({ title }) => `页面：${title}`),
                ],
          ...(verification === undefined
            ? {}
            : {
                verification: {
                  verifiedAt: verification.verifiedAt,
                  dshVersion: verification.dshVersion,
                  contractVersion: verification.contractVersion,
                  hostBuilt: verification.hostBuild.built,
                  clientBuilt: verification.clientBuild.built,
                  buildKey: runtime.extensionService.currentBuildKey(revision),
                  toolInvocationCount: verification.toolInvocations.length,
                  rpcMethods: verification.rpcMethods,
                  renderedPanels: verification.renderedPanels,
                  renderedToolViews: verification.renderedToolViews,
                  renderedMessageRenderers: verification.renderedMessageRenderers,
                  ...(verification.renderedPages === undefined ? {} : { renderedPages: verification.renderedPages }),
                  ...(verification.usedUiComponents === undefined
                    ? {}
                    : { usedUiComponents: verification.usedUiComponents }),
                  ...(verification.pageGeometry === undefined ? {} : { pageGeometry: verification.pageGeometry }),
                  ...(verification.permissions === undefined ? {} : { permissions: verification.permissions }),
                  ...(revisionHostPermission === undefined ? {} : { hostPermission: revisionHostPermission }),
                  ...(agentPermission === undefined ? {} : { agentPermission }),
                  ...(verification.adapter === undefined ? {} : { adapter: verification.adapter }),
                },
              }),
        }
      }),
      activations: activations.map((activation) => ({
        agentId: activation.agentId,
        extensionRevisionId: activation.extensionRevisionId,
        ...maskExtensionSecrets(
          activationManifest(runtime, activation.extensionRevisionId),
          'agent',
          activation.config,
        ),
        activatedAt: activation.activatedAt,
        ...(runtime.mcpStatus.list(activation.agentId, extension.id).length === 0
          ? {}
          : {
              mcpServers: runtime.mcpStatus.list(activation.agentId, extension.id).map((status) => ({
                ...status,
                ...(status.missing === undefined ? {} : { missing: [...status.missing] }),
              })),
            }),
        ...(runtime.extensions.getAttachmentDiagnostic(activation.agentId, extension.id) === undefined
          ? {}
          : { runtime: runtime.extensions.getAttachmentDiagnostic(activation.agentId, extension.id) }),
      })),
      ...activationTransitionsProjection(runtime.extensions.listTransitions(extension.id)),
      ...installTransitionProjection(runtime.extensions.getInstallTransition(extension.id)),
      ...(installation === undefined
        ? {}
        : {
            installation: {
              extensionRevisionId: installation.extensionRevisionId,
              installedAt: installation.installedAt,
              ...maskExtensionSecrets(installedManifest, 'host', installation.config),
              ...(runtime.extensions.getDiagnostic(extension.id) === undefined
                ? {}
                : { runtime: runtime.extensions.getDiagnostic(extension.id) }),
            },
          }),
      ...(latestHostPermission === undefined ? {} : { hostPermission: latestHostPermission }),
      ...(hostClientDiagnostic === undefined ? {} : { hostClientDiagnostic }),
      clientDiagnostics: activations.flatMap((activation) => {
        const diagnostic = runtime.repository.getExtensionClientDiagnostic(activation.agentId, extension.id)
        if (!diagnostic) return []
        return [
          {
            agentId: diagnostic.agentId,
            revisionId: diagnostic.revisionId,
            status: diagnostic.status,
            ...(diagnostic.message === undefined ? {} : { message: diagnostic.message }),
            observedAt: diagnostic.observedAt,
          },
        ]
      }),
    }
  })
}

export const projectDynamicInventory = (runtime: NekroRuntime, agentId: AgentId) =>
  runtime.repository.listActiveEpisodesForAgent(agentId).flatMap((episode) => {
    if (!episode.dshSessionId || isAcpSession(episode.dshSessionId)) return []
    try {
      const policy = runtime.host.dynamicAuthoringPolicy(episode.dshSessionId)
      return runtime.host.dynamicInventory(episode.dshSessionId).map((row) => ({
        agentId,
        episodeId: episode.id,
        pluginId: row.pluginId,
        ...(row.currentPackageId === undefined ? {} : { packageId: row.currentPackageId }),
        ...(row.currentPackageId === undefined ? {} : { currentPackageId: row.currentPackageId }),
        ...(row.nextPackageId === undefined ? {} : { nextPackageId: row.nextPackageId }),
        ...(row.latestRun?.approvalRequestId === undefined
          ? {}
          : { approvalRequestId: row.latestRun.approvalRequestId }),
        status: row.latestRun?.status ?? (row.activeRun ? 'running' : 'stopped'),
        ...(row.activeRun === undefined
          ? {}
          : {
              activeRun: {
                pluginRunId: row.activeRun.pluginRunId,
                packageId: row.activeRun.packageId,
              },
            }),
        ...(row.latestRun === undefined
          ? {}
          : {
              latestRun: {
                pluginRunId: row.latestRun.pluginRunId,
                packageId: row.latestRun.packageId,
                mode: row.latestRun.mode,
                status: row.latestRun.status,
                ...(row.latestRun.approvalRequestId === undefined
                  ? {}
                  : { approvalRequestId: row.latestRun.approvalRequestId }),
                ...(row.latestRun.requiresApproval === undefined
                  ? {}
                  : { requiresApproval: row.latestRun.requiresApproval }),
                host: row.latestRun.host,
                client: row.latestRun.client,
                ...(row.latestRun.error === undefined ? {} : { error: dynamicRunError(row.latestRun.error) }),
              },
            }),
        packages: row.packages,
        policy: {
          turn: policy.turn,
          ...(policy.primaryPluginId === undefined ? {} : { primaryPluginId: policy.primaryPluginId }),
          consecutiveFailures: policy.consecutiveFailures,
          repeatedFingerprintCount: policy.repeatedFingerprintCount,
          ...(policy.lastErrorFingerprint === undefined ? {} : { lastErrorFingerprint: policy.lastErrorFingerprint }),
          ...(policy.blockedReason === undefined ? {} : { blockedReason: policy.blockedReason }),
        },
      }))
    } catch {
      return []
    }
  })

export const projectAuthoringAttempt = (attempt: DynamicAuthoringAttempt) => ({
  id: attempt.id,
  ordinal: attempt.ordinal,
  name: attempt.name,
  purpose: attempt.purpose,
  state: attempt.state,
  riskDigest: attempt.riskDigest,
  host: attempt.host,
  client: attempt.client,
  ...(attempt.error === undefined
    ? {}
    : {
        error: {
          phase: attempt.error.phase,
          message: attempt.error.message,
          repairable: attempt.error.repairable,
        },
      }),
  ...(attempt.verification?.clientSkipped === true ? { uiUnverified: true } : {}),
  createdAt: attempt.createdAt,
  ...(attempt.settledAt === undefined ? {} : { settledAt: attempt.settledAt }),
})

export const projectAuthoringTask = (
  runtime: NekroRuntime,
  task: DynamicAuthoringTask,
  attempts: readonly DynamicAuthoringAttempt[] = runtime.repository.listAuthoringAttempts(task.id),
) => {
  const active = attempts.findLast((attempt) => attempt.state === 'active')
  const candidate = attempts.at(-1)
  const verified = attempts.findLast((attempt) => attempt.verification !== undefined)
  return {
    id: task.id,
    agentId: task.agentId,
    channelId: task.channelId,
    episodeId: task.episodeId,
    title: task.title,
    requirementSummary: task.requirementSummary,
    status: task.status,
    kind: task.kind,
    ...(task.targetExtensionId === undefined ? {} : { targetExtensionId: task.targetExtensionId }),
    ...(task.baseRevisionId === undefined ? {} : { baseRevisionId: task.baseRevisionId }),
    ...(task.referenceRevisionId === undefined ? {} : { referenceRevisionId: task.referenceRevisionId }),
    ...(task.pausedReason === undefined ? {} : { pausedReason: task.pausedReason }),
    live: runtime.repository.getEpisode(task.episodeId)?.status === 'active',
    approvalPolicy: task.approvalPolicy,
    ...(task.approvedRiskDigest === undefined ? {} : { approvedRiskDigest: task.approvedRiskDigest }),
    revision: task.revision,
    ...(active === undefined ? {} : { activeAttempt: projectAuthoringAttempt(active) }),
    ...(candidate === undefined ? {} : { candidateAttempt: projectAuthoringAttempt(candidate) }),
    ...(verified === undefined ? {} : { verifiedAttempt: projectAuthoringAttempt(verified) }),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  }
}
export class HostQueries {
  readonly #runtime: NekroRuntime
  readonly #cursor: () => HostApiResponse<'snapshot'>['cursor']
  readonly #metadata: HostApiResponse<'snapshot'>['productMetadata']
  readonly #projections: WorkspaceProjections
  constructor(
    runtime: NekroRuntime,
    cursor: () => HostApiResponse<'snapshot'>['cursor'],
    metadata: HostApiResponse<'snapshot'>['productMetadata'],
    projections: WorkspaceProjections,
  ) {
    this.#runtime = runtime
    this.#cursor = cursor
    this.#metadata = metadata
    this.#projections = projections
  }
  /** Domain facts plus the viewer's own read positions; `viewerKey` never changes shared state. */
  async snapshot(viewerKey: string): Promise<HostApiResponse<'snapshot'>> {
    const runtime = this.#runtime,
      productMetadata = this.#metadata

    // Sample asynchronous auxiliary information before capturing synchronous facts.
    // Revision keys prevent diagnostics for an old revision attaching to a new one.
    const [diagnostics, webSearch, models, notificationSettings] = await Promise.all([
      Promise.all(
        runtime.core.listAgents().map(async (commit) => ({
          revisionId: commit.revision.id,
          value:
            commit.revision.model.provider === ANTIGRAVITY_ENGINE
              ? runtime.sessions.imageDiagnostics(commit.revision.agentId, commit.revision.model)
              : await optionalProjection(
                  () => runtime.host.getAgentImageDiagnostics(commit.revision),
                  unavailableImageDiagnostics,
                ),
        })),
      ),
      optionalProjection(() => runtime.host.getWebSearchCapabilityStatus(), {
        provider: 'deepseek-official' as const,
        available: false,
        credentialConfigured: false,
        credentialReference: 'DEEPSEEK_API_KEY',
        maxUsesPerCall: 2,
        maxResultsPerCall: 5,
        timeoutMs: 60_000,
        unavailableReason: '检索状态暂时不可用，请稍后重试。',
      }),
      optionalProjection(() => runtime.host.listAvailableLlmModels(), []),
      runtime.notifications.getSettings(),
    ])
    const transports = new Map<string, ReturnType<typeof runtime.host.requestImageTransport>>()
    const requestImagesByProvider = (provider: string) => {
      let transport = transports.get(provider)
      if (transport === undefined) {
        try {
          transport = runtime.host.requestImageTransport(provider)
        } catch {
          transport = 'unknown'
        }
        transports.set(provider, transport)
      }
      return transport
    }
    const diagnosticsSampledAt = Date.now()
    const diagnosticsByRevision = new Map(diagnostics.map((item) => [item.revisionId, item.value]))
    // No await below: domain facts and the event cursor belong to one capture.
    // Enumerate channels durably from the Core repository so the snapshot
    // survives restart, then discover bound Agents via their Bindings.
    const connectionRecords = runtime.core.listConnections()
    const channelsByConnection = new Map(
      connectionRecords.map((connection) => [connection.id, runtime.core.listChannelsByConnection(connection.id)]),
    )
    const channels = [...channelsByConnection.values()].flat()
    const attemptsByTask = groupBy(runtime.repository.listAuthoringAttempts(), (attempt) => attempt.taskId)
    const bindingsByChannel = new Map(channels.map((channel) => [channel.id, runtime.core.listBindings(channel.id)]))
    const agentCommits = runtime.core.listAgents()
    const agentIds = new Set(agentCommits.map((commit) => commit.definition.id))
    const runtimeByChannel = new Map(
      channels.map(
        (channel) =>
          [
            channel.id,
            assembleChannelRuntime(runtime, channel.id, { binding: bindingsByChannel.get(channel.id)?.[0] }),
          ] as const,
      ),
    )
    const channelIdsByAgent = new Map<AgentId, ChannelId[]>()
    for (const [channelId, bindings] of bindingsByChannel)
      for (const binding of bindings) {
        const owned = channelIdsByAgent.get(binding.agentId) ?? []
        owned.push(channelId)
        channelIdsByAgent.set(binding.agentId, owned)
      }
    const agents = agentCommits.map((commit) => {
      const agentId = commit.definition.id
      const ownedChannels = channelIdsByAgent.get(agentId) ?? []
      const runtimePhase = worstChannelRuntimePhase(
        ownedChannels.map((channelId) => runtimeByChannel.get(channelId)?.phase ?? 'idle'),
      )
      return {
        id: agentId,
        displayName: commit.revision.displayName,
        persona: commit.revision.persona,
        personaDocument: commit.revision.personaDocument,
        model: commit.revision.model,
        capabilities: clientCapabilities(runtime, commit.revision.capabilities),
        imagePolicy: commit.revision.imagePolicy,
        dynamicClientApprovalPolicy: commit.revision.dynamicClientApprovalPolicy,
        compaction: commit.revision.compaction,
        subConversationModels: commit.revision.subConversationModels,
        fallbackModels: commit.revision.fallbackModels,
        aliases: commit.revision.aliases,
        ...(() => {
          const outboundOrder = agentOutboundOrder(runtime.repository, agentId)
          return outboundOrder.length === 0 ? {} : { outboundOrder }
        })(),
        ...(diagnosticsByRevision.has(commit.revision.id)
          ? { imageDiagnostics: diagnosticsByRevision.get(commit.revision.id) }
          : {}),
        currentRevisionId: commit.revision.id,
        runtimeStatus:
          runtimePhase === 'thinking' || runtimePhase === 'using-tool' || runtimePhase === 'compacting'
            ? 'running'
            : 'idle',
        runtimePhase,
        createdAt: commit.revision.createdAt,
        channels: ownedChannels,
        appearance: commit.definition.appearance ?? {},
      }
    })
    const activityByChannel = this.#projections.channelActivity(
      viewerKey,
      channels.map(({ id }) => id),
    )
    const channelProjection = channels.map((channel) => {
      const bindings = bindingsByChannel.get(channel.id) ?? []
      const boundAgentId = bindings[0]?.agentId
      return {
        id: channel.id,
        connectionId: channel.connectionId,
        platformChannelId: channel.platformChannelId,
        kind: channel.kind,
        ...(channel.displayName === undefined ? {} : { displayName: channel.displayName }),
        ...(channel.localDisplayName === undefined ? {} : { localDisplayName: channel.localDisplayName }),
        ...(channel.platformDisplayName === undefined ? {} : { platformDisplayName: channel.platformDisplayName }),
        ...(boundAgentId === undefined ? {} : { boundAgentId }),
        runtimePhase: runtimeByChannel.get(channel.id)?.phase ?? 'idle',
        ...localAgentIdsOf(runtime, channel.id),
        activity: activityByChannel.get(channel.id) ?? { unreadCount: 0, unreadCapped: false },
        bindings: bindings.map((binding) => ({
          channelId: binding.channelId,
          agentId: binding.agentId,
          triggerPolicy: binding.triggerPolicy,
          paused: binding.paused,
          processingFeedback: binding.processingFeedback,
          localAgentMessages: binding.localAgentMessages,
          activityTriggerOverrides: binding.activityTriggerOverrides,
          responseTiming: binding.responseTiming,
          boundAt: binding.boundAt,
        })),
      }
    })
    // Message history is loaded per Channel through its cursor endpoint. Keeping
    // it out of the global snapshot prevents every navigation from rereading
    // every Channel's history.
    const messages: HostSnapshotMessage[] = []
    const connections = connectionRecords.map((connection) => {
      const adapterDiagnostic = runtime.adapterConnectionDiagnostic(connection.id)
      const lastInbound = runtime.lastInbound(connection.id)
      const tests = runtime.connectionTests(connection.id)
      const capabilities = runtime.connectionCapabilities(connection.id)
      const descriptor = runtime.adapters.get(connection.adapterKey)?.descriptor
      const storedConfiguration =
        typeof connection.config === 'object' && connection.config !== null && !Array.isArray(connection.config)
          ? connection.config
          : {}
      const configuration = Object.fromEntries(
        (descriptor === undefined ? [] : configFields(descriptor.configSchema)).flatMap((field) => {
          if (field.kind === 'secret') return []
          const key = field.key
          const value = storedConfiguration[key] ?? field.default
          return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
            ? [[key, value] as const]
            : []
        }),
      )
      return {
        id: connection.id,
        adapterKey: connection.adapterKey,
        ...(connection.alias === undefined ? {} : { alias: connection.alias }),
        activityTriggerDefaults: connection.activityTriggerDefaults,
        status: {
          state: adapterDiagnostic?.status ?? 'stopped',
          credentialConfigured: adapterDiagnostic?.credentialConfigured ?? false,
          proactiveSend: adapterDiagnostic?.proactiveSend ?? false,
          activities: capabilities?.activities ?? {},
          ...(capabilities?.processingFeedback === undefined
            ? {}
            : { processingFeedback: capabilities.processingFeedback }),
          ...(adapterDiagnostic?.message === undefined ? {} : { message: adapterDiagnostic.message }),
          ...(adapterDiagnostic?.accountReference === undefined
            ? {}
            : { accountReference: adapterDiagnostic.accountReference }),
          ...(adapterDiagnostic?.implementation === undefined
            ? {}
            : { implementation: adapterDiagnostic.implementation }),
          ...(adapterDiagnostic?.optionalCapabilities === undefined
            ? {}
            : { optionalCapabilities: adapterDiagnostic.optionalCapabilities }),
        },
        channelCount: channelsByConnection.get(connection.id)?.length ?? 0,
        knownChannels: (channelsByConnection.get(connection.id) ?? []).map((channel) => ({
          id: channel.id,
          name:
            channel.displayName ??
            (channel.kind === 'group' ? '未命名群聊' : channel.kind === 'direct' ? '未命名私聊' : '未命名内置频道'),
          kind: channel.kind,
        })),
        ...(lastInbound?.platformMessageId === undefined
          ? {}
          : { lastInbound: { ...lastInbound, platformMessageId: lastInbound.platformMessageId } }),
        ...(tests?.receive === undefined ? {} : { receiveTest: tests.receive }),
        ...(tests?.send === undefined ? {} : { sendTest: tests.send }),
        configuration,
        configuredSecrets:
          descriptor === undefined
            ? []
            : configFields(descriptor.configSchema)
                .filter((field) => field.kind === 'secret' && connection.credentialRefs[field.key] !== undefined)
                .map((field) => field.key),
      }
    })
    const archivedConnections = runtime.core.listArchivedConnections().map((connection) => ({
      id: connection.id,
      adapterKey: connection.adapterKey,
      ...(connection.alias === undefined ? {} : { alias: connection.alias }),
      channelCount: runtime.repository.listChannelIdsByConnection(connection.id).length,
      archivedAt: connection.archivedAt,
    }))
    const addons = runtime.addons.list()
    // Downloaded, bundled and found-on-this-device programs and configured cloud services are all usable.
    const addonUsable = (id: AddonId) => {
      const state = addons.find((addon) => addon.id === id)?.state
      return state === 'installed' || state === 'available'
    }
    return HostApiContracts.snapshot.parseResponse({
      cursor: this.#cursor(),
      addons,
      communityFeedback: runtime.feedback.snapshot(),
      diagnosticsSampledAt,
      upgrade: {
        ...(runtime.upgradeBackupId === undefined ? {} : { backupId: runtime.upgradeBackupId }),
        runtimeVersion: DSH_RUNTIME_RELEASE.dshVersion,
        sessionCompatibilityId: DSH_RUNTIME_RELEASE.sessionCompatibilityId,
        resetContexts: runtime.sessionStoragePreparation.kind === 'archived',
        diagnostics: [...runtime.host.compatibilityDiagnostics(), ...runtime.compatibility.listCurrent()],
      },
      productMetadata,
      // Read per provider: the agent page suggests an image limit for the model a draft picks, saved or not.
      models: models.map((model) => ({ ...model, requestImages: requestImagesByProvider(model.provider) })),
      capabilityAvailability: {
        subagents: { available: true },
        codeRun: { available: addonUsable('node') },
        githubCli: { available: addonUsable('github-cli') },
        verificationBrowser: { available: addonUsable('browser') },
        speechRecognition: { available: addonUsable('speech') },
        commandConfinement: commandConfinementSupport(),
        webSearch,
      },
      connectionAdapters: runtime.listConnectionAdapters(),
      notificationSettings,
      agents,
      channels: channelProjection,
      messages,
      connections,
      archivedConnections,
      extensions: projectExtensions(runtime),
      hostUi: {
        preferencesRevision: runtime.repository.getHostUiPreferencesRevision(),
        pages: runtime.repository.listHostUiPageEntries().filter(({ owner }) => {
          if (owner.kind !== 'extension') return true
          const revision = runtime.repository.getExtensionRevision(owner.revisionId)
          return revision !== undefined && runtime.extensionService.revisionFormat(revision) === 'current'
        }),
      },
      workTreeOrder: runtime.repository.getWorkTreeOrder(),
      channelListView: readChannelListView(
        { get: (key) => runtime.repository.getSystemSetting(key) },
        { channelIds: new Set(channels.map(({ id }) => id)), agentIds },
      ),
      dynamic: [...agentIds].flatMap((agentId) => projectDynamicInventory(runtime, agentId)),
      // A deleted agent's creation tasks stay as history but leave the Workshop with the agent.
      authoringTasks: runtime.repository
        .listAuthoringTasks()
        .filter((task) => agentIds.has(task.agentId))
        .map((task) => projectAuthoringTask(runtime, task, attemptsByTask.get(task.id) ?? [])),
      subConversations: snapshotSubConversations(runtime).filter((conversation) => agentIds.has(conversation.agentId)),
      scheduledTasks: runtime.scheduledTasks.list(),
      extensionRequests: projectExtensionRequests(runtime, 'pending'),
    })
  }
}

const installTransitionProjection = (
  transition: ExtensionInstallTransition | undefined,
): Pick<HostApiResponse<'snapshot'>['extensions'][number], 'installTransition'> =>
  transition === undefined
    ? {}
    : {
        installTransition: {
          extensionRevisionId: transition.extensionRevisionId,
          state: transition.state,
          ...(transition.message === undefined ? {} : { message: transition.message }),
          since: transition.since,
        },
      }

const activationTransitionsProjection = (
  transitions: readonly ExtensionActivationTransition[],
): Pick<HostApiResponse<'snapshot'>['extensions'][number], 'activationTransitions'> =>
  transitions.length === 0
    ? {}
    : {
        activationTransitions: transitions.map((transition) => ({
          agentId: transition.agentId,
          target: transition.target,
          ...(transition.extensionRevisionId === undefined
            ? {}
            : { extensionRevisionId: transition.extensionRevisionId }),
          state: transition.state,
          ...(transition.message === undefined ? {} : { message: transition.message }),
          since: transition.since,
        })),
      }

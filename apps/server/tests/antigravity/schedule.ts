import type { ChannelRuntime } from '@nekro-nxt/channel-runtime'
import type { SqliteCoreRepository } from '@nekro-nxt/storage-sqlite'
import { ExtensionJobScheduler, scheduledJob } from '../../src/extension-jobs.js'
import { ScheduledTasks, type ScheduledTasksOptions } from '../../src/scheduled-tasks.js'
// Only the scripted peer can request a clock. Nothing starts a timer or submits a paid background prompt.
export function trialSchedule(
  repository: SqliteCoreRepository,
  now: () => number,
  nextId: () => string,
  deliver: ChannelRuntime['fireExtensionJob'],
) {
  const fire: ScheduledTasksOptions['fire'] = async (job) => ((await deliver(job)) ? 'fired' : 'not-delivered')
  const extensionName = () => undefined
  const tasks = new ScheduledTasks({
    repository,
    fire,
    now,
    nextId,
    extensionName,
    extensionActive: () => false,
    agentLive: (id) => !!repository.getAgent(id),
  })
  const scheduler = new ExtensionJobScheduler({
    now,
    fire,
    extensionName,
    active: (job) => job.extensionId === null,
    due: (at, limit) => repository.listDueExtensionJobs(at, limit).flatMap((row) => scheduledJob(row) ?? []),
    advance: (input) => repository.recordExtensionJobFired({ ...input, nextRunAt: input.nextRunAt ?? null }),
  })
  return { tasks, scheduler, now }
}

import type { AgentSessionDriver } from '@nekro-nxt/channel-runtime'
import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { type ScheduledTasks, parseTaskSchedule } from '../scheduled-tasks.js'
import type { Execute } from './tools.js'

export function registerSchedule(
  server: McpServer,
  owner: Parameters<AgentSessionDriver['createSession']>[0],
  schedule: { tasks: ScheduledTasks; now: () => number },
  invoke: (
    name: string,
    action: Parameters<Execute>[1],
    args?: unknown,
  ) => Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean }>,
) {
  const { agentId, channelId } = owner
  const actor = { kind: 'agent' as const, channelId, agentId }
  const { tasks, now } = schedule
  const fields = {
    at: z.string().optional(),
    delayMinutes: z.number().positive().optional(),
    cron: z.string().optional(),
    timezone: z.string().optional(),
  }
  const taskId = z.string().min(1)
  const label = z.string().trim().min(1)
  const note = z.string().optional()
  const view = (task: ReturnType<ScheduledTasks['create']>) => ({
    taskId: task.id,
    label: task.label,
    note: task.note,
    state: task.state,
    schedule: task.schedule,
    nextRunAt: task.nextRunAt,
  })
  server.registerTool(
    'schedule_create',
    {
      description: '在本频道创建定时任务。at、delayMinutes、cron 任选一个。',
      inputSchema: z.strictObject({ ...fields, label, note }),
    },
    (args) =>
      invoke(
        'schedule_create',
        () =>
          JSON.stringify(
            view(
              tasks.create({
                agentId,
                channelId,
                label: args.label,
                ...(args.note === undefined ? {} : { note: args.note }),
                schedule: parseTaskSchedule(args, now()),
              }),
            ),
          ),
        args,
      ),
  )
  server.registerTool('schedule_list', { description: '查看本频道的定时任务。', inputSchema: z.strictObject({}) }, () =>
    invoke('schedule_list', () => JSON.stringify(tasks.list({ agentId, channelId }).map(view))),
  )
  server.registerTool(
    'schedule_update',
    {
      description: '修改当前频道的定时任务。',
      inputSchema: z.strictObject({ ...fields, taskId, label: label.optional(), note }),
    },
    (args) =>
      invoke(
        'schedule_update',
        () =>
          JSON.stringify(
            view(
              tasks.update(actor, args.taskId, {
                ...(args.label ? { label: args.label } : {}),
                ...(args.note === undefined ? {} : { note: args.note }),
                ...(args.at !== undefined ||
                args.delayMinutes !== undefined ||
                args.cron !== undefined ||
                args.timezone !== undefined
                  ? { schedule: parseTaskSchedule(args, now()) }
                  : {}),
              }),
            ),
          ),
        args,
      ),
  )
  for (const [name, description, action] of [
    ['schedule_pause', '暂停任务。', (id: string) => view(tasks.pause(actor, id))],
    ['schedule_resume', '恢复任务。', (id: string) => view(tasks.resume(actor, id))],
    [
      'schedule_delete',
      '删除任务。',
      (id: string) => {
        tasks.delete(actor, id)
        return '已删除。'
      },
    ],
    ['schedule_run_now', '立即触发一次任务。', async (id: string) => (await tasks.run(actor, id)).woke],
  ] as const)
    server.registerTool(name, { description, inputSchema: z.strictObject({ taskId }) }, (args) =>
      invoke(name, async () => JSON.stringify(await action(args.taskId)), args),
    )
}

import { DatabaseSync } from 'node:sqlite'
import type { AgentSessionDriver } from '@nekro-nxt/channel-runtime'
import { isSessionCompatibleRevision } from '@nekro-nxt/channel-runtime'
import {
  AntigravityChildActivitySchema,
  type AntigravityChildActivity,
  type SubConversationId,
  AdmissionIdSchema,
  AgentRevisionIdSchema,
  ChannelEventIdSchema,
  type AdmissionId,
  type ChannelId,
  type EpisodeId,
} from '@nekro-nxt/contracts'
import type { SqliteCoreRepository } from './index.js'
import { z } from 'zod'

type Opening = Parameters<AgentSessionDriver['createSession']>[0]
type Admission = Parameters<AgentSessionDriver['admit']>[0]

/** The Core database owns messages and receipts. This journal owns only ACP mappings and its inbox. */
export class AcpJournal {
  private readonly db: DatabaseSync
  constructor(
    filename: string,
    private readonly repository: SqliteCoreRepository,
  ) {
    this.db = new DatabaseSync(filename)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions(
        episode TEXT PRIMARY KEY, channel TEXT NOT NULL, revision TEXT NOT NULL, remote TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS inbox(
        id TEXT PRIMARY KEY, episode TEXT NOT NULL REFERENCES sessions(episode), events TEXT NOT NULL, context TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('queued','submitted','completed','cancelled','uncertain'))
      );
      CREATE TABLE IF NOT EXISTS child_activity(
        id TEXT PRIMARY KEY, episode TEXT NOT NULL REFERENCES sessions(episode) ON DELETE CASCADE, detail TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS inbox_episode_state ON inbox(episode,state);
      UPDATE inbox SET state='uncertain' WHERE state='submitted';
    `)
  }

  saveChild(id: SubConversationId, episode: EpisodeId, detail: AntigravityChildActivity) {
    this.db
      .prepare(
        'INSERT INTO child_activity(id,episode,detail) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET detail=excluded.detail WHERE episode=excluded.episode',
      )
      .run(id, episode, JSON.stringify(AntigravityChildActivitySchema.parse(detail)))
  }
  readChild(id: SubConversationId, episode: EpisodeId) {
    const data = this.db.prepare('SELECT detail FROM child_activity WHERE id=? AND episode=?').get(id, episode)?.[
      'detail'
    ]
    return typeof data === 'string' ? AntigravityChildActivitySchema.parse(JSON.parse(data)) : undefined
  }
  forgetChild(id: SubConversationId) {
    this.db.prepare('DELETE FROM child_activity WHERE id=?').run(id)
  }
  purge(channel: ChannelId) {
    this.db.prepare('DELETE FROM inbox WHERE episode IN (SELECT episode FROM sessions WHERE channel=?)').run(channel)
    this.db.prepare('DELETE FROM sessions WHERE channel=?').run(channel)
  }
  close() {
    this.db.close()
  }

  resolve(input: Opening) {
    const revision = this.repository.getAgentRevision(input.agentRevisionId)
    if (!revision || revision.agentId !== input.agentId) throw new Error('找不到 Antigravity 会话固定的智能体版本。')
    const row = this.db.prepare('SELECT * FROM sessions WHERE episode=?').get(input.episodeId)
    if (!row) {
      if (this.repository.getEpisode(input.episodeId)?.status === 'active') throw new Error('恢复时缺少原会话记录。')
      return { model: revision.model, previous: undefined }
    }
    if (row['channel'] !== input.channelId) throw new Error('原会话不属于当前频道。')
    if (row['revision'] !== input.agentRevisionId) {
      // A crash between the journal CAS and Core's commit may only reconcile compatible revisions.
      const saved = this.repository.getAgentRevision(AgentRevisionIdSchema.parse(row['revision']))
      if (!saved || !isSessionCompatibleRevision(saved, revision)) throw new Error('原会话不属于当前智能体版本。')
      this.db.prepare('UPDATE sessions SET revision=? WHERE episode=?').run(revision.id, input.episodeId)
    }
    return { model: revision.model, previous: z.string().min(1).parse(row['remote']) }
  }

  replaceMissing(input: Opening, previous: string, remote: string) {
    // A missing remote does not invalidate local delivery receipts or the durable queue.
    if (
      previous === remote ||
      this.db
        .prepare('UPDATE sessions SET remote=? WHERE episode=? AND channel=? AND revision=? AND remote=?')
        .run(remote, input.episodeId, input.channelId, input.agentRevisionId, previous).changes !== 1
    )
      throw new Error('原会话记录已变化，停止恢复。')
  }

  bind(input: Opening, remote: string) {
    this.db.exec('BEGIN')
    try {
      this.db
        .prepare('INSERT INTO sessions VALUES (?,?,?,?)')
        .run(input.episodeId, input.channelId, input.agentRevisionId, remote)
      if (input.handoff) {
        const prior = this.repository.getEpisode(input.handoff.fromEpisodeId)
        if (!prior || prior.channelId !== input.channelId || prior.agentId !== input.agentId)
          throw new Error('无法交接其他频道或智能体的输入。')
        this.db.prepare("UPDATE inbox SET episode=? WHERE episode=? AND state='queued'").run(input.episodeId, prior.id)
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  queuedEvents(episode: EpisodeId) {
    const rows = this.db.prepare("SELECT events FROM inbox WHERE episode=? AND state='queued'").all(episode)
    return new Set(
      rows.flatMap((row) => z.array(ChannelEventIdSchema).parse(JSON.parse(z.string().parse(row['events'])))),
    )
  }

  revise(input: Parameters<AgentSessionDriver['applyCompatibleRevision']>[0]) {
    const { previousRevision, targetRevision, episodeId } = input
    if (!isSessionCompatibleRevision(previousRevision, targetRevision)) throw new Error('当前版本需要换代。')
    const changed = this.db
      .prepare('UPDATE sessions SET revision=? WHERE episode=? AND revision=?')
      .run(targetRevision.id, episodeId, previousRevision.id)
    if (changed.changes !== 1) throw new Error('原会话版本不一致。')
  }

  accept(episode: EpisodeId, input: Admission) {
    const events = JSON.stringify(input.events.map((e) => e.id))
    const context = JSON.stringify({
      mode: input.mode,
      replyRequired: input.replyRequired,
      triggerEventId: input.triggerEventId,
      wakeNote: input.wakeNote,
      annotations: [...(input.annotations ?? [])],
    })
    const inserted = this.db
      .prepare("INSERT INTO inbox VALUES (?,?,?,?,'queued') ON CONFLICT(id) DO NOTHING")
      .run(input.admissionId, episode, events, context)
    if (inserted.changes === 1) return true
    if (
      !this.db
        .prepare('SELECT id FROM inbox WHERE id=? AND episode=? AND events=?')
        .get(input.admissionId, episode, events)
    )
      throw new Error('重复的收录编号对应了其他消息。')
    return false
  }

  hasSubmitted(episode: EpisodeId) {
    return !!this.db.prepare("SELECT 1 FROM inbox WHERE episode=? AND state!='queued' LIMIT 1").get(episode)
  }

  uncertainCount(episode: EpisodeId) {
    return Number(
      this.db.prepare("SELECT COUNT(*) AS total FROM inbox WHERE episode=? AND state='uncertain'").get(episode)?.[
        'total'
      ],
    )
  }

  state(episode: EpisodeId, id: AdmissionId) {
    return this.db.prepare('SELECT state FROM inbox WHERE id=? AND episode=?').get(id, episode)?.['state']
  }

  // A single prompt may cover several durable admissions. Never leave a half-submitted batch on restart.
  markBatch(ids: readonly AdmissionId[], state: 'submitted' | 'completed' | 'cancelled' | 'uncertain') {
    if (ids.length === 1) return this.mark(ids[0]!, state)
    this.db.exec('BEGIN')
    try {
      for (const id of ids) this.mark(id, state)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  mark(id: AdmissionId, state: 'submitted' | 'completed' | 'cancelled' | 'uncertain') {
    const expected = state === 'submitted' ? 'queued' : 'submitted'
    const result = this.db
      .prepare(
        "UPDATE inbox SET state=?,context=CASE WHEN ?='submitted' THEN '{}' ELSE context END WHERE id=? AND state=?",
      )
      .run(state, state, id, expected)
    if (result.changes !== 1) throw new Error('收件箱状态已变化。')
  }

  // Rebuild the inbox from its channel facts. Never replay a submitted prompt on uncertainty.
  pending(input: Opening, localId: string): Admission[] {
    const binding = this.repository.getBinding(input.channelId)
    if (!binding || binding.agentId !== input.agentId) throw new Error('频道绑定已改变。')
    return this.db
      .prepare("SELECT id,events,context FROM inbox WHERE episode=? AND state='queued' ORDER BY rowid")
      .all(input.episodeId)
      .map((row) => {
        const ids = z
          .array(ChannelEventIdSchema)
          .nonempty()
          .parse(JSON.parse(z.string().parse(row['events'])))
        const events = ids.map((id) => {
          const event = this.repository.getChannelEvent(id)
          if (event?.channelId !== input.channelId) throw new Error('待处理消息与频道不匹配。')
          return event
        })
        const context = z
          .object({
            mode: z.enum(['inject', 'followup']).optional(),
            replyRequired: z.boolean(),
            triggerEventId: ChannelEventIdSchema.optional(),
            wakeNote: z.string().optional(),
            annotations: z.array(
              z.tuple([ChannelEventIdSchema, z.array(z.object({ label: z.string(), text: z.string() }))]),
            ),
          })
          .parse(JSON.parse(z.string().parse(row['context'])))
        return {
          dshSessionId: localId,
          admissionId: AdmissionIdSchema.parse(row['id']),
          events,
          mode: context.mode ?? 'followup',
          replyRequired: context.replyRequired,
          ...(context.triggerEventId && ids.includes(context.triggerEventId)
            ? { triggerEventId: context.triggerEventId }
            : {}),
          annotations: new Map(context.annotations),
          ...(context.wakeNote === undefined ? {} : { wakeNote: context.wakeNote }),
        }
      })
  }
}

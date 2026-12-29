import { DatabaseSync } from 'node:sqlite'
import type { AgentSessionDriver } from '@nekro-nxt/channel-runtime'
import { isTriggered } from '@nekro-nxt/channel-runtime'
import { AdmissionIdSchema, ChannelEventIdSchema, type AdmissionId, type EpisodeId } from '@nekro-nxt/contracts'
import type { SqliteCoreRepository } from '@nekro-nxt/storage-sqlite'
import { z } from 'zod'

type Opening = Parameters<AgentSessionDriver['createSession']>[0]
type Admission = Parameters<AgentSessionDriver['admit']>[0]

/** Only used in a disposable trial. The product database still owns events, bindings, admissions and outbox. */
export class TrialJournal {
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
        id TEXT PRIMARY KEY, episode TEXT NOT NULL REFERENCES sessions(episode), events TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('queued','submitted','completed','cancelled','uncertain'))
      );
      UPDATE inbox SET state='uncertain' WHERE state='submitted';
    `)
  }

  close() {
    this.db.close()
  }

  resolve(input: Opening) {
    const revision = this.repository.getAgentRevision(input.agentRevisionId)
    if (!revision || revision.agentId !== input.agentId) throw new Error('找不到试验会话固定的智能体版本。')
    const prompt = revision.persona
    const row = this.db.prepare('SELECT * FROM sessions WHERE episode=?').get(input.episodeId)
    if (!row) {
      if (this.repository.getEpisode(input.episodeId)?.status === 'active') throw new Error('恢复时缺少原会话记录。')
      return { prompt, previous: undefined }
    }
    if (row['channel'] !== input.channelId || row['revision'] !== input.agentRevisionId)
      throw new Error('原会话不属于当前频道或版本。')
    return { prompt, previous: z.string().min(1).parse(row['remote']) }
  }

  bind(input: Opening, remote: string) {
    this.db
      .prepare('INSERT INTO sessions VALUES (?,?,?,?)')
      .run(input.episodeId, input.channelId, input.agentRevisionId, remote)
  }

  accept(episode: EpisodeId, input: Admission) {
    const events = JSON.stringify(input.events.map((e) => e.id))
    const inserted = this.db
      .prepare("INSERT INTO inbox VALUES (?,?,?,'queued') ON CONFLICT(id) DO NOTHING")
      .run(input.admissionId, episode, events)
    if (inserted.changes === 1) return true
    if (
      !this.db
        .prepare('SELECT id FROM inbox WHERE id=? AND episode=? AND events=?')
        .get(input.admissionId, episode, events)
    )
      throw new Error('重复的收录编号对应了其他消息。')
    return false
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

  mark(id: AdmissionId, state: 'submitted' | 'completed' | 'cancelled' | 'uncertain') {
    const expected = state === 'submitted' ? 'queued' : 'submitted'
    const result = this.db.prepare('UPDATE inbox SET state=? WHERE id=? AND state=?').run(state, id, expected)
    if (result.changes !== 1) throw new Error('收件箱状态已变化。')
  }

  // Rebuild the synthetic text inbox from its channel facts. Never replay a submitted prompt on uncertainty.
  pending(input: Opening, localId: string): Admission[] {
    const binding = this.repository.getBinding(input.channelId)
    if (!binding || binding.agentId !== input.agentId) throw new Error('试验频道绑定已改变。')
    return this.db
      .prepare("SELECT id,events FROM inbox WHERE episode=? AND state='queued' ORDER BY rowid")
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
        return {
          dshSessionId: localId,
          admissionId: AdmissionIdSchema.parse(row['id']),
          events,
          mode: 'followup',
          replyRequired: events.some((e) => isTriggered(binding, e)),
        }
      })
  }
}

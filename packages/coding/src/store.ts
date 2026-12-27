/**
 * What the agents got to do, and which projects the owner lets them have.
 * @module @nyx-os/coding/store
 */

import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import type { CodingJob, JobChange, JobState } from './types.ts'

const COLUMNS = {
  origin: 'origin', commit: 'landed_commit', agent: 'agent', project: 'project', task: 'task', sessionId: 'session_id', state: 'state', report: 'report', branch: 'branch', changed: 'changed',
  note: 'note', usd: 'usd', given: 'given', startedAt: 'started_at', endedAt: 'ended_at',
} as const satisfies Record<Exclude<keyof CodingJob, 'id'>, string>
const KEPT = 200

const read = (row: Record<string, SQLOutputValue>): CodingJob => ({
  origin: String(row.origin), commit: String(row.landed_commit), id: String(row.id), agent: String(row.agent), project: String(row.project), task: String(row.task), sessionId: String(row.session_id), state: String(row.state) as JobState,
  report: String(row.report), branch: String(row.branch), changed: String(row.changed), note: String(row.note), usd: Number(row.usd), given: String(row.given),
  startedAt: Number(row.started_at), endedAt: Number(row.ended_at),
})

export class CodingStore {
  private readonly db: DatabaseSync

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    if (path !== ':memory:') chmodSync(path, 0o600)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS coding_jobs (
        id TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        project TEXT NOT NULL,
        task TEXT NOT NULL,
        session_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('working', 'done', 'stopped', 'failed')),
        report TEXT NOT NULL DEFAULT '',
        branch TEXT NOT NULL DEFAULT '',
        changed TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        usd REAL NOT NULL DEFAULT 0,
        given TEXT NOT NULL DEFAULT '',
        started_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS coding_may_have (
        agent TEXT NOT NULL,
        project TEXT NOT NULL,
        since INTEGER NOT NULL,
        PRIMARY KEY (agent, project)
      ) STRICT;
    `)
    const columns = new Set(this.db.prepare('PRAGMA table_info(coding_jobs)').all().map(column => column.name))
    if (!columns.has('landed_commit')) this.db.exec("ALTER TABLE coding_jobs ADD COLUMN landed_commit TEXT NOT NULL DEFAULT ''")
    if (!columns.has('origin')) this.db.exec("ALTER TABLE coding_jobs ADD COLUMN origin TEXT NOT NULL DEFAULT ''")
    this.db.exec("UPDATE coding_jobs SET origin = session_id WHERE origin = ''")
  }

  add(job: Pick<CodingJob, 'agent' | 'project' | 'task' | 'sessionId'>, now: number): CodingJob {
    const id = `job_${randomBytes(4).toString('hex')}`
    this.db.prepare('INSERT INTO coding_jobs (id, agent, project, task, session_id, origin, state, started_at) VALUES (?, ?, ?, ?, ?, ?, \'working\', ?)').run(id, job.agent, job.project, job.task, job.sessionId, job.sessionId, now)
    this.db.prepare('DELETE FROM coding_jobs WHERE state != \'working\' AND id NOT IN (SELECT id FROM coding_jobs ORDER BY started_at DESC LIMIT ?)').run(KEPT)
    return this.need(id)
  }

  change(id: string, change: JobChange): CodingJob {
    const names = Object.keys(change) as (keyof typeof COLUMNS)[]
    if (names.length > 0) this.db.prepare(`UPDATE coding_jobs SET ${names.map(name => `${COLUMNS[name]} = ?`).join(', ')} WHERE id = ?`).run(...names.map(name => change[name] ?? null), id)
    return this.need(id)
  }

  get(id: string): CodingJob | undefined {
    const row = this.db.prepare('SELECT * FROM coding_jobs WHERE id = ?').get(id)
    return row === undefined ? undefined : read(row)
  }

  need(id: string): CodingJob {
    const job = this.get(id)
    if (job === undefined) throw new Error(`There is no job "${id}". See op: list.`)
    return job
  }

  list(limit: number = 20): CodingJob[] { return this.db.prepare('SELECT * FROM coding_jobs ORDER BY started_at DESC, rowid DESC LIMIT ?').all(limit).map(read) }

  mayHave(agent: string, project: string): boolean { return this.db.prepare('SELECT 1 FROM coding_may_have WHERE agent = ? AND project = ?').get(agent, project) !== undefined }
  letHave(agent: string, project: string, now: number): void { this.db.prepare('INSERT OR IGNORE INTO coding_may_have (agent, project, since) VALUES (?, ?, ?)').run(agent, project, now) }
  forget(agent: string): void { this.db.prepare('DELETE FROM coding_may_have WHERE agent = ?').run(agent) }

  close(): void { this.db.close() }
}

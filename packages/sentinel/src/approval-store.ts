/**
 * Approvals on disk, so that a question survives a restart and an approved step runs at most once.
 *
 * pending → approved → started → finished. Every change names the state it expects, so only one of two answers
 * wins, and only one attempt can start a step.
 * @module @nyx-os/sentinel/approval-store
 */

import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { MarkStore, OutsideMark } from './camel-shield.ts'

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled' | 'started' | 'finished'

export interface ApprovalRecord {
  readonly code: string
  readonly sessionId: string
  /** The run and tool call that asked. Empty for a question from outside a run. */
  readonly runId: string
  readonly callId: string
  readonly toolName: string
  readonly argsHash: string
  readonly reason: string
  readonly detail: string
  readonly status: ApprovalStatus
  /** The question may outlive this process, because its run goes on after a restart. */
  readonly durable: boolean
  readonly createdAt: number
  readonly expiresAt: number
  readonly decidedAt: number
  readonly decidedBy: string
  /** What the owner's device signed, for a step that needs that. */
  readonly proof: string
}

const COLUMNS = `code, session_id AS sessionId, run_id AS runId, call_id AS callId, tool_name AS toolName, args_hash AS argsHash,
  reason, detail, status, durable, created_at AS createdAt, expires_at AS expiresAt, decided_at AS decidedAt, decided_by AS decidedBy, proof`

function toRecord(row: unknown): ApprovalRecord | undefined {
  if (row === undefined) return undefined
  const record = row as Omit<ApprovalRecord, 'durable'> & { durable: number }
  return { ...record, durable: record.durable === 1 }
}

export class ApprovalStore implements MarkStore {
  private readonly db: DatabaseSync

  constructor(path: string = ':memory:') {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    if (path !== ':memory:') chmodSync(path, 0o600)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS approvals (
        code TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        reason TEXT NOT NULL,
        detail TEXT NOT NULL,
        status TEXT NOT NULL,
        durable INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER NOT NULL DEFAULT 0,
        decided_by TEXT NOT NULL DEFAULT '',
        proof TEXT NOT NULL DEFAULT ''
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS outside_marks (key TEXT PRIMARY KEY, source TEXT NOT NULL, rule TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_approvals_call ON approvals(run_id, call_id) WHERE call_id <> '';
      CREATE INDEX IF NOT EXISTS idx_approvals_created ON approvals(created_at DESC);
    `)
    // A file from before steps could be signed.
    if (!this.db.prepare('PRAGMA table_info(approvals)').all().some(column => column.name === 'proof')) this.db.exec("ALTER TABLE approvals ADD COLUMN proof TEXT NOT NULL DEFAULT ''")
  }

  load(): [string, OutsideMark][] {
    // A conversation that was left for half a year starts with its transcript again.
    this.db.prepare("DELETE FROM outside_marks WHERE at < ? AND key NOT LIKE 'plan:%' AND key NOT LIKE 'project:%' AND key NOT LIKE 'item:%'").run(Date.now() - 180 * 86_400_000)
    return (this.db.prepare('SELECT key, source, rule, at FROM outside_marks').all() as unknown as ({ key: string } & OutsideMark)[]).map(({ key, source, rule, at }) => [key, { source, rule, at }])
  }
  save(key: string, { source, rule, at }: OutsideMark): void { this.db.prepare('INSERT OR REPLACE INTO outside_marks (key, source, rule, at) VALUES (?, ?, ?, ?)').run(key, source, rule, at) }
  remove(key: string): void { this.db.prepare('DELETE FROM outside_marks WHERE key = ?').run(key) }

  close(): void {
    this.db.close()
  }

  add(input: Omit<ApprovalRecord, 'code' | 'status' | 'decidedAt' | 'decidedBy' | 'proof'>): ApprovalRecord {
    // Old answers are kept for a month. The audit chain keeps the decision itself for good.
    this.db.prepare('DELETE FROM approvals WHERE created_at < ?').run(input.createdAt - 30 * 86_400_000)
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO approvals (code, session_id, run_id, call_id, tool_name, args_hash, reason, detail, status, durable, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
    `)
    for (let tries = 0; tries < 20; tries += 1) {
      const code = randomBytes(3).toString('hex').toUpperCase()
      const made = insert.run(
        code, input.sessionId, input.runId, input.callId, input.toolName, input.argsHash,
        input.reason, input.detail, input.durable ? 1 : 0, input.createdAt, input.expiresAt,
      )
      if (Number(made.changes) > 0) return { ...input, code, status: 'pending', decidedAt: 0, decidedBy: '', proof: '' }
    }
    throw new Error('Could not record the approval request.')
  }

  get(code: string): ApprovalRecord | undefined {
    return toRecord(this.db.prepare(`SELECT ${COLUMNS} FROM approvals WHERE code = ?`).get(code))
  }

  forCall(runId: string, callId: string): ApprovalRecord | undefined {
    if (callId === '') return undefined
    return toRecord(this.db.prepare(`SELECT ${COLUMNS} FROM approvals WHERE run_id = ? AND call_id = ?`).get(runId, callId))
  }

  list(status: ApprovalStatus | undefined, limit: number): ApprovalRecord[] {
    const rows = status === undefined
      ? this.db.prepare(`SELECT ${COLUMNS} FROM approvals ORDER BY created_at DESC LIMIT ?`).all(limit)
      : this.db.prepare(`SELECT ${COLUMNS} FROM approvals WHERE status = ? ORDER BY created_at LIMIT ?`).all(status, limit)
    return rows.map(row => toRecord(row)).filter((row): row is ApprovalRecord => row !== undefined)
  }

  /** Keep what the owner's device signed, as long as the question is open. */
  keepProof(code: string, proof: string): void { this.db.prepare("UPDATE approvals SET proof = ? WHERE code = ? AND status = 'pending'").run(proof, code) }

  /** Move from one state to the next. Returns false when it was in another state already. */
  move(code: string, from: ApprovalStatus, to: ApprovalStatus, by: string = '', now: number = Date.now()): boolean {
    const moved = from === 'pending'
      ? this.db.prepare(`UPDATE approvals SET status = ?, decided_at = ?, decided_by = ?
          WHERE code = ? AND status = 'pending' AND (? NOT IN ('approved', 'denied') OR expires_at > ?)`).run(to, now, by, code, to, now)
      : this.db.prepare('UPDATE approvals SET status = ? WHERE code = ? AND status = ?').run(to, code, from)
    return Number(moved.changes) > 0
  }
}

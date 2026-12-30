/**
 * One turn of Nyx is a run. Runs are on disk, so that a turn goes on after a restart, and their events are kept in
 * memory for a while, so that any device can join a running answer from the start.
 * @module @nyx-os/agent/runs
 */

import type { DatabaseSync } from 'node:sqlite'
import { RECEIPT_CONFLICT } from './receipt.ts'
import { openPrivateDatabase } from '@nyx-os/kernel'

/** `waiting` means that the run needs the owner's answer to a question. */
export type RunStatus = 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'stopped' | 'interrupted'

export const OPEN_RUN_STATUSES: readonly RunStatus[] = ['queued', 'running', 'waiting']

export interface RunRecord {
  readonly id: string
  /** The run that started this one, when a helper works for another run. */
  readonly parentId: string
  readonly sessionId: string
  readonly actor: string
  /** The start of the message that began the run. */
  readonly title: string
  readonly status: RunStatus
  readonly durable: boolean
  readonly steps: number
  readonly toolCalls: number
  readonly error: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly endedAt: number
}

/** What is needed to go on after a restart. */
export interface StoredRun extends RunRecord {
  readonly requestJson: string
  readonly messageSaved: boolean
  readonly resumes: number
  /** How many of them found her only waiting for the owner. */
  readonly waited: number
}

const COLUMNS = `id, parent_id AS parentId, session_id AS sessionId, actor, title, status, durable, steps, tool_calls AS toolCalls,
  error, created_at AS createdAt, updated_at AS updatedAt, ended_at AS endedAt`
const STORED_COLUMNS = `${COLUMNS}, request_json AS requestJson, message_saved AS messageSaved, resumes, waited`

type Row = Record<string, unknown>
const toRun = (row: unknown): RunRecord => ({ ...(row as RunRecord), durable: (row as Row).durable === 1 })
const toStoredRun = (row: unknown): StoredRun => ({ ...(row as StoredRun), durable: (row as Row).durable === 1, messageSaved: (row as Row).messageSaved === 1 })

export class RunStore {
  private readonly db: DatabaseSync
  private closed = false

  constructor(path: string = ':memory:') {
    this.db = openPrivateDatabase(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        client_key TEXT UNIQUE,
        parent_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        title TEXT NOT NULL,
        request_json TEXT NOT NULL,
        status TEXT NOT NULL,
        durable INTEGER NOT NULL,
        message_saved INTEGER NOT NULL DEFAULT 0,
        resumes INTEGER NOT NULL DEFAULT 0,
        steps INTEGER NOT NULL DEFAULT 0,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        error TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_runs_created ON runs(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
    `)
    const columns = this.db.prepare('PRAGMA table_info(runs)').all()
    if (!columns.some(({ name }) => name === 'request_digest')) this.db.exec('ALTER TABLE runs ADD COLUMN request_digest TEXT')
    if (!columns.some(({ name }) => name === 'waited')) this.db.exec('ALTER TABLE runs ADD COLUMN waited INTEGER NOT NULL DEFAULT 0')
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  add(input: {
    readonly id: string
    readonly clientKey?: string
    readonly digest?: string
    readonly parentId?: string
    readonly sessionId: string
    readonly actor: string
    readonly title: string
    readonly requestJson: string
    readonly durable: boolean
    readonly now: number
  }): RunRecord {
    this.db.prepare(`
      INSERT INTO runs (id, client_key, request_digest, parent_id, session_id, actor, title, request_json, status, durable, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
    `).run(
      input.id, input.clientKey ?? null, input.digest ?? null, input.parentId ?? '', input.sessionId, input.actor, input.title.slice(0, 200),
      input.requestJson, input.durable ? 1 : 0, input.now, input.now,
    )
    const run = this.get(input.id)
    if (run === undefined) throw new Error('Could not record the run.')
    return run
  }

  get(id: string): RunRecord | undefined {
    const row = this.db.prepare(`SELECT ${COLUMNS} FROM runs WHERE id = ?`).get(id)
    return row === undefined ? undefined : toRun(row)
  }

  /** The run that a device started with this key, so that sending a message twice starts one run. */
  byClientKey(key: string, expected?: string): RunRecord | undefined {
    const row = this.db.prepare(`SELECT ${COLUMNS}, request_digest FROM runs WHERE client_key = ?`).get(key)
    if (!row) return undefined
    const { request_digest: digest, ...record } = row
    // Older receipts have no proof of the original payload. Never silently repeat the action.
    if (expected !== undefined && expected !== digest) throw new Error(RECEIPT_CONFLICT)
    return toRun(record)
  }

  list(options: { readonly sessionId?: string, readonly open?: boolean, readonly before?: number, readonly limit?: number } = {}): RunRecord[] {
    const where = ['created_at < ?']
    const args: (string | number)[] = [options.before ?? Number.MAX_SAFE_INTEGER]
    if (options.sessionId !== undefined) {
      where.push('session_id = ?')
      args.push(options.sessionId)
    }
    if (options.open === true) where.push('status IN (\'queued\', \'running\', \'waiting\')')
    args.push(Math.max(1, Math.min(200, options.limit ?? 50)))
    return this.db.prepare(`SELECT ${COLUMNS} FROM runs WHERE ${where.join(' AND ')} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...args).map(toRun)
  }

  listInterrupted(): StoredRun[] {
    return this.db.prepare(`SELECT ${STORED_COLUMNS} FROM runs WHERE status IN ('queued', 'running', 'waiting') ORDER BY created_at, rowid`)
      .all().map(toStoredRun)
  }

  setStatus(id: string, status: RunStatus, error: string = '', now: number = Date.now()): void {
    const ended = OPEN_RUN_STATUSES.includes(status) ? 0 : now
    this.db.prepare('UPDATE runs SET status = ?, error = ?, updated_at = ?, ended_at = ? WHERE id = ?').run(status, error.slice(0, 1000), now, ended, id)
  }

  /** Finish the whole group together. FULL also syncs prior answer frames in the same WAL.
   * Never finish a subset if a run disappeared or has already been closed. */
  complete(ids: readonly string[], now: number = Date.now()): void {
    if (!ids.length) return
    const completed = this.db.prepare(`
      WITH batch AS (SELECT value AS id FROM json_each(?)),
        active AS MATERIALIZED (SELECT id FROM runs WHERE id IN batch AND status IN ('running', 'waiting'))
      UPDATE runs SET status = 'done', error = '', updated_at = ?, ended_at = ?
      WHERE id IN active AND (SELECT count(*) FROM active) = ?
    `).run(JSON.stringify(ids), now, now, ids.length)
    if (completed.changes !== ids.length) throw new Error('The runs for this answer are no longer active.')
  }

  /** The message is in the conversation now, so its attachments needn't be kept twice. */
  markMessageSaved(id: string, requestJson: string): void {
    this.db.prepare('UPDATE runs SET message_saved = 1, request_json = ? WHERE id = ?').run(requestJson, id)
  }

  addStep(id: string, toolCalls: number, now: number = Date.now()): void {
    this.db.prepare('UPDATE runs SET steps = steps + 1, tool_calls = tool_calls + ?, updated_at = ? WHERE id = ?').run(toolCalls, now, id)
  }

  noteResume({ id, status }: RunRecord): void {
    this.db.prepare('UPDATE runs SET resumes = resumes + 1, waited = waited + ? WHERE id = ?').run(status === 'waiting' ? 1 : 0, id)
  }

  forgetSession(sessionId: string): void {
    this.db.prepare('DELETE FROM runs WHERE session_id = ?').run(sessionId)
  }
}

export interface RunStreamEvent<T> {
  /** Grows by one with every event of a run. A device gives the last one it saw to go on from there. */
  readonly seq: number
  readonly event: T
}

/** Streams of the runs in this process. */
export class RunHub<T extends { readonly type: string }> {
  private readonly streams = new Map<string, { firstSeq: number, events: RunStreamEvent<T>[], listeners: Set<(item: RunStreamEvent<T>) => void>, onEnd: Set<() => void>, ended: boolean }>()
  private readonly keepMs: number

  constructor(keepMs: number = 10 * 60_000) {
    this.keepMs = keepMs
  }

  /** After a restart a run gets a new `round`, so that its numbers go on above the ones that devices have seen. */
  open(runId: string, round: number = 0): void {
    this.streams.set(runId, { firstSeq: round * 1_000_000 + 1, events: [], listeners: new Set(), onEnd: new Set(), ended: false })
  }

  isWatched(runId: string): boolean {
    return (this.streams.get(runId)?.listeners.size ?? 0) > 0
  }

  /** The number of the last event of a run. Whoever joins after it hears only what is new. */
  lastSeq(runId: string): number {
    const stream = this.streams.get(runId)
    return stream === undefined ? 0 : stream.firstSeq + stream.events.length - 1
  }

  publish(runId: string, event: T): void {
    const stream = this.streams.get(runId)
    if (stream === undefined || stream.ended) return
    const item = { seq: stream.firstSeq + stream.events.length, event }
    stream.events.push(item)
    for (const listener of stream.listeners) listener(item)
  }

  /** The last event was published. Late devices can still read the whole stream for a while. */
  end(runId: string): void {
    const stream = this.streams.get(runId)
    if (stream === undefined || stream.ended) return
    stream.ended = true
    for (const done of stream.onEnd) done()
    stream.listeners.clear()
    stream.onEnd.clear()
    setTimeout(() => { this.streams.delete(runId) }, this.keepMs).unref()
  }

  /**
   * Send everything after `afterSeq`, and then what follows. Earlier text comes in one piece.
   * Returns `undefined` when this process doesn't know the run, for example after a restart.
   */
  follow(runId: string, afterSeq: number, listener: (item: RunStreamEvent<T>) => void, onEnd: () => void): (() => void) | undefined {
    const stream = this.streams.get(runId)
    if (stream === undefined) return undefined
    for (const item of joinDeltas(stream.events.filter(item => item.seq > afterSeq))) listener(item)
    if (stream.ended) {
      onEnd()
      return () => {}
    }
    stream.listeners.add(listener)
    stream.onEnd.add(onEnd)
    return () => {
      stream.listeners.delete(listener)
      stream.onEnd.delete(onEnd)
    }
  }
}

function joinDeltas<T extends { readonly type: string }>(items: readonly RunStreamEvent<T>[]): RunStreamEvent<T>[] {
  const out: RunStreamEvent<T>[] = []
  for (const item of items) {
    const last = out.at(-1)
    const delta = (item.event as { delta?: unknown }).delta
    const lastDelta = (last?.event as { delta?: unknown } | undefined)?.delta
    if (last !== undefined && last.event.type === item.event.type && typeof delta === 'string' && typeof lastDelta === 'string') {
      out[out.length - 1] = { seq: item.seq, event: { ...item.event, delta: lastDelta + delta } }
    } else {
      out.push(item)
    }
  }
  return out
}

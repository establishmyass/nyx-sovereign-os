/**
 * What became of each run: which model did it and how hard it thought, for which kind of work, what it cost, how it
 * ended, and what the second look or the owner said. It also remembers what a conversation began with.
 * @module @nyx-os/router/run-book
 */

import { createHash } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { openPrivateDatabase } from '@nyx-os/kernel'
import type { InferenceAttempt, ReasoningEffort } from '@nyx-os/llm'
import type { Judged } from './learning.ts'
import type { WorkKind } from './work.ts'

const KEEP_MS = 400 * 86_400_000
/** After so long a rest no provider has the conversation in its cache any more, so another choice costs nothing extra. */
const RESTED_MS = 6 * 3_600_000
/** So many of the newest judged runs are looked at. */
const LOOK_AT = 400

/**
 * - `met`, `not-yet`: what the second look said about a goal. `new`, `nothing-new`: whether a turn found anything.
 * - `went-on`: the owner went on to something else. `asked-again`, `corrected`, `stopped`: they weren't content.
 * - `gave-nothing`: the model went round in circles or sent nothing.
 */
export type RunVerdict = 'met' | 'not-yet' | 'new' | 'nothing-new' | 'went-on' | 'asked-again' | 'corrected' | 'stopped' | 'gave-nothing'

/** A turn that found something says little about whether it was good work, so that counts neither way. */
const IS_GOOD: Readonly<Record<RunVerdict, 0 | 1 | null>> = { 'met': 1, 'went-on': 1, 'new': null, 'not-yet': 0, 'nothing-new': 0, 'asked-again': 0, 'corrected': 0, 'stopped': 0, 'gave-nothing': 0 }

export type RunEnd = 'done' | 'failed' | 'stopped'

export interface RunBegin {
  readonly runId: string
  readonly sessionId: string
  readonly kind: WorkKind
  readonly route: string
  readonly effort: ReasoningEffort
  readonly why: string
  readonly words: string
  /** The owner changed their last message instead of writing a new one. */
  readonly isAgain: boolean
}

export interface RunOutcome {
  readonly destinations?: readonly string[]
  readonly at: number
  readonly kind: WorkKind
  readonly route: string
  readonly effort: ReasoningEffort
  readonly why: string
  readonly costUsd: number
  readonly ms: number
  readonly steps: number
  readonly ended: RunEnd | ''
  readonly verdict: RunVerdict | ''
}

export interface Begun {
  readonly usualRoute: string
  readonly route: string
  readonly effort: ReasoningEffort
  readonly why: string
}

type Row = Record<string, SQLOutputValue>

/** Only a print of the words is kept, to see whether the owner asks the same thing again. */
const printOf = (words: string): string => createHash('sha256').update(words.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()).digest('base64url').slice(0, 22)

export class RunBook {
  private readonly db: DatabaseSync
  /** The run that is open in a conversation, for what its models cost. */
  private readonly open = new Map<string, string>()

  constructor(path: string, now: number = Date.now()) {
    this.db = openPrivateDatabase(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS run_outcomes (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        route TEXT NOT NULL,
        effort TEXT NOT NULL,
        why TEXT NOT NULL DEFAULT '',
        print TEXT NOT NULL DEFAULT '',
        cost_usd REAL NOT NULL DEFAULT 0,
        ms INTEGER NOT NULL DEFAULT 0,
        steps INTEGER NOT NULL DEFAULT 0,
        ended TEXT NOT NULL DEFAULT '',
        verdict TEXT NOT NULL DEFAULT '',
        is_good INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS inference_attempts (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, origin TEXT NOT NULL,
        kinds TEXT NOT NULL, blocked INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS run_destinations (
        run_id TEXT NOT NULL,
        origin TEXT NOT NULL,
        PRIMARY KEY (run_id, origin)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS run_outcomes_by_session ON run_outcomes (session_id, at);
      CREATE INDEX IF NOT EXISTS run_outcomes_by_kind ON run_outcomes (kind, at) WHERE is_good IS NOT NULL;
      CREATE TABLE IF NOT EXISTS conversation_models (
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        usual_route TEXT NOT NULL,
        route TEXT NOT NULL,
        effort TEXT NOT NULL,
        why TEXT NOT NULL DEFAULT '',
        at INTEGER NOT NULL,
        PRIMARY KEY (session_id, kind)
      ) STRICT;
    `)
    this.db.prepare('DELETE FROM run_outcomes WHERE at < ?').run(now - KEEP_MS)
    this.db.exec('DELETE FROM run_destinations WHERE run_id NOT IN (SELECT id FROM run_outcomes)')
  }

  /** What this conversation began with for this kind of work, unless it has rested since. */
  begunWith(sessionId: string, kind: WorkKind, now: number): Begun | undefined {
    const row = this.db.prepare('SELECT * FROM conversation_models WHERE session_id = ? AND kind = ? AND at > ?').get(sessionId, kind, now - RESTED_MS) as Row | undefined
    return row === undefined ? undefined : { usualRoute: String(row.usual_route), route: String(row.route), effort: row.effort as ReasoningEffort, why: String(row.why) }
  }

  /** How hard this model thinks in this conversation already, for whatever work. */
  effortIn(sessionId: string, route: string, now: number): ReasoningEffort | undefined {
    const row = this.db.prepare('SELECT effort FROM conversation_models WHERE session_id = ? AND route = ? AND at > ? ORDER BY at DESC LIMIT 1').get(sessionId, route, now - RESTED_MS) as Row | undefined
    return row?.effort as ReasoningEffort | undefined
  }

  keepBegun(sessionId: string, kind: WorkKind, { usualRoute, route, effort, why }: Begun, now: number): void {
    this.db.prepare('DELETE FROM conversation_models WHERE at < ?').run(now - RESTED_MS)
    this.db.prepare('INSERT OR REPLACE INTO conversation_models (session_id, kind, usual_route, route, effort, why, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(sessionId, kind, usualRoute, route, effort, why, now)
  }

  begin({ runId, sessionId, kind, route, effort, why, words, isAgain }: RunBegin, now: number): void {
    // A turn for a goal is one piece of work, also when she had to be asked for her report.
    const id = kind === 'goal' || kind === 'repair' || kind === 'check' ? sessionId : runId
    const print = printOf(words)
    if (kind === 'chat') this.judgeByNext(sessionId, print, isAgain, id)
    this.db.prepare(`
      INSERT INTO run_outcomes (id, session_id, at, kind, route, effort, why, print) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET ended = ''
    `).run(id, sessionId, now, kind, route, effort, why, print)
    this.open.set(sessionId, id)
  }

  clearAttempts(): void {
    this.db.exec('BEGIN IMMEDIATE')
    try { this.db.exec('DELETE FROM inference_attempts; DELETE FROM run_destinations; COMMIT') }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  /** Count dispatch attempts. Never retain message bytes or an identifying query. */
  recordAttempt({ origin, kinds, blocked }: InferenceAttempt, at: number = Date.now()): void {
    if (URL.parse(origin)?.origin !== origin || !/^https?:\/\//.test(origin) || origin.length > 300) return
    const tags = [...new Set(kinds.filter(kind => ['text', 'audio', 'document', 'tool', 'image'].includes(kind)))].sort()
    this.db.prepare('INSERT INTO inference_attempts(at,origin,kinds,blocked) VALUES (?,?,?,?)').run(at, origin, tags.join(','), Number(blocked))
    this.db.prepare('DELETE FROM inference_attempts WHERE id <= (SELECT max(id) FROM inference_attempts) - 4096 OR at < ?').run(at - 30 * 86_400_000)
  }

  activity(now: number = Date.now()): {
    attempts: { origin: string, kinds: string[], blocked: boolean, requests: number, last: number }[]
    models: { route: string, effort: string, kind: string, judged: number, successful: number, totalUsd: number, avgMs: number }[]
  } {
    const since = now - 30 * 86_400_000
    this.db.prepare('DELETE FROM inference_attempts WHERE at < ?').run(since)
    const attempts = this.db.prepare(`SELECT origin,kinds,blocked,count(*) AS requests,max(at) AS last
      FROM inference_attempts GROUP BY origin,kinds,blocked ORDER BY last DESC LIMIT 100`).all()
    const models = this.db.prepare(`SELECT route,effort,kind, count(*) AS judged, sum(is_good) AS successful,
      sum(cost_usd) AS total, avg(ms) AS latency FROM run_outcomes
      WHERE at >= ? AND is_good IS NOT NULL AND ended != '' GROUP BY route,effort,kind ORDER BY max(at) DESC LIMIT 40`).all(since)
    return {
      attempts: attempts.map(a => ({origin:String(a.origin), kinds:String(a.kinds).split(','), blocked:!!a.blocked, requests:Number(a.requests), last:Number(a.last)})),
      models: models.map(m => ({route:String(m.route),effort:String(m.effort),kind:String(m.kind),judged:Number(m.judged),successful:Number(m.successful),totalUsd:Number(m.total),avgMs:Math.round(Number(m.latency))})),
    }
  }

  /** The original destinations stay accurate after editing a custom provider. Never store paths or credentials. */
  noteDestination(sessionId: string, origin: string): void {
    const id = this.open.get(sessionId)
    if (id === undefined || URL.parse(origin)?.origin !== origin || !/^https?:\/\//.test(origin)) return
    this.db.prepare('INSERT OR IGNORE INTO run_destinations (run_id, origin) VALUES (?, ?)').run(id, origin)
  }

  addCost(sessionId: string | undefined, usd: number): void {
    const id = sessionId === undefined ? undefined : this.open.get(sessionId)
    if (id !== undefined) this.db.prepare('UPDATE run_outcomes SET cost_usd = cost_usd + ? WHERE id = ?').run(usd, id)
  }

  /** @param route the one that answered, which isn't always the one that was asked. */
  end(sessionId: string, { ended, route, steps, ms, verdict }: { readonly ended: RunEnd, readonly route?: string, readonly steps: number, readonly ms: number, readonly verdict?: RunVerdict }): void {
    const id = this.open.get(sessionId)
    if (id === undefined) return
    this.open.delete(sessionId)
    this.db.prepare("UPDATE run_outcomes SET ended = ?, route = coalesce(nullif(?, ''), route), steps = steps + ?, ms = ms + ? WHERE id = ?").run(ended, route ?? '', steps, Math.round(ms), id)
    if (verdict !== undefined) this.write(id, verdict)
  }

  /** The newest run in a conversation, judged by the second look or by the owner. */
  judge(sessionId: string, verdict: RunVerdict): void {
    const last = this.last(sessionId)
    if (last !== undefined) this.write(String(last.id), verdict)
  }

  /** The owner's next message says how the answer before it was. */
  private judgeByNext(sessionId: string, print: string, isAgain: boolean, id: string): void {
    const last = this.last(sessionId)
    if (last === undefined || last.id === id || last.kind !== 'chat' || last.ended !== 'done' || last.verdict !== '') return
    this.write(String(last.id), isAgain || last.print === print ? 'asked-again' : 'went-on')
  }

  private last(sessionId: string): Row | undefined {
    return this.db.prepare('SELECT * FROM run_outcomes WHERE session_id = ? ORDER BY at DESC, rowid DESC LIMIT 1').get(sessionId) as Row | undefined
  }

  private write(id: string, verdict: RunVerdict): void {
    // Whoever puts a goal aside, or says that it is done, stops its turn too. That says nothing about the model.
    this.db.prepare("UPDATE run_outcomes SET verdict = ?1, is_good = CASE WHEN ?1 = 'stopped' AND kind <> 'chat' THEN NULL ELSE ?2 END WHERE id = ?3").run(verdict, IS_GOOD[verdict], id)
  }

  /** The newest last. */
  judged(kind: WorkKind): Judged[] {
    return (this.db.prepare('SELECT route, effort, is_good, cost_usd, ms, at FROM run_outcomes WHERE kind = ? AND is_good IS NOT NULL ORDER BY at DESC, rowid DESC LIMIT ?').all(kind, LOOK_AT) as Row[])
      .map(row => ({ route: String(row.route), effort: row.effort as ReasoningEffort, isGood: row.is_good === 1, costUsd: Number(row.cost_usd), ms: Number(row.ms), at: Number(row.at) })).toReversed()
  }

  /** The newest first. */
  recent(limit: number, sessionId?: string): RunOutcome[] {
    const rows = sessionId === undefined
      ? this.db.prepare('SELECT * FROM run_outcomes ORDER BY at DESC, rowid DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT * FROM run_outcomes WHERE session_id = ? ORDER BY at DESC, rowid DESC LIMIT ?').all(sessionId, limit)
    const destinations = this.db.prepare('SELECT origin FROM run_destinations WHERE run_id = ? ORDER BY rowid')
    return (rows as Row[]).map(row => ({
      ...(sessionId ? { destinations: destinations.all(String(row.id)).map(d => String(d.origin)) } : {}),
      at: Number(row.at), kind: row.kind as WorkKind, route: String(row.route), effort: row.effort as ReasoningEffort, why: String(row.why),
      costUsd: Number(row.cost_usd), ms: Number(row.ms), steps: Number(row.steps), ended: row.ended as RunEnd | '', verdict: row.verdict as RunVerdict | '',
    }))
  }

  close(): void { this.db.close() }
}

/**
 * Where the goals are kept: one row for each, and beside it everything that happened, which is only ever added.
 * @module @nyx-os/agent/goals/store
 */

import { RECEIPT_CONFLICT } from '../receipt.ts'
import { GoalChanges } from './changes.ts'
import { GoalReviews } from './reviews.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { openPrivateDatabase, atOnce } from '@nyx-os/kernel'
import type { Goal, GoalEvent, GoalEventKind, GoalStatus, NewGoal, PreviousGoalReceipt } from './types.ts'

const OPEN: ReadonlySet<GoalStatus> = new Set(['active', 'waiting', 'asking', 'paused'])
export const isOpen = (goal: Goal): boolean => OPEN.has(goal.status)

/** The columns that change, with what they are called in the file. */
const COLUMNS = {
  title: 'title', wish: 'wish', doneWhen: 'done_when', status: 'status', question: 'question', why: 'why', waitUntil: 'wait_until', notes: 'notes', result: 'result',
  limitUsd: 'limit_usd', limitTurns: 'limit_turns', usedUsd: 'used_usd', turns: 'turns', idle: 'idle', refused: 'refused', failures: 'failures', priority: 'priority',
  revision: 'revision', receipt: 'receipt', files: 'files', acceptedAt: 'accepted_at', archivedAt: 'archived_at',
  chat: 'chat', helper: 'helper', tools: 'tools',
  createdAt: 'created_at', updatedAt: 'updated_at', workedAt: 'worked_at',
} as const satisfies Record<Exclude<keyof Goal, 'id' | 'delegated'>, string>
export type GoalChange = { -readonly [Key in keyof typeof COLUMNS]?: Goal[Key] }

export class GoalStore {
  readonly changes: GoalChanges
  readonly reviews: GoalReviews
  private readonly db: DatabaseSync

  constructor(path: string) {
    this.db = openPrivateDatabase(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        wish TEXT NOT NULL,
        done_when TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'waiting', 'asking', 'paused', 'done', 'dropped')),
        question TEXT NOT NULL DEFAULT '',
        why TEXT NOT NULL DEFAULT '',
        wait_until INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT '',
        result TEXT NOT NULL DEFAULT '',
        limit_usd REAL NOT NULL,
        limit_turns INTEGER NOT NULL,
        used_usd REAL NOT NULL DEFAULT 0,
        turns INTEGER NOT NULL DEFAULT 0,
        idle INTEGER NOT NULL DEFAULT 0,
        refused INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        priority INTEGER NOT NULL DEFAULT 3,
        old_seen INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        worked_at INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS goal_events (
        goal_id TEXT NOT NULL REFERENCES goals(id),
        n INTEGER NOT NULL,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        PRIMARY KEY (goal_id, n)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS goal_seen (
        goal_id TEXT NOT NULL REFERENCES goals(id),
        print TEXT NOT NULL,
        PRIMARY KEY (goal_id, print)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS goal_events_stay BEFORE UPDATE ON goal_events BEGIN SELECT RAISE(ABORT, 'What happened stays as it was.'); END;
      CREATE TRIGGER IF NOT EXISTS goal_events_never_go BEFORE DELETE ON goal_events BEGIN SELECT RAISE(ABORT, 'What happened stays as it was.'); END;
    `)
    const known = new Set((this.db.prepare('PRAGMA table_info(goals)').all() as { name: string }[]).map(({ name }) => name))
    // Older goals have no outbox key. Keep the key on the goal itself so a crash
    // cannot separate accepting the request from recording its identity.
    if (!known.has('request_digest')) this.db.exec('ALTER TABLE goals ADD COLUMN request_digest TEXT')
    if (!known.has('client_key')) this.db.exec('ALTER TABLE goals ADD COLUMN client_key TEXT')
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS goal_outbox ON goals(client_key) WHERE client_key IS NOT NULL')
    if (!known.has('delegated')) this.db.exec('ALTER TABLE goals ADD COLUMN delegated INTEGER NOT NULL DEFAULT 0')
    if (!known.has('revision')) this.db.exec('ALTER TABLE goals ADD COLUMN revision INTEGER NOT NULL DEFAULT 1')
    for (const column of ['accepted_at', 'archived_at']) if (!known.has(column)) this.db.exec(`ALTER TABLE goals ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`)
    for (const column of ['chat', 'helper', 'tools', 'files', 'receipt']) if (!known.has(column)) this.db.exec(`ALTER TABLE goals ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`)
    // Replacing or clearing a receipt and retaining its proof must be one SQLite operation,
    // including if work resumes by an older client. Keep metadata only, never another copy of a file.
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS previous_goal_receipt BEFORE UPDATE OF receipt ON goals
      WHEN OLD.receipt NOT IN ('', 'null') AND OLD.receipt != NEW.receipt
      BEGIN
        INSERT INTO goal_events (goal_id, n, at, kind, text)
        SELECT OLD.id, coalesce(max(n), 0) + 1, NEW.updated_at, 'receipt', json_set(OLD.receipt, '$.revision', OLD.revision)
        FROM goal_events WHERE goal_id = OLD.id;
      END;
    `)
    this.changes = new GoalChanges(this.db)
    this.reviews = new GoalReviews(this.db)
  }

  finishTurn(id: string): void {
    atOnce(this.db, () => {
      this.note(id, 'ended', '')
      this.changes.finish(id)
    })
  }

  add(goal: NewGoal & { readonly digest?: string, readonly limitUsd: number, readonly limitTurns: number }, now: number, old?: { readonly id: string, readonly seen: number, readonly change: GoalChange }): Goal {
    const id = old?.id ?? `goal_${randomUUID()}`
    // One from before comes with how it stood, or not yet. Without that she would begin again with what is long done.
    return atOnce(this.db, () => {
      this.db.prepare('INSERT INTO goals (id, title, wish, done_when, notes, priority, limit_usd, limit_turns, chat, helper, tools, old_seen, created_at, updated_at, files, client_key, request_digest, delegated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, goal.title, goal.wish, goal.doneWhen ?? '', goal.notes ?? '', goal.priority ?? 3, goal.limitUsd, goal.limitTurns, goal.chat ?? '', goal.helper ?? '', goal.tools === undefined ? '' : [...goal.tools].join(',') || 'goal_update', old?.seen ?? null, now, now, JSON.stringify(goal.files ?? []), goal.clientKey ?? null, goal.digest ?? null, goal.delegated ? 1 : 0)
      return old === undefined ? this.need(id) : this.change(id, old.change, now)
    })
  }

  byClientKey(key: string, expected?: string): Goal | undefined {
    const row = this.db.prepare('SELECT * FROM goals WHERE client_key = ?').get(key)
    if (row && expected !== undefined && expected !== row.request_digest) throw new Error(RECEIPT_CONFLICT)
    return row === undefined ? undefined : read(row)
  }

  get(id: string): Goal | undefined {
    const row = this.db.prepare('SELECT * FROM goals WHERE id = ?').get(id)
    return row === undefined ? undefined : read(row)
  }

  need(id: string): Goal {
    const goal = this.get(id)
    if (goal === undefined) throw new Error('There is no goal with this id. goal_list shows them.')
    return goal
  }

  /** Open ones first, the most important on top, and then what is over, the newest first. */
  list(forPrompt = false): Goal[] {
    return this.db.prepare(`SELECT * FROM goals ${forPrompt ? 'WHERE client_key IS NULL' : ''} ORDER BY status IN ('done', 'dropped'), CASE WHEN status IN ('done', 'dropped') THEN 0 ELSE priority END DESC, updated_at DESC LIMIT 200`).all().map(read)
  }

  /** The archive includes completed work beyond the activity feed. Search the actual
   * stored rows, without copying private content into a second long-lived index. */
  completed(words: string, bot: string | undefined, offset: number): Goal[] {
    return this.db.prepare(`SELECT * FROM goals WHERE status='done'
      AND (? IS NULL OR helper=?)
      AND (?='' OR instr(lower(title || char(10) || wish || char(10) || result || char(10) || files || char(10) || receipt), lower(?)) > 0)
      ORDER BY updated_at DESC, id LIMIT 13 OFFSET ?`).all(bot ?? null, bot ?? null, words, words, offset).map(read)
  }

  change(id: string, change: GoalChange, now: number = Date.now()): Goal {
    const entries = Object.entries({ updatedAt: now, ...change }).map(([key, value]) =>
      [COLUMNS[key as keyof typeof COLUMNS], typeof value === 'object' ? JSON.stringify(value) : value] as const)
    this.db.prepare(`UPDATE goals SET revision = revision + 1, ${entries.map(([column]) => `${column} = ?`).join(', ')} WHERE id = ?`).run(...entries.map(([, value]) => value), id)
    return this.need(id)
  }

  /** Check the version and write the change and audit note under one writer lock. */
  decide(id: string, revision: number, apply: (current: Goal) => Goal): Goal {
    return atOnce(this.db, () => {
      const current = this.need(id)
      if (current.revision !== revision) throw new Error('This goal changed. Review it again before confirming.')
      return apply(current)
    })
  }

  /** What a turn costs comes in while it runs, so it is added and never written over. */
  addCost(id: string, usd: number): void {
    this.db.prepare('UPDATE goals SET revision = revision + 1, used_usd = used_usd + ? WHERE id = ?').run(usd, id)
  }

  note(id: string, kind: GoalEventKind, text: string, now: number = Date.now()): void {
    this.db.prepare('INSERT INTO goal_events (goal_id, n, at, kind, text) SELECT ?, coalesce(max(n), 0) + 1, ?, ?, ? FROM goal_events WHERE goal_id = ?').run(id, now, kind, text, id)
  }

  /** The newest last. */
  events(id: string, limit: number = 20): GoalEvent[] {
    return (this.db.prepare('SELECT n, at, kind, text FROM goal_events WHERE goal_id = ? ORDER BY n DESC LIMIT ?').all(id, limit) as unknown as GoalEvent[]).toReversed()
  }

  /** Recovery must not lose an unfinished send behind the short, user-facing event window. */
  unfinished(id: string): GoalEvent[] {
    return this.db.prepare(`SELECT n, at, kind, text FROM goal_events WHERE goal_id=? AND kind IN ('began','resolution','receipt-wait')
      AND n > (SELECT coalesce(max(n), 0) FROM goal_events WHERE goal_id=? AND kind='ended') ORDER BY n`)
      .all(id, id) as unknown as GoalEvent[]
  }

  /** Preserve every prior check in the append-only log. Keep chat responses bounded. */
  previousReceipts(id: string): PreviousGoalReceipt[] {
    return this.db.prepare("SELECT text FROM goal_events WHERE goal_id = ? AND kind = 'receipt' ORDER BY n DESC LIMIT 3")
      .all(id).map(row => JSON.parse(String(row.text)) as PreviousGoalReceipt)
  }

  /** Whether this result is new for the goal. The same one again is no progress. */
  isNew(id: string, print: string): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO goal_seen (goal_id, print) VALUES (?, ?)').run(id, print).changes > 0
  }

  /** When this goal was last taken over from an older version of Nyx. Undefined for one that began here. */
  oldSeen(id: string): number | undefined {
    const row = this.db.prepare('SELECT old_seen FROM goals WHERE id = ?').get(id) as { old_seen: number | null } | undefined
    return row?.old_seen ?? undefined
  }

  setOldSeen(id: string, seen: number): void { this.db.prepare('UPDATE goals SET old_seen = ? WHERE id = ?').run(seen, id) }

  close(): void { this.db.close() }
}

function read(row: Record<string, SQLOutputValue>): Goal {
  const values = Object.fromEntries([['id', row.id], ...Object.entries(COLUMNS).map(([key, column]) => [key, row[column]])])
  return { ...values, ...(row.delegated ? {delegated:true} : {}), files: JSON.parse(String(row.files || '[]')), receipt: JSON.parse(String(row.receipt || 'null')) } as Goal
}

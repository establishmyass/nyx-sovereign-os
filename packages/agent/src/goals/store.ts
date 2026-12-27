/**
 * Where the goals are kept: one row for each, and beside it everything that happened, which is only ever added.
 * @module @nyx-os/agent/goals/store
 */

import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { atOnce } from '@nyx-os/kernel'
import type { Goal, GoalEvent, GoalEventKind, GoalStatus, NewGoal } from './types.ts'

const OPEN: ReadonlySet<GoalStatus> = new Set(['active', 'waiting', 'asking', 'paused'])
export const isOpen = (goal: Goal): boolean => OPEN.has(goal.status)

/** The columns that change, with what they are called in the file. */
const COLUMNS = {
  title: 'title', wish: 'wish', doneWhen: 'done_when', status: 'status', question: 'question', why: 'why', waitUntil: 'wait_until', notes: 'notes', result: 'result',
  limitUsd: 'limit_usd', limitTurns: 'limit_turns', usedUsd: 'used_usd', turns: 'turns', idle: 'idle', refused: 'refused', failures: 'failures', priority: 'priority',
  chat: 'chat', helper: 'helper', tools: 'tools',
  createdAt: 'created_at', updatedAt: 'updated_at', workedAt: 'worked_at',
} as const satisfies Record<Exclude<keyof Goal, 'id'>, string>
export type GoalChange = { -readonly [Key in keyof typeof COLUMNS]?: Goal[Key] }

export class GoalStore {
  private readonly db: DatabaseSync

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    if (path !== ':memory:') chmodSync(path, 0o600)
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
    for (const column of ['chat', 'helper', 'tools']) if (!known.has(column)) this.db.exec(`ALTER TABLE goals ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`)
  }

  add(goal: NewGoal & { readonly limitUsd: number, readonly limitTurns: number }, now: number, old?: { readonly id: string, readonly seen: number, readonly change: GoalChange }): Goal {
    const id = old?.id ?? `goal_${randomUUID()}`
    // One from before comes with how it stood, or not yet. Without that she would begin again with what is long done.
    return atOnce(this.db, () => {
      this.db.prepare('INSERT INTO goals (id, title, wish, done_when, notes, priority, limit_usd, limit_turns, chat, helper, tools, old_seen, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, goal.title, goal.wish, goal.doneWhen ?? '', goal.notes ?? '', goal.priority ?? 3, goal.limitUsd, goal.limitTurns, goal.chat ?? '', goal.helper ?? '', goal.tools === undefined ? '' : [...goal.tools].join(',') || 'goal_update', old?.seen ?? null, now, now)
      return old === undefined ? this.need(id) : this.change(id, old.change, now)
    })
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
  list(): Goal[] {
    return this.db.prepare(`SELECT * FROM goals ORDER BY status IN ('done', 'dropped'), CASE WHEN status IN ('done', 'dropped') THEN 0 ELSE priority END DESC, updated_at DESC LIMIT 200`).all().map(read)
  }

  change(id: string, change: GoalChange, now: number = Date.now()): Goal {
    const entries = Object.entries({ updatedAt: now, ...change }) as [keyof typeof COLUMNS, string | number][]
    this.db.prepare(`UPDATE goals SET ${entries.map(([key]) => `${COLUMNS[key]} = ?`).join(', ')} WHERE id = ?`).run(...entries.map(([, value]) => value), id)
    return this.need(id)
  }

  /** What a turn costs comes in while it runs, so it is added and never written over. */
  addCost(id: string, usd: number): void {
    this.db.prepare('UPDATE goals SET used_usd = used_usd + ? WHERE id = ?').run(usd, id)
  }

  note(id: string, kind: GoalEventKind, text: string, now: number = Date.now()): void {
    this.db.prepare('INSERT INTO goal_events (goal_id, n, at, kind, text) SELECT ?, coalesce(max(n), 0) + 1, ?, ?, ? FROM goal_events WHERE goal_id = ?').run(id, now, kind, text, id)
  }

  /** The newest last. */
  events(id: string, limit: number = 20): GoalEvent[] {
    return (this.db.prepare('SELECT n, at, kind, text FROM goal_events WHERE goal_id = ? ORDER BY n DESC LIMIT ?').all(id, limit) as unknown as GoalEvent[]).toReversed()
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
  return Object.fromEntries([['id', row.id], ...Object.entries(COLUMNS).map(([key, column]) => [key, row[column]])]) as unknown as Goal
}

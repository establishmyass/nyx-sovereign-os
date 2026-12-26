/**
 * What something was like before. Each change is a line that is only ever added, so whatever the owner or she changes can
 * be taken back, and nobody has to think of a copy first.
 * @module @nyx-os/kernel/versions
 */

import type { DatabaseSync } from 'node:sqlite'

/** `found`: it changed while nobody was looking, by hand or through another version of Nyx. */
export type ChangedBy = 'owner' | 'nyx' | 'tidying' | 'found'

export interface Change {
  readonly by: ChangedBy
  /** The chat where it happened. */
  readonly chat?: string
}

export interface Version<State> {
  readonly n: number
  readonly at: number
  readonly by: ChangedBy
  readonly chat: string
  /** Undefined when it was deleted. */
  readonly state: State | undefined
}

export interface Gone<State> {
  readonly id: string
  readonly at: number
  readonly by: ChangedBy
  /** What it was like last, and the version to go back to. */
  readonly last: State
  readonly n: number
}

/** For so long the owner can bring back what was deleted. Then nothing of its text is left. */
export const KEPT_MS = 30 * 86_400_000
/** The text of older ones goes, so that something that changes every day doesn't grow for ever. */
const MOST_FOR_ONE = 100

/** Either all of it happens or nothing. */
export function atOnce<Result>(db: DatabaseSync, work: () => Result): Result {
  if (db.isTransaction) return work()
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

/** Write zeros over what is deleted, and leave no copy in the file next to the database. */
export function leaveNothing(db: DatabaseSync): void {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
}

interface Row { readonly item: string, readonly n: number, readonly at: number, readonly by: ChangedBy, readonly chat: string, readonly state: string | null }
/** An emptied one has this in place of its text. */
const EMPTY = ''

export class VersionLog<State extends object> {
  private readonly db: DatabaseSync
  private readonly kind: string

  /** `kind` keeps apart what shares a file. */
  constructor(db: DatabaseSync, kind: string) {
    this.db = db
    this.kind = kind
    db.exec(`
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS versions (
        n INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        item TEXT NOT NULL,
        at INTEGER NOT NULL,
        by TEXT NOT NULL,
        chat TEXT NOT NULL,
        state TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS versions_of ON versions (kind, item, n);
      CREATE TRIGGER IF NOT EXISTS versions_stay BEFORE UPDATE ON versions
        WHEN NEW.state IS NOT '' OR NEW.n <> OLD.n OR NEW.kind <> OLD.kind OR NEW.item <> OLD.item OR NEW.at <> OLD.at OR NEW.by <> OLD.by
        BEGIN SELECT RAISE(ABORT, 'A version stays as it was.'); END;
      CREATE TRIGGER IF NOT EXISTS versions_never_go BEFORE DELETE ON versions BEGIN SELECT RAISE(ABORT, 'A version stays as it was.'); END;
    `)
  }

  /**
   * Note a change, in the same step as the change itself. `before` is what stands there now. When the last version says
   * something else, that comes first, so what somebody wrote by hand can be brought back too.
   */
  note(item: string, before: State | undefined, after: State | undefined, { by, chat = '' }: Change, now: number = Date.now()): void {
    this.find(item, before, now)
    if (write(after) !== write(before)) this.add(item, write(after), by, chat, now)
  }

  /** Note what stands there now, if no version says so yet. */
  find(item: string, current: State | undefined, now: number = Date.now()): void {
    const is = write(current)
    if (is !== (this.rows(item, 1)[0]?.state ?? null)) this.add(item, is, 'found', '', now)
  }

  /**
   * At the start: what changed, came or went since the last time without this being told. `look` reads all that is there.
   * It takes hold of the file only when there is something to note, so a second program can start beside the first.
   */
  catchUp(look: () => ReadonlyMap<string, State>, now: number = Date.now()): void {
    if (this.missed(look()).length === 0) return
    atOnce(this.db, () => { for (const [item, state] of this.missed(look())) this.add(item, state, 'found', '', now) })
  }

  private missed(there: ReadonlyMap<string, State>): [string, string | null][] {
    const last = new Map(this.lastOnes().map(row => [row.item, row.state]))
    return [
      ...[...there].map(([item, state]): [string, string | null] => [item, write(state)]).filter(([item, state]) => last.get(item) !== state),
      ...[...last].filter(([item, state]) => state !== null && state !== EMPTY && !there.has(item)).map(([item]): [string, null] => [item, null]),
    ]
  }

  /** Every version that still has its text, and every time it was deleted, the newest first. */
  of(item: string): Version<State>[] {
    return this.rows(item, MOST_FOR_ONE + 1).filter(row => row.state !== EMPTY).map(({ state, n, at, by, chat }) => ({ n, at, by, chat, state: read<State>(state) }))
  }

  /** All but what stands there now. */
  earlier(item: string, current: State | undefined): Version<State>[] {
    const all = this.of(item)
    return write(all[0]?.state) === write(current) ? all.slice(1) : all
  }

  /** The state at one version. */
  need(item: string, n: number): State {
    const state = this.of(item).find(version => version.n === n)?.state
    if (state === undefined) throw new Error('This version is gone.')
    return state
  }

  /**
   * She may take back what she did herself since the owner's last change. Everything else is the owner's, in the app.
   * What was found was there before she touched it, or somebody else wrote it, also when it was only a moment ago.
   */
  isHersToTakeBack(item: string, n: number, current: State | undefined): boolean {
    const all = this.of(item)
    const later = all.filter(version => version.n > n)
    return later.length > 0 && later.every(version => version.by === 'nyx' && version.state !== undefined) && write(all[0]?.state) === write(current)
  }

  /** What she changed last, the newest first, with what it was before that. Nothing that somebody changed after her. */
  hers(limit: number): (Version<State> & { readonly id: string, readonly before: Version<State> | undefined })[] {
    return this.lastOnes().filter(row => row.by === 'nyx' && row.state !== null && row.state !== EMPTY).slice(0, limit).map(({ item, state, n, at, by, chat }) => {
      const before = this.of(item)[1]
      return { id: item, n, at, by, chat, state: read<State>(state), before: before?.state === undefined ? undefined : before }
    })
  }

  /** What was deleted and can still be brought back, the newest first. */
  gone(): Gone<State>[] {
    return this.lastOnes().filter(row => row.state === null).flatMap((row) => {
      const last = this.of(row.item).find(version => version.state !== undefined)
      return last?.state === undefined ? [] : [{ id: row.item, at: row.at, by: row.by, last: last.state, n: last.n }]
    })
  }

  /** Nothing of its text stays. That there was something does. */
  empty(item: string): void {
    this.db.prepare("UPDATE versions SET state = '', chat = '' WHERE kind = ? AND item = ? AND state IS NOT NULL AND state <> ''").run(this.kind, item)
  }

  /** The same for some versions of it. What stands there now stays. */
  emptySome(item: string, isIt: (state: State) => boolean): void {
    for (const { n, state } of this.of(item).slice(1)) if (state !== undefined && isIt(state)) this.db.prepare("UPDATE versions SET state = '', chat = '' WHERE n = ?").run(n)
  }

  /** @returns what is gone for good now. `isThere` says what somebody put back without this being told. */
  tidy(now: number = Date.now(), isThere: (item: string) => boolean = () => false): string[] {
    const over = this.gone().filter(item => now - item.at > KEPT_MS && !isThere(item.id)).map(item => item.id)
    for (const item of over) this.empty(item)
    this.db.prepare(`UPDATE versions SET state = '', chat = '' WHERE state <> '' AND kind = ? AND n IN (
      SELECT n FROM (SELECT n, row_number() OVER (PARTITION BY item ORDER BY n DESC) AS place FROM versions WHERE kind = ?) WHERE place > ?)`).run(this.kind, this.kind, MOST_FOR_ONE)
    return over
  }

  private rows(item: string, limit: number): Row[] {
    return this.db.prepare('SELECT item, n, at, by, chat, state FROM versions WHERE kind = ? AND item = ? ORDER BY n DESC LIMIT ?').all(this.kind, item, limit) as unknown as Row[]
  }

  private lastOnes(): Row[] {
    return this.db.prepare('SELECT item, n, at, by, chat, state FROM versions WHERE n IN (SELECT max(n) FROM versions WHERE kind = ? GROUP BY item) ORDER BY n DESC').all(this.kind) as unknown as Row[]
  }

  private add(item: string, state: string | null, by: ChangedBy, chat: string, now: number): void {
    this.db.prepare('INSERT INTO versions (kind, item, at, by, chat, state) VALUES (?, ?, ?, ?, ?, ?)').run(this.kind, item, now, by, chat, state)
  }
}

/** In one order, because the same state counts as the same however it was put together. */
const write = (state: object | undefined): string | null => state === undefined ? null : JSON.stringify(Object.fromEntries(Object.entries(state).sort(([a], [b]) => a < b ? -1 : 1)))
const read = <State>(state: string | null): State | undefined => state === null || state === EMPTY ? undefined : JSON.parse(state) as State

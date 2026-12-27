/**
 * The messages between their arrival and the moment in which she has them. To fetch a file or to write down a voice takes
 * a while, and the app that brought a message brings it only once. So it stands here meanwhile, and after a restart she
 * takes it up from here. What came before is known by its key, so nothing is answered twice.
 * @module @nyx-os/channels/incoming
 */

import type { DatabaseSync } from 'node:sqlite'

const WEEK_MS = 7 * 86_400_000
/** Nobody waits for an answer to something older. */
const STILL_WAITS_MS = 86_400_000

export interface LeftOpen {
  readonly key: string
  readonly message: unknown
  /** The message in the chat app that holds the beginning of her answer. */
  readonly half?: number
}

export class Incoming {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS inbound_seen (
        source TEXT NOT NULL,
        message_key TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (source, message_key)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS inbound_open (
        source TEXT NOT NULL,
        message_key TEXT NOT NULL,
        message_json TEXT NOT NULL,
        half INTEGER,
        at INTEGER NOT NULL,
        PRIMARY KEY (source, message_key)
      ) STRICT;
    `)
  }

  /** @returns true the first time that a message is seen, and false for every repeated delivery of it. */
  isNew(source: string, key: string, now: number = Date.now()): boolean {
    if (key === '') return true
    this.db.prepare('DELETE FROM inbound_seen WHERE seen_at < ?').run(now - WEEK_MS)
    return Number(this.db.prepare('INSERT OR IGNORE INTO inbound_seen (source, message_key, seen_at) VALUES (?, ?, ?)').run(source, key, now).changes) > 0
  }

  /** Keep a new message until {@link done}. @returns false for one that came before. */
  take(source: string, key: string, message: object, now: number = Date.now()): boolean {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const isNew = this.isNew(source, key, now)
      if (isNew && key !== '') this.db.prepare('INSERT OR REPLACE INTO inbound_open (source, message_key, message_json, at) VALUES (?, ?, ?, ?)').run(source, key, JSON.stringify(message), now)
      this.db.exec('COMMIT')
      return isNew
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Her answer has begun to stand in the chat. After a restart the whole one comes, and this one goes. */
  noteHalf(source: string, key: string, half: number): void { this.db.prepare('UPDATE inbound_open SET half = ? WHERE source = ? AND message_key = ?').run(half, source, key) }

  done(source: string, key: string): void { this.db.prepare('DELETE FROM inbound_open WHERE source = ? AND message_key = ?').run(source, key) }

  /** What a restart left here, the oldest first. */
  left(source: string, now: number = Date.now()): LeftOpen[] {
    this.db.prepare('DELETE FROM inbound_open WHERE at < ?').run(now - STILL_WAITS_MS)
    return (this.db.prepare('SELECT message_key, message_json, half FROM inbound_open WHERE source = ? ORDER BY at, rowid').all(source) as { message_key: string, message_json: string, half: number | null }[])
      .map(({ message_key: key, message_json: json, half }) => ({ key, message: JSON.parse(json) as unknown, ...(half === null ? {} : { half }) }))
  }
}

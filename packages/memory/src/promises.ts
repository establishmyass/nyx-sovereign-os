/**
 * What she or the owner promised, to come back to.
 * @module @nyx-os/memory/promises
 */

import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { brandString } from '@nyx-os/kernel'
import { MemoryValidationError } from './errors.ts'
import { newId, type MemoryFiles, type Standing, type Times } from './files.ts'
import { firstWords, isTime, readTime, showTime, type Page } from './page.ts'
import { PlainShelf, type Check } from './shelf.ts'
import type { CommitmentId, CommitmentInput, CommitmentRecord, CommitmentStatus } from './types.ts'

export interface PromiseState { readonly title: string, readonly note: string, readonly dueAt?: number, readonly isKept: boolean }

type Row = Readonly<Record<string, SQLOutputValue>>
const plain = (text: unknown): string => String(text ?? '').replace(/\r\n?/g, '\n').trim()
const toRecord = (row: Row): CommitmentRecord => ({
  id: brandString<CommitmentId>(String(row.id)), title: String(row.title), ...(typeof row.due_at === 'number' ? { dueAt: row.due_at } : {}),
  status: row.status === 'done' ? 'done' : 'open', note: String(row.note), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
})

export class PromiseStore extends PlainShelf<PromiseState> {
  readonly prefix = 'cmt_'

  constructor(db: DatabaseSync, files: MemoryFiles, check: Check) {
    super(db, files, check, 'promise')
    db.exec(`
      CREATE TABLE IF NOT EXISTS commitments (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        due_at INTEGER,
        status TEXT NOT NULL DEFAULT 'open',
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT
    `)
    this.begin()
  }

  add(input: CommitmentInput): CommitmentRecord {
    const [title, note] = [plain(input.title), plain(input.note)]
    if (title === '') throw new MemoryValidationError('Say what was promised.')
    this.check('promise', title)
    this.check('note', note)
    const id = newId(this.prefix)
    this.put(id, { title, note, isKept: false, ...(isTime(input.dueAt) ? { dueAt: Math.round(input.dueAt) } : {}) }, { by: 'nyx' })
    return this.need(id)
  }

  /** @returns whether there is such a promise. */
  keep(id: string, by: 'nyx' | 'owner' = 'nyx'): boolean {
    const now = this.now(id.trim())
    if (now !== undefined) this.put(id.trim(), { ...now.state, isKept: true }, { by })
    return now !== undefined
  }

  /** What is due first stands first. */
  list(status?: CommitmentStatus): CommitmentRecord[] {
    return (this.db.prepare(`SELECT * FROM commitments ${status === undefined ? '' : 'WHERE status = ?'} ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, COALESCE(due_at, 9223372036854775807) ASC, updated_at DESC`)
      .all(...(status === undefined ? [] : [status])) as Row[]).map(toRecord)
  }

  private need(id: string): CommitmentRecord { return toRecord(this.db.prepare('SELECT * FROM commitments WHERE id = ?').get(id) as Row) }

  ids(): string[] { return (this.db.prepare('SELECT id FROM commitments').all() as Row[]).map(row => String(row.id)) }

  now(id: string): Standing<PromiseState> | undefined {
    const row = this.db.prepare('SELECT * FROM commitments WHERE id = ?').get(id) as Row | undefined
    if (row === undefined) return undefined
    const { title, note, dueAt, status, createdAt, updatedAt } = toRecord(row)
    return { state: { title: plain(title), note: plain(note), isKept: status === 'done', ...(isTime(dueAt) ? { dueAt } : {}) }, created: createdAt, updated: updatedAt }
  }

  page({ title, note, dueAt, isKept }: PromiseState): Page {
    return { folder: isKept ? 'promises/kept' : 'promises', name: title, head: { due: showTime(dueAt), note }, text: title }
  }

  read(head: Readonly<Record<string, string>>, text: string, folder: string, before: PromiseState | undefined): PromiseState {
    if (text === '') throw new MemoryValidationError('It doesn\'t say what was promised.')
    const note = head.note ?? (Object.keys(head).length === 0 ? before?.note : undefined) ?? ''
    this.check('promise', text)
    this.check('note', note)
    const dueAt = readTime(head.due)
    return { title: text, note, isKept: /(?:^|\/)kept(?:\/|$)/.test(folder), ...(dueAt === undefined ? {} : { dueAt }) }
  }

  line({ title, dueAt, isKept }: PromiseState): string { return `${firstWords(title)}${isKept ? ' (kept)' : dueAt === undefined ? '' : ` (due ${new Date(dueAt).toISOString().slice(0, 16).replace('T', ' ')} UTC)`}` }

  protected row(id: string, state: PromiseState | undefined, { created, updated }: Times): void {
    if (state === undefined) { this.db.prepare('DELETE FROM commitments WHERE id = ?').run(id); return }
    this.db.prepare(`
      INSERT INTO commitments (id, title, due_at, status, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, due_at = excluded.due_at, status = excluded.status, note = excluded.note, updated_at = excluded.updated_at
    `).run(id, state.title, state.dueAt ?? null, state.isKept ? 'done' : 'open', state.note, created, updated)
  }
}

/**
 * How people and things belong together, and since when. Each time that something was true is a relation of its own, so
 * that Anna, who works at Acme again, has both times.
 *
 * The table `entity_relations` has one row for each pair, as older versions know it, with the latest time. The times
 * before that stand in `past_relations`. Scoped rows use a separate table. This preserves both the
 * original shared key and older clients' view when several bots link the same two names.
 * @module @nyx-os/memory/relations
 */

import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { brandString } from '@nyx-os/kernel'
import { MemoryValidationError } from './errors.ts'
import { newId, type MemoryFiles, type Standing, type Times } from './files.ts'
import { firstWords, isTime, plain, readTime, showTime, type Page } from './page.ts'
import { folderOfScope, readFolder, seenBy, toScope, type MemoryScope } from './scopes.ts'
import { PlainShelf, type Check } from './shelf.ts'
import type { EntityId, EntityRecord, EntityRelationRecord } from './types.ts'

type Row = Readonly<Record<string, SQLOutputValue>>
const COLUMNS = 'from_entity_id, relation, to_entity_id, note, valid_from, valid_until, updated_at'
const BOTH = `(SELECT id, ${COLUMNS}, 'shared' AS scope FROM entity_relations UNION ALL SELECT id, ${COLUMNS}, 'shared' FROM past_relations UNION ALL SELECT id, ${COLUMNS}, scope FROM scoped_relations)`
const NAMED = `SELECT r.*, f.name AS from_name, t.name AS to_name FROM ${BOTH} r JOIN entities f ON f.id = r.from_entity_id JOIN entities t ON t.id = r.to_entity_id`

export interface ThingState { readonly name: string, readonly kind: string, readonly summary: string }
export interface RelationState { readonly scope?: MemoryScope, readonly from: string, readonly relation: string, readonly to: string, readonly note: string, readonly since?: number, readonly until?: number }

/** People and things that something is known about beside their relations. Most have only a name, and need no file. */
export class ThingStore extends PlainShelf<ThingState> {
  readonly prefix = 'ent_'

  constructor(db: DatabaseSync, files: MemoryFiles, check: Check) {
    super(db, files, check, 'thing')
    db.exec(`
      CREATE TABLE IF NOT EXISTS entities (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      ) STRICT
    `)
    this.begin()
  }

  find(name: string): EntityRecord | undefined {
    const row = this.db.prepare('SELECT * FROM entities WHERE name = ?').get(name.trim()) as Row | undefined
    return row === undefined ? undefined : { id: brandString<EntityId>(String(row.id)), name: String(row.name), kind: String(row.kind), summary: String(row.summary), updatedAt: Number(row.updated_at) }
  }

  /** One with only a name, when there is none yet. */
  named(name: string): EntityRecord {
    const known = this.find(name)
    if (known !== undefined) return known
    if (plain(name) === '') throw new MemoryValidationError('A relation needs two names and what they are to each other.')
    this.check('name', name)
    this.db.prepare('INSERT INTO entities (id, name, kind, summary, updated_at) VALUES (?, ?, ?, ?, ?)').run(newId(this.prefix), plain(name), 'entity', '', Date.now())
    return this.find(name) as EntityRecord
  }

  ids(): string[] { return (this.db.prepare("SELECT id FROM entities WHERE kind <> 'entity' OR summary <> ''").all() as Row[]).map(row => String(row.id)) }

  now(id: string): Standing<ThingState> | undefined {
    const row = this.db.prepare("SELECT * FROM entities WHERE id = ? AND (kind <> 'entity' OR summary <> '')").get(id) as Row | undefined
    return row === undefined ? undefined : { state: { name: plain(row.name), kind: plain(row.kind), summary: plain(row.summary) }, created: Number(row.updated_at), updated: Number(row.updated_at) }
  }

  page({ name, kind, summary }: ThingState): Page { return { folder: 'things', name, head: { name, what: kind }, text: summary } }

  read(head: Readonly<Record<string, string>>, text: string, _folder: string, before: ThingState | undefined): ThingState {
    const state = { name: head.name ?? before?.name ?? '', kind: head.what ?? before?.kind ?? 'thing', summary: text }
    if (state.name === '') throw new MemoryValidationError('It has no name. Write one at the top, such as "name: Anna".')
    this.check('name', state.name)
    this.check('text', state.summary)
    return state
  }

  line({ name, kind, summary }: ThingState): string { return firstWords([name, kind === 'entity' ? '' : `(${kind})`, summary].filter(Boolean).join(' ')) }

  protected row(id: string, state: ThingState | undefined, { updated }: Times): void {
    if (state === undefined) {
      // The name stays as long as a relation needs it.
      this.db.prepare("UPDATE entities SET kind = 'entity', summary = '', updated_at = ? WHERE id = ?").run(updated, id)
      return
    }
    // Two can't have the same name. The one that is there takes the words.
    const other = this.find(state.name)
    if (other !== undefined && other.id !== id) {
      this.db.prepare('UPDATE entities SET kind = ?, summary = ?, updated_at = ? WHERE id = ?').run(state.kind, state.summary, updated, other.id)
      this.files.touch(other.id, { by: 'found' })
    } else this.db.prepare('INSERT INTO entities (id, name, kind, summary, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, kind = excluded.kind, summary = excluded.summary, updated_at = excluded.updated_at').run(id, state.name, state.kind, state.summary, updated)
  }
}

export class RelationStore extends PlainShelf<RelationState> {
  readonly prefix = 'rel_'
  private readonly things: ThingStore

  constructor(db: DatabaseSync, files: MemoryFiles, check: Check, things: ThingStore) {
    super(db, files, check, 'relation')
    this.things = things
    db.exec(`
      CREATE TABLE IF NOT EXISTS entity_relations (
        from_entity_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        to_entity_id TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        valid_from INTEGER NOT NULL DEFAULT 0,
        valid_until INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (from_entity_id, relation, to_entity_id),
        FOREIGN KEY (from_entity_id) REFERENCES entities(id) ON DELETE CASCADE,
        FOREIGN KEY (to_entity_id) REFERENCES entities(id) ON DELETE CASCADE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS past_relations (
        id TEXT PRIMARY KEY,
        from_entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        relation TEXT NOT NULL,
        to_entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        note TEXT NOT NULL,
        valid_from INTEGER NOT NULL,
        valid_until INTEGER,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS scoped_relations (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        from_entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        relation TEXT NOT NULL,
        to_entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
        note TEXT NOT NULL,
        valid_from INTEGER NOT NULL,
        valid_until INTEGER,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS scoped_relation_current
        ON scoped_relations (scope, from_entity_id, relation, to_entity_id) WHERE valid_until IS NULL;
    `)
    const columns = new Set((db.prepare('PRAGMA table_info(entity_relations)').all() as Row[]).map(row => String(row.name)))
    if (!columns.has('valid_from')) db.exec('ALTER TABLE entity_relations ADD COLUMN valid_from INTEGER NOT NULL DEFAULT 0')
    if (!columns.has('valid_until')) db.exec('ALTER TABLE entity_relations ADD COLUMN valid_until INTEGER')
    if (!columns.has('id')) db.exec('ALTER TABLE entity_relations ADD COLUMN id TEXT')
    // An older Nyx writes rows without one.
    for (const { rowid } of db.prepare('SELECT rowid FROM entity_relations WHERE id IS NULL').all() as Row[]) db.prepare('UPDATE entity_relations SET id = ? WHERE rowid = ?').run(newId(this.prefix), rowid ?? null)
    this.begin()
  }

  /** Two belong together from now on. When they do already, only the note is new. */
  link(from: string, relation: string, to: string, note: string = '', since: number = Date.now(), scope?: MemoryScope): EntityRelationRecord {
    const state = { ...(scope ? { scope: toScope(scope) } : {}), from: plain(from), relation: plain(relation), to: plain(to), note: plain(note), since }
    if (state.relation === '') throw new MemoryValidationError('A relation needs two names and what they are to each other.')
    this.check('relation', state.relation)
    this.check('note', state.note)
    return this.files.at(() => {
      const last = this.last(state)
      const isOn = last !== undefined && last.valid_until === null
      const id = isOn ? String(last.id) : newId(this.prefix)
      const before = isOn ? this.now(id)?.state : undefined
      this.put(id, before === undefined ? state : { ...before, note: state.note }, { by: 'nyx' })
      return this.record(id) as EntityRelationRecord
    })
  }

  /** It isn't true any more. @returns whether it was. */
  end(from: string, relation: string, to: string, until: number = Date.now(), scope?: MemoryScope): boolean {
    const last = this.last({ ...(scope ? { scope } : {}), from: plain(from), relation: plain(relation), to: plain(to) })
    const now = last === undefined || last.valid_until !== null ? undefined : this.now(String(last.id))
    if (now !== undefined) this.put(String(last?.id), { ...now.state, until }, { by: 'nyx' })
    return now !== undefined
  }

  /** A person or thing with all that belongs to it. With `isAll` also what is over. */
  about(name: string, isAll: boolean = false, bot?: string): { entity: EntityRecord, relations: EntityRelationRecord[] } | undefined {
    const entity = this.things.find(name)
    if (entity === undefined) return undefined
    const visible = seenBy(bot, 'r.scope')
    const rows = this.db.prepare(`${NAMED} WHERE ${visible.sql} AND (r.from_entity_id = ? OR r.to_entity_id = ?) ${isAll ? '' : 'AND r.valid_until IS NULL'} ORDER BY r.updated_at DESC, r.valid_from DESC`).all(...visible.params, entity.id, entity.id) as Row[]
    if (bot && !rows.length && entity.kind === 'entity' && !entity.summary) {
      // A name used only by another bot must be indistinguishable from an unknown name.
      if (isAll || !this.about(name, true, bot)) return undefined
    }
    return { entity, relations: rows.map(toRecord) }
  }

  /** The names that belong to a name in a text now. */
  near(text: string, bot?: string): string[] {
    const words = text.toLowerCase()
    const names = (this.db.prepare('SELECT id, name FROM entities').all() as Row[]).filter(({ name }) => plain(name).length >= 2 && words.includes(plain(name).toLowerCase()))
    return [...new Set(names.flatMap(({ name }) => this.about(String(name), false, bot)?.relations.map(({ fromName, toName }) => (fromName === name ? toName : fromName).trim().toLowerCase()) ?? []).filter(name => name.length >= 2))]
  }

  /** The names that no relation needs any more. A deleted one that comes back brings its own. */
  dropNames(): void {
    this.db.exec("DELETE FROM entities WHERE kind = 'entity' AND summary = '' AND id NOT IN (SELECT from_entity_id FROM entity_relations UNION SELECT to_entity_id FROM entity_relations UNION SELECT from_entity_id FROM past_relations UNION SELECT to_entity_id FROM past_relations UNION SELECT from_entity_id FROM scoped_relations UNION SELECT to_entity_id FROM scoped_relations)")
  }

  record(id: string): EntityRelationRecord | undefined {
    const row = this.db.prepare(`${NAMED} WHERE r.id = ?`).get(id) as Row | undefined
    return row === undefined ? undefined : toRecord(row)
  }

  private last({ from, relation, to, scope }: Pick<RelationState, 'from' | 'relation' | 'to' | 'scope'>): Row | undefined {
    if (scope && scope !== 'shared') return this.db.prepare('SELECT * FROM scoped_relations WHERE scope = ? AND from_entity_id = ? AND relation = ? AND to_entity_id = ? AND valid_until IS NULL')
      .get(scope, this.things.find(from)?.id ?? '', relation, this.things.find(to)?.id ?? '') as Row | undefined
    return this.db.prepare('SELECT * FROM entity_relations WHERE from_entity_id = ? AND relation = ? AND to_entity_id = ?').get(this.things.find(from)?.id ?? '', relation, this.things.find(to)?.id ?? '') as Row | undefined
  }

  ids(): string[] { return (this.db.prepare(`SELECT id FROM ${BOTH}`).all() as Row[]).map(row => String(row.id)) }

  now(id: string): Standing<RelationState> | undefined {
    const row = this.db.prepare(`${NAMED} WHERE r.id = ?`).get(id) as Row | undefined
    if (row === undefined) return undefined
    const [since, until, updated] = [Number(row.valid_from), row.valid_until, Number(row.updated_at)]
    return { state: { ...(row.scope === 'shared' ? {} : { scope: toScope(String(row.scope)) }), from: plain(row.from_name), relation: plain(row.relation), to: plain(row.to_name), note: plain(row.note), ...(isTime(since) ? { since } : {}), ...(isTime(until) ? { until } : {}) }, created: isTime(since) ? since : updated, updated }
  }

  page({ scope, from, relation, to, note, since, until }: RelationState): Page {
    return { folder: folderOfScope(scope ?? 'shared') + 'relations', name: `${from} ${relation} ${to}`, head: { from, relation, to, since: showTime(since), until: showTime(until) }, text: note }
  }

  read(head: Readonly<Record<string, string>>, text: string, folder: string, before: RelationState | undefined): RelationState {
    const old = Object.keys(head).length === 0 ? before : undefined
    const [from, relation, to] = [head.from ?? old?.from ?? '', head.relation ?? old?.relation ?? '', head.to ?? old?.to ?? '']
    if (from === '' || relation === '' || to === '') throw new MemoryValidationError('It needs three lines at the top: from, relation and to.')
    for (const part of [from, relation, to, text]) this.check('relation', part)
    const [since, until] = [readTime(head.since) ?? old?.since, readTime(head.until) ?? old?.until]
    const { scope } = readFolder(folder)
    return { ...(scope === 'shared' ? {} : { scope }), from, relation, to, note: text, ...(since === undefined ? {} : { since }), ...(until === undefined ? {} : { until }) }
  }

  line({ from, relation, to, note, until }: RelationState): string { return `${firstWords(`${from} ${relation} ${to}${note === '' ? '' : `: ${note}`}`)}${until === undefined ? '' : ` (until ${new Date(until).toISOString().slice(0, 10)})`}` }

  protected row(id: string, state: RelationState | undefined, { updated }: Times): void {
    for (const table of ['entity_relations', 'past_relations', 'scoped_relations']) this.db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id)
    if (state === undefined) return
    const [from, to] = [this.things.named(state.from).id, this.things.named(state.to).id]
    const values = [id, from, state.relation, to, state.note, state.since ?? 0, state.until ?? null, updated]
    if (state.scope && state.scope !== 'shared') {
      this.db.prepare(`INSERT INTO scoped_relations (id, ${COLUMNS}, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...values, state.scope)
      return
    }
    const add = (table: string, row: readonly SQLOutputValue[]): void => { this.db.prepare(`INSERT INTO ${table} (id, ${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(...row as (string | number | null)[]) }
    const other = this.last(state)
    // The latest one stands in the first table. One that is still true is later than every one that is over.
    const isLater = other === undefined || (state.until ?? Infinity) >= (typeof other.valid_until === 'number' ? other.valid_until : Infinity)
    if (isLater && other !== undefined) {
      this.db.prepare('DELETE FROM entity_relations WHERE id = ?').run(String(other.id))
      add('past_relations', ['id', ...COLUMNS.split(', ')].map(name => other[name] ?? null))
    }
    add(isLater ? 'entity_relations' : 'past_relations', values)
  }
}

const toRecord = (row: Row): EntityRelationRecord => ({
  ...(row.scope === 'shared' ? {} : { scope: toScope(String(row.scope)) }),
  id: String(row.id), fromEntityId: brandString<EntityId>(String(row.from_entity_id)), fromName: String(row.from_name), relation: String(row.relation),
  toEntityId: brandString<EntityId>(String(row.to_entity_id)), toName: String(row.to_name), note: String(row.note), validFrom: Number(row.valid_from),
  ...(typeof row.valid_until === 'number' ? { validUntil: row.valid_until } : {}), updatedAt: Number(row.updated_at),
})

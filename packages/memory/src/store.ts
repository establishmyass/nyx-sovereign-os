/**
 * What she knows about the owner, and the index that finds it: full text, vectors, what belongs together, and what stood
 * there before. The memories themselves stand in files, see `files.ts`.
 * @module @nyx-os/memory/store
 */

import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { NyxError, VersionLog, brandString, leaveNothing, openPrivateDatabase, protectSearch, type Change, type Gone } from '@nyx-os/kernel'
import {
  cosineSimilarity,
  deserializeAnyEmbedding,
  deserializeEmbedding,
  embedText,
  serializeAnyEmbedding,
  serializeEmbedding,
  type DenseEmbedder,
} from './embeddings.ts'
import {
  AVATAR_ACCESSORIES,
  AVATAR_COLORS,
  AVATAR_EXPRESSIONS,
  AVATAR_SHAPES,
  DEFAULT_PERSONA_PROFILE,
  DEFAULT_PRIMARY_AVATAR,
} from './persona.ts'
import { splitDocument, versionsOfDocument, type DocumentImport, type DocumentResult } from './documents.ts'
import { MemoryValidationError } from './errors.ts'
import { MemoryFiles, newId, type Shelf, type Standing, type Times } from './files.ts'
import { MemoryHistory, type GitRunner } from './history.ts'
import { LearnedStore } from './learned.ts'
import { settleNames } from './names.ts'
import { firstWords, isYes, plain, readList, readPage, type Page } from './page.ts'
import { PromiseStore } from './promises.ts'
import { RelationStore, ThingStore } from './relations.ts'
import { canSee, folderOfScope, membersOf, readFolder, seenBy, toScope, type MemoryScope } from './scopes.ts'
import { detectEmbeddedSecret, detectMemoryPoisoning, MemoryPoisoningError, MemorySecretError } from './secret-guard.ts'
import { keywords } from './what-matters.ts'
import type {
  AvatarAccessoryId,
  AvatarColorId,
  AvatarExpressionId,
  AvatarShapeId,
  BotAvatarPatch,
  BotAvatarProfile,
  EarlierMemory,
  MemoryCategory,
  MemoryState,
  MemoryId,
  MemoryProfileSnapshot,
  MemoryRecord,
  MemoryReference,
  MemorySearchHit,
  MemorySearchQuery,
  MemoryTrustTier,
  MemoryUpsertInput,
  PersonaProfile,
  PersonaProfilePatch,
} from './types.ts'

/** Valid MemGate trust tiers ordered from highest to lowest authority. */
export const MEMORY_TRUST_TIERS = ['owner-verified', 'agent-inferred', 'external-untrusted'] as const

const VALID_TRUST_TIERS = new Set<MemoryTrustTier>(MEMORY_TRUST_TIERS)
const TRUST_RANK: Record<MemoryTrustTier, number> = {
  'owner-verified': 3,
  'agent-inferred': 2,
  'external-untrusted': 1,
}
const TRUST_SCORE_DELTA: Record<MemoryTrustTier, number> = {
  'owner-verified': 0.8,
  'agent-inferred': 0,
  'external-untrusted': -1.5,
}
const OWNER_VERIFIED_SOURCES = new Set(['owner', 'user', 'console', 'awakening'])
const EXTERNAL_UNTRUSTED_SOURCES = new Set(['external', 'untrusted', 'web_fetch', 'webhook'])

const VALID_CATEGORIES = new Set<MemoryCategory>([
  'identity',
  'preference',
  'goal',
  'relationship',
  'project',
  'routine',
  'episodic',
  'knowledge',
])

const MAX_RECALL_LIMIT = 50
const DEFAULT_RECALL_LIMIT = 10
const SEMANTIC_THRESHOLD = 0.18
/** The newest ones, which are compared one by one. */
const MOST_COMPARED = 5000

type SqlRow = Record<string, SQLOutputValue>

// Don't copy multi-kilobyte vectors into JS for lists, version history or file handling.
const RECORD = 'id, key, category, content, tags, importance, pinned, source, trust_tier, superseded_by, scope, created_at, updated_at, access_count'

function asString(value: SQLOutputValue | undefined, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asNumber(value: SQLOutputValue | undefined, fallback = 0): number {
  return typeof value === 'number' ? value : fallback
}

function asOptionalString(value: SQLOutputValue | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asBlob(value: SQLOutputValue | undefined): Uint8Array | undefined {
  return value instanceof Uint8Array ? value : undefined
}

function parseCategory(value: string): MemoryCategory {
  if (VALID_CATEGORIES.has(value as MemoryCategory)) return value as MemoryCategory
  return 'knowledge'
}

function parseTrustTier(value: string): MemoryTrustTier {
  if (VALID_TRUST_TIERS.has(value as MemoryTrustTier)) return value as MemoryTrustTier
  return 'agent-inferred'
}

function resolveTrustTier(explicit: MemoryTrustTier | undefined, source: string): MemoryTrustTier {
  if (explicit !== undefined && VALID_TRUST_TIERS.has(explicit)) return explicit
  const normalized = source.trim().toLowerCase()
  if (OWNER_VERIFIED_SOURCES.has(normalized)) return 'owner-verified'
  if (EXTERNAL_UNTRUSTED_SOURCES.has(normalized)) return 'external-untrusted'
  return 'agent-inferred'
}

function parseTags(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch (error) {
    // Corrupted tag JSON degrades to an empty list rather than breaking recall.
    void error
    return []
  }
}

const scopeOf = (row: SqlRow | undefined): MemoryScope => (asOptionalString(row?.scope) ?? 'shared') as MemoryScope
/** Every key stands only once in the table, and two bots may use the same one. So one that isn't for all has its scope behind it there. */
const keyInTable = (key: string, scope: MemoryScope): string => scope === 'shared' ? key : `${key}@${scope}`
const keyOf = (row: SqlRow): string => { const key = asString(row.key); const end = `@${scopeOf(row)}`; return key.endsWith(end) ? key.slice(0, -end.length) : key }
/** What an address such as nyx://preference/mem_1 names. An id or a key stands for itself. */
export const idOf = (address: string): string => address.trim().startsWith('nyx://') ? address.trim().split('/').at(-1) ?? '' : address.trim()

function rowToMemory(row: SqlRow): MemoryRecord {
  const key = keyOf(row) || undefined
  const supersededBy = asOptionalString(row.superseded_by)
  return {
    id: brandString<MemoryId>(asString(row.id)),
    ...(key === undefined ? {} : { key }),
    category: parseCategory(asString(row.category)),
    content: asString(row.content),
    scope: scopeOf(row),
    tags: parseTags(asString(row.tags, '[]')),
    importance: asNumber(row.importance, 5),
    pinned: asNumber(row.pinned, 0) === 1,
    source: asString(row.source, 'agent'),
    trustTier: parseTrustTier(asString(row.trust_tier, 'agent-inferred')),
    ...(supersededBy === undefined ? {} : { supersededBy: brandString<MemoryId>(supersededBy) }),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
    accessCount: asNumber(row.access_count),
  }
}

/** What the search by meaning reads. */
const wordsOf = ({ key, category, content, tags }: MemoryRecord): string => `${key ?? ''} ${category} ${content} ${tags.join(' ')}`

/** The columns that a version keeps. What it was asked for and when is no part of it. */
const stateOf = (row: SqlRow | undefined): MemoryState | undefined => row === undefined ? undefined : {
  key: keyOf(row), category: parseCategory(asString(row.category)), content: asString(row.content), tags: parseTags(asString(row.tags, '[]')), importance: asNumber(row.importance, 5),
  pinned: asNumber(row.pinned, 0) === 1, source: asString(row.source, 'agent'), trustTier: parseTrustTier(asString(row.trust_tier, 'agent-inferred')), supersededBy: asString(row.superseded_by),
  // One for everybody says nothing about that, as from the time when all of them were.
  ...(scopeOf(row) === 'shared' ? {} : { scope: scopeOf(row) }),
}

/**
 * Convert free-form user or model search text into a safe FTS5 MATCH expression.
 * Every token is double-quoted so punctuation like `@`, `+`, `:`, or quotes never
 * triggers an FTS5 parser syntax error.
 * @param rawQuery - raw search string.
 * @returns sanitized FTS5 query string, or `undefined` when no searchable tokens exist.
 */
export function buildSafeFtsQuery(rawQuery: string): string | undefined {
  const tokens = rawQuery.match(/[\p{L}\p{N}_]+/gu)
  if (!tokens || tokens.length === 0) return undefined
  const unique: string[] = []
  const seen = new Set<string>()
  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    unique.push(`"${token.replaceAll('"', '""')}"`)
    if (unique.length >= 24) break
  }
  return unique.join(' OR ')
}

/**
 * Clamp text to a maximum UTF-8 byte length without splitting a Unicode scalar value.
 * @param text - input string.
 * @param maxBytes - non-negative UTF-8 byte limit.
 * @returns text guaranteed to encode within `maxBytes` UTF-8 bytes.
 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffix = '...'
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const budget = maxBytes > suffixBytes ? maxBytes - suffixBytes : maxBytes
  let out = ''
  let used = 0
  for (const ch of text) {
    const next = Buffer.byteLength(ch, 'utf8')
    if (used + next > budget) break
    out += ch
    used += next
  }
  return maxBytes > suffixBytes ? out + suffix : out
}

function normalizeImportance(value: number | undefined): number {
  if (value === undefined) return 5
  if (!Number.isFinite(value)) throw new MemoryValidationError('Memory importance must be a finite number.')
  return Math.max(1, Math.min(10, Math.round(value)))
}

/**
 * Compute Ebbinghaus spaced-repetition recency multiplier in `(0, 1]`.
 * Pinned core memories never decay; recalled memories strengthen their stability window.
 * @param updatedAt - epoch milliseconds when memory was last updated.
 * @param accessCount - number of times the memory has been recalled.
 * @param pinned - whether the memory is pinned to core identity.
 * @param now - reference epoch milliseconds.
 * @returns decay multiplier in `(0, 1]`.
 */
export function computeRecencyWeight(
  updatedAt: number,
  accessCount: number,
  pinned: boolean,
  now: number = Date.now(),
): number {
  if (pinned) return 1
  const ageDays = Math.max(0, (now - updatedAt) / 86_400_000)
  const stabilityDays = 14 * (1 + Math.log1p(Math.max(0, accessCount)))
  return Number(Math.exp(-ageDays / stabilityDays).toFixed(4))
}

function assertCleanSecret(label: string, value: string | undefined): void {
  if (value === undefined) return
  const matched = detectEmbeddedSecret(value)
  if (matched !== undefined) throw new MemorySecretError(`${matched} (${label})`)
  const poisoned = detectMemoryPoisoning(value)
  if (poisoned !== undefined) throw new MemoryPoisoningError(`${poisoned} (${label})`)
}

/** Without another word, a change is hers. */
const HERS: Change = { by: 'nyx' }

/** A service that turns words into numbers, so that a search finds what means the same. The owner chose it for this. */
export interface MeaningService {
  /** Another name means other numbers, so all of them are made again. */
  readonly name: string
  readonly embed: DenseEmbedder
}

export interface MemoryStoreOptions {
  /** Where her memory stands as files. Without it there is only the database, as in a test. */
  readonly folder?: string | undefined
  /** Without it, or without Git on this computer, there is no history of the folder. */
  readonly git?: ((folder: string) => GitRunner) | undefined
  /** The title from the settings of the server, as it stands there. */
  readonly titleSetting?: string | undefined
}

async function doesAnswer(service: MeaningService): Promise<boolean> {
  try { return ((await service.embed('Nyx'))?.length ?? 0) > 0 } catch { return false }
}

const fingerprint = (text: string): string => createHash('sha256').update(plain(text)).digest('hex')

/** What she knows: files that people can read, and an index of them for full text, vectors and relations. */
export class PersonalMemoryStore implements Shelf<MemoryState> {
  readonly prefix = 'mem_'
  private readonly db: DatabaseSync
  private readonly maxContentBytes: number
  private meaning: MeaningService | undefined
  readonly files: MemoryFiles
  readonly history: MemoryHistory | undefined
  /** What she learned about working with the owner. */
  readonly learned: LearnedStore
  readonly promises: PromiseStore
  readonly things: ThingStore
  readonly relations: RelationStore
  private readonly versions: VersionLog<MemoryState>
  private closed = false

  /**
   * @param dbPath - filesystem path for the SQLite file, or `:memory:`.
   * @param maxContentBytes - maximum allowed UTF-8 byte length per memory entry.
   */
  constructor(dbPath: string, maxContentBytes: number, { folder, git, titleSetting }: MemoryStoreOptions = {}) {
    this.maxContentBytes = maxContentBytes
    this.db = openPrivateDatabase(dbPath)
    try {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON')
      this.initializeSchema()
      this.keepSearchClean()
    } catch (error) {
      this.db.close()
      throw error
    }
    this.files = new MemoryFiles(this.db, folder)
    this.versions = new VersionLog(this.db, 'memory')
    this.versions.catchUp(() => new Map((this.db.prepare(`SELECT ${RECORD} FROM memories`).all() as SqlRow[]).map(row => [asString(row.id), stateOf(row) as MemoryState])))
    this.files.add(this)
    this.learned = new LearnedStore(this.db, this.files, assertCleanSecret)
    this.promises = new PromiseStore(this.db, this.files, assertCleanSecret)
    this.things = new ThingStore(this.db, this.files, assertCleanSecret)
    this.relations = new RelationStore(this.db, this.files, assertCleanSecret, this.things)
    settleNames(this.db, this.files, titleSetting)
    this.history = folder === undefined || git === undefined ? undefined : new MemoryHistory(folder, git(folder), { current: () => this.files.current(), gone: () => this.wiped() })
    this.files.open(this.history)
    // An older Nyx deletes one and leaves the older words behind, where only she would find them.
    const left = this.db.prepare("SELECT id FROM memories WHERE superseded_by IS NOT NULL AND superseded_by NOT IN (SELECT id FROM memories)").all() as SqlRow[]
    if (left.length > 0) this.files.at(() => { for (const { id } of left) this.letGo(asString(id), { by: 'found' }) })
  }

  /** Several changes that belong together: all of them happen or none, and they are one step in the history. */
  together<Result>(work: () => Result): Result { return this.files.at(work) }

  // ── Search by meaning ──────────────────────────────────────────────────────

  /** From now on this service reads every memory, and every search. Undefined turns it off, and nothing of its work stays. */
  useMeaning(service: MeaningService | undefined): void {
    this.meaning = service
    const previous = this.files.note('meaning')
    if (service !== undefined && previous === service.name) return
    const erased = this.files.at(() => {
      const { changes } = this.db.prepare('UPDATE memories SET dense_embedding = NULL WHERE dense_embedding IS NOT NULL').run()
      if (previous !== (service?.name ?? '')) this.files.setNote('meaning', service?.name ?? '')
      return Number(changes) > 0 || Boolean(previous)
    })
    if (erased) leaveNothing(this.db)
  }

  /** Let the service read what it hasn't read yet. It ends when the service doesn't answer, and goes on the next time. */
  async fillMeaning(): Promise<void> {
    const service = this.meaning
    if (service === undefined || this.closed) return
    for (const { id } of this.db.prepare('SELECT id FROM memories WHERE dense_embedding IS NULL AND superseded_by IS NULL ORDER BY updated_at DESC').all() as SqlRow[]) {
      if (this.meaning !== service || this.closed) return
      const row = this.row(asString(id))
      if (row === undefined || row.dense_embedding !== null) continue
      // One that is too long for a small model doesn't keep the others from being read.
      if (!await this.readMeaning(rowToMemory(row)) && (this.meaning !== service || this.closed || !await doesAnswer(service))) return
    }
  }

  private async readMeaning(memory: MemoryRecord): Promise<boolean> {
    const service = this.meaning
    if (service === undefined || this.closed) return false
    const text = wordsOf(memory)
    try {
      const vector = await service.embed(text)
      if (vector === undefined || vector.length === 0 || this.closed || this.meaning !== service) return false
      // It may say something else by now.
      const row = this.row(memory.id)
      if (row !== undefined && wordsOf(rowToMemory(row)) === text) this.db.prepare('UPDATE memories SET dense_embedding = ? WHERE id = ?').run(serializeAnyEmbedding(vector), memory.id)
      return true
    } catch {
      // Without an answer she searches by words.
      return false
    }
  }

  private initializeSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        key TEXT UNIQUE,
        category TEXT NOT NULL,
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        importance INTEGER NOT NULL DEFAULT 5,
        pinned INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'agent',
        trust_tier TEXT NOT NULL DEFAULT 'agent-inferred',
        superseded_by TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        access_count INTEGER NOT NULL DEFAULT 0,
        embedding BLOB,
        dense_embedding BLOB
      ) STRICT;

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        id UNINDEXED,
        key,
        category,
        content,
        tags
      );

      CREATE TABLE IF NOT EXISTS persona_profile (
        id TEXT PRIMARY KEY,
        agent_name TEXT NOT NULL,
        owner_title TEXT NOT NULL,
        archetype TEXT NOT NULL,
        mood TEXT NOT NULL,
        intimacy_level INTEGER NOT NULL,
        custom_charter TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS bot_avatars (
        bot_id TEXT PRIMARY KEY,
        shape TEXT NOT NULL,
        color TEXT NOT NULL,
        expression TEXT NOT NULL,
        accessory TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        custom_image TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      ) STRICT;
    `)
    this.ensureEmbeddingColumn()
    this.ensureTrustAndSupersedeColumns()
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS memories_recent ON memories(updated_at) WHERE superseded_by IS NULL;
      CREATE INDEX IF NOT EXISTS memories_replaced ON memories(superseded_by) WHERE superseded_by IS NOT NULL;
    `)
  }

  private ensureEmbeddingColumn(): void {
    const columns = this.db.prepare('PRAGMA table_info(memories)').all() as SqlRow[]
    if (!columns.some(col => asString(col.name) === 'embedding')) {
      this.db.exec('ALTER TABLE memories ADD COLUMN embedding BLOB')
    }
    if (!columns.some(col => asString(col.name) === 'dense_embedding')) {
      this.db.exec('ALTER TABLE memories ADD COLUMN dense_embedding BLOB')
    }
  }

  private ensureTrustAndSupersedeColumns(): void {
    const columns = this.db.prepare('PRAGMA table_info(memories)').all() as SqlRow[]
    if (!columns.some(col => asString(col.name) === 'trust_tier')) {
      this.db.exec('ALTER TABLE memories ADD COLUMN trust_tier TEXT NOT NULL DEFAULT \'agent-inferred\'')
    }
    if (!columns.some(col => asString(col.name) === 'superseded_by')) {
      this.db.exec('ALTER TABLE memories ADD COLUMN superseded_by TEXT')
    }
    if (!columns.some(col => asString(col.name) === 'scope')) {
      this.db.exec("ALTER TABLE memories ADD COLUMN scope TEXT NOT NULL DEFAULT 'shared'")
    }
  }

  /** Words that go leave the index of the search too, and not only the list of what it finds. */
  private keepSearchClean(): void {
    protectSearch(this.db, 'memories_fts', () => {
      const add = this.db.prepare('INSERT INTO memories_fts (id, key, category, content, tags) VALUES (?, ?, ?, ?, ?)')
      for (const row of this.db.prepare('SELECT id, key, scope, category, content, tags FROM memories WHERE superseded_by IS NULL').iterate()) {
        add.run(asString(row.id), keyOf(row), asString(row.category), asString(row.content), parseTags(asString(row.tags)).join(' '))
      }
    })
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new NyxError('Personal memory store is closed.', 'MEMORY_STORE_CLOSED')
    }
  }

  /**
   * Insert a new memory entry, or update the existing record when `input.key` matches.
   * Rejects plaintext secrets and oversized payloads before modifying the database.
   * @param input - memory fields to store.
   * @returns the persisted {@link MemoryRecord}.
   */
  remember(input: MemoryUpsertInput, change: Change = HERS): MemoryRecord {
    const record = this.rememberInternal(input, change)
    void this.readMeaning(record)
    return record
  }

  /** Only ask a service to read a batch after its last part has been accepted. */
  private importTogether(work: () => MemoryRecord[]): number {
    const records = this.files.at(work)
    for (const record of records) void this.readMeaning(record)
    return records.length
  }

  importFacts(lines: readonly string[], change: Change): number {
    return this.importTogether(() => {
      const rows = this.db.prepare("SELECT content FROM memories WHERE scope IN ('shared', 'private:primary') AND superseded_by IS NULL").all()
      const known = new Set(rows.map(row => asString(row.content).toLowerCase()))
      return lines.flatMap(content => {
        const key = content.toLowerCase()
        if (known.has(key)) return []
        known.add(key)
        return [this.rememberInternal({ category: 'knowledge', scope: 'private:primary', content, source: 'app-import', trustTier: 'owner-verified' }, change)]
      })
    })
  }

  importDocument(input: DocumentImport, change: Change): DocumentResult {
    const { filename, replaceId } = input
    const { chars, chunks } = splitDocument(input)
    // Include boundaries in the check, even when the two halves would each pass on their own.
    assertCleanSecret('document', chunks.join(''))
    assertCleanSecret('filename', filename)
    const named = this.db.prepare("SELECT * FROM memories WHERE source = 'kb-ingest' AND scope IN ('shared','private:primary') AND superseded_by IS NULL AND instr(content, ?) = 1").all(`[KB ${filename} #`) as SqlRow[]
    const previous = versionsOfDocument(filename, named.map(rowToMemory))
    const info = { chars, chunks: chunks.length, coverage: 100 }
    if (input.preview === true) {
      return { ...info, chunksStored: 0, previous: [...previous].map(([documentId, items]) => ({
        documentId, shared: items.some(item => item.scope === 'shared'), chunks: items.length, beginning: items[0]?.content.split('\n')[1]?.slice(0, 80).toWellFormed() ?? '',
        updatedAt: Math.max(...items.map(item => item.updatedAt)),
      })) }
    }
    const old = replaceId === undefined ? [] : previous.get(replaceId)
    if (old === undefined) throw new MemoryValidationError('This copy has changed. Check the file again before replacing it.')
    const scope = old[0]?.scope ?? 'private:primary'
    if (old.some(item => item.scope !== scope)) throw new MemoryValidationError('This document has mixed visibility. Recheck before replacing it.')
    if (scope === 'shared' && input.allowSharedReplacement !== true) throw new MemoryValidationError('Replacing this copy shares the new document with all bots. Review the file first.')
    const documentId = replaceId ?? randomBytes(12).toString('hex')
    const chunksStored = this.importTogether(() => {
      const records = chunks.map((chunk, i) => {
        const key = `kb:doc:${documentId}:${i + 1}`
        if (this.rowWithKey(key, scope)?.id !== old[i]?.id) throw new MemoryValidationError('This copy has changed. Check the file again before replacing it.')
        return this.rememberInternal({ key, scope, category: 'knowledge', content: `[KB ${filename} #${i + 1}/${chunks.length}]\n${chunk}`, source: 'kb-ingest' }, change)
      })
      for (const item of old.slice(chunks.length)) this.letGo(item.id, change)
      return records
    })
    return { ...info, documentId, chunksStored }
  }

  private rememberInternal(input: MemoryUpsertInput, change: Change, freshId = newId(this.prefix)): MemoryRecord {
    this.ensureOpen()
    if (!VALID_CATEGORIES.has(input.category)) {
      throw new MemoryValidationError(`Unsupported memory category "${input.category}".`)
    }
    const content = plain(input.content)
    if (content.length === 0) {
      throw new MemoryValidationError('Memory content cannot be empty.')
    }
    const bytes = Buffer.byteLength(content, 'utf8')
    if (bytes > this.maxContentBytes) {
      throw new MemoryValidationError(
        `Memory content is ${bytes} UTF-8 bytes, exceeding the configured limit of ${this.maxContentBytes} bytes.`,
      )
    }
    const known = input.id === undefined ? undefined : this.row(input.id)
    if (input.id !== undefined && known === undefined) throw new MemoryValidationError('That memory is gone already.')
    const scope = input.scope === undefined ? scopeOf(known) : toScope(input.scope)
    const wanted = input.key?.trim() || (known === undefined ? undefined : keyOf(known) || undefined)
    // A name that another one has where this one goes stays with that one.
    const isTaken = known !== undefined && wanted !== undefined && (this.rowWithKey(wanted, scope)?.id ?? known.id) !== known.id
    const key = isTaken ? undefined : wanted
    const tags = [...new Set((input.tags ?? []).map(tag => tag.trim()).filter(tag => tag.length > 0))]
    assertCleanSecret('content', content)
    assertCleanSecret('key', key)
    for (const tag of tags) assertCleanSecret('tag', tag)

    const importance = normalizeImportance(input.importance)
    const source = input.source?.trim() || 'agent'
    return this.files.at(() => {
      const existing = known ?? (key === undefined ? undefined : this.rowWithKey(key, scope))
      const id = existing === undefined ? freshId : asString(existing.id)
      this.write(id, { key: key ?? '', category: input.category, content, tags, importance, pinned: input.pinned === true, source, trustTier: resolveTrustTier(input.trustTier, source), supersededBy: '', ...(scope === 'shared' ? {} : { scope }) }, change)
      return this.need(id)
    })
  }

  private rowWithKey(key: string, scope: MemoryScope): SqlRow | undefined { return this.db.prepare('SELECT * FROM memories WHERE key = ?').get(keyInTable(key, scope)) as SqlRow | undefined }

  /** The one that an id or a key means to a bot, or its address. The key of its own memory comes before the one for all. */
  find(idOrKey: string, bot?: string): MemoryRecord | undefined {
    const name = idOf(idOrKey)
    const rows = this.db.prepare("SELECT * FROM memories WHERE id = ? OR key = ? OR (scope <> 'shared' AND substr(key, 1, ?) = ?) ORDER BY id = ? DESC, scope = 'shared', updated_at DESC").all(name, name, name.length + 1, `${name}@`, name) as SqlRow[]
    return rows.map(rowToMemory).find(({ id, key, scope }) => (id === name || key === name) && canSee(scope, bot))
  }

  private row(id: string): SqlRow | undefined { return this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as SqlRow | undefined }

  private need(id: string): MemoryRecord {
    const row = this.row(id)
    if (row === undefined) throw new MemoryValidationError('That memory is gone already.')
    return rowToMemory(row)
  }

  /** The one place where a memory changes: the row, what the search reads, and the line that says what it was before. */
  private write(id: string, state: MemoryState | undefined, change: Change, times?: Times): void {
    this.files.at(() => {
      this.files.notice(id)
      const now = Date.now()
      const before = this.row(id)
      // FTS5 cannot seek on an UNINDEXED column. Avoid a full scan on each
      // insertion (and every row during a rebuild) when no old entry exists.
      if (before?.superseded_by === null) this.db.prepare('DELETE FROM memories_fts WHERE id = ?').run(id)
      if (state === undefined) {
        this.db.prepare('DELETE FROM memories WHERE id = ?').run(id)
      } else {
        const { key, category, content, tags, importance, pinned, source, trustTier, supersededBy, scope = 'shared' } = state
        this.db.prepare(`
          INSERT INTO memories (id, key, category, content, tags, importance, pinned, source, trust_tier, superseded_by, scope, created_at, updated_at, access_count)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
          ON CONFLICT(id) DO UPDATE SET key = excluded.key, category = excluded.category, content = excluded.content, tags = excluded.tags, importance = excluded.importance, pinned = excluded.pinned,
            source = excluded.source, trust_tier = excluded.trust_tier, superseded_by = excluded.superseded_by, scope = excluded.scope, updated_at = excluded.updated_at
        `).run(id, key === '' ? null : keyInTable(key, scope), category, content, JSON.stringify(tags), importance, pinned ? 1 : 0, source, trustTier, supersededBy || null, scope, times?.created ?? now, times?.updated ?? now)
        this.index(id, state)
      }
      this.versions.note(id, stateOf(before), state, change, now)
      this.files.touch(id, change)
    })
  }

  /** What the search reads about one memory. All of it can be made again from the memory itself. */
  private index(id: string, { key, category, content, tags, supersededBy }: MemoryState, isSame = false): void {
    const tagsText = tags.join(' ')
    // What the service for meaning made of the same words stays, because it would have to read all of them again.
    this.db.prepare(`UPDATE memories SET embedding = ?${isSame ? '' : ', dense_embedding = NULL'} WHERE id = ?`).run(serializeEmbedding(embedText(`${key} ${category} ${content} ${tagsText}`)), id)
    // One that isn't true any more is only found by who asks for those.
    if (supersededBy === '') this.db.prepare('INSERT INTO memories_fts (id, key, category, content, tags) VALUES (?, ?, ?, ?, ?)').run(id, key, category, content, tagsText)
  }

  /** Read all files again, and make everything else from them. @returns how many things she knows */
  rebuild(): number {
    this.ensureOpen()
    this.files.look({ isRebuild: true })
    this.files.at(() => {
      this.db.exec('DELETE FROM memories_fts')
      for (const id of this.ids()) this.index(id, stateOf(this.row(id)) as MemoryState, true)
    })
    void this.fillMeaning()
    return this.files.all().reduce((sum, shelf) => sum + shelf.ids().length, 0)
  }

  // ── Its file ───────────────────────────────────────────────────────────────

  ids(): string[] { return (this.db.prepare('SELECT id FROM memories').all() as SqlRow[]).map(row => asString(row.id)) }

  now(id: string): Standing<MemoryState> | undefined {
    const row = this.row(id)
    const state = stateOf(row)
    return row === undefined || state === undefined ? undefined : { state: { ...state, content: plain(state.content), importance: normalizeImportance(state.importance), source: state.source.trim() || 'agent' }, created: asNumber(row.created_at), updated: asNumber(row.updated_at) }
  }

  page({ key, category, content, tags, importance, pinned, source, trustTier, supersededBy, scope }: MemoryState): Page {
    const isOver = supersededBy !== ''
    return {
      folder: `${folderOfScope(scope ?? 'shared')}${isOver ? 'earlier' : category}`,
      name: content.slice(0, 200),
      head: {
        name: key, kind: isOver ? category : undefined, 'replaced-by': supersededBy, 'always-in-mind': pinned ? 'yes' : undefined, importance: importance === 5 ? undefined : String(importance), tags, trust: trustTier, source,
      },
      text: content,
    }
  }

  read(head: Readonly<Record<string, string>>, text: string, folder: string, before: MemoryState | undefined): MemoryState {
    if (text === '') throw new MemoryValidationError('There is no text in it.')
    if (Buffer.byteLength(text) > this.maxContentBytes) throw new MemoryValidationError(`It is too long for one memory. There is room for ${this.maxContentBytes} bytes.`)
    const { scope, rest: [kind = ''] } = readFolder(folder)
    const isOver = kind === 'earlier' && (head['replaced-by'] ?? '') !== ''
    const isBare = Object.keys(head).length === 0 && before !== undefined
    const category = parseCategory(kind === 'earlier' ? head.kind ?? '' : kind)
    const own = scope === 'shared' ? {} : { scope }
    const state: MemoryState = isBare ? { ...before, category, content: text } : {
      key: head.name ?? '', category, content: text, tags: readList(head.tags), importance: normalizeImportance(head.importance === undefined ? undefined : Number(head.importance)), pinned: isYes(head['always-in-mind']),
      source: head.source ?? 'file', trustTier: head.trust === undefined ? 'owner-verified' : parseTrustTier(head.trust), supersededBy: isOver ? head['replaced-by'] ?? '' : '', ...own,
    }
    assertCleanSecret('content', state.content)
    assertCleanSecret('name', state.key)
    for (const tag of state.tags) assertCleanSecret('tag', tag)
    return state
  }

  line({ key, content, trustTier, supersededBy }: MemoryState): string {
    return [firstWords(content), key === '' ? '' : `(${key})`, trustTier === 'external-untrusted' ? '[from outside]' : '', supersededBy === '' ? '' : '[not true any more]'].filter(Boolean).join(' ')
  }

  /** What a file says, or an earlier day. A key that another one has by now stays with that one. */
  put(id: string, state: MemoryState | undefined, change: Change, times?: Times): void {
    if (state === undefined) { this.files.at(() => { this.letGo(id, change) }); return }
    const holder = state.key === '' ? undefined : this.rowWithKey(state.key, state.scope ?? 'shared')
    this.write(id, holder === undefined || asString(holder.id) === id ? state : { ...state, key: '' }, change, times)
    void this.readMeaning(this.need(id))
  }

  /** One goes, and with it the ones whose place it had taken. */
  private letGo(id: string, change: Change): void { for (const one of [id, ...this.replacedBy(id)]) this.write(one, undefined, change) }

  /**
   * Supersede an outdated or contradicted memory with a replacement record while preserving the
   * old row linked via `superseded_by` (EverOS / Memory-Centric Continual Learning).
   * @param oldIdOrKey - existing memory id or key to retire.
   * @param replacement - replacement memory entry to store.
   * @returns newly persisted replacement {@link MemoryRecord}.
   */
  supersedeMemory(oldIdOrKey: string, replacement: MemoryUpsertInput, change: Change = HERS, bot?: string): MemoryRecord {
    this.ensureOpen()
    const target = this.find(oldIdOrKey, bot)
    const state = target === undefined ? undefined : stateOf(this.row(target.id))
    if (target === undefined || state === undefined) throw new MemoryValidationError(`There is no memory "${oldIdOrKey.trim().slice(0, 80)}".`)
    const record = this.files.at(() => {
      // What takes its place is known to the same ones, unless somebody says otherwise.
      const input = { ...replacement, scope: replacement.scope ?? target.scope }
      // Otherwise the others would lose what they know, and never hear why.
      if (input.scope !== 'shared' && (target.scope === 'shared' || membersOf(target.scope).some(member => !membersOf(input.scope).includes(member)))) throw new MemoryValidationError('Others know the old one too. Save the new one without replacing it, or for all who know the old one.')
      // She saved the new words a moment ago, and says only now what they replace.
      const same = this.sameWords(input.content, input.scope, target.id)
      const fresh = same ?? newId(this.prefix)
      // Only one can have a key, so the old one lets go of it first.
      const retired = { ...state, key: state.key !== '' && input.key?.trim() === state.key ? '' : state.key, pinned: false }
      this.write(target.id, { ...retired, supersededBy: fresh }, change)
      const created = this.rememberInternal(same === undefined ? input : { ...input, id: same }, change, fresh)
      // The key belonged to a third one, which has the new words now.
      if (created.id !== fresh) this.write(target.id, { ...retired, supersededBy: created.id }, change)
      return created
    })
    void this.readMeaning(record)
    return record
  }

  private sameWords(content: string, scope: MemoryScope, besides: string): string | undefined {
    const row = this.db.prepare('SELECT id FROM memories WHERE content = ? AND scope = ? AND id <> ? AND superseded_by IS NULL').get(plain(content), scope, besides) as SqlRow | undefined
    return row === undefined ? undefined : asString(row.id)
  }

  /** Others about the same thing. One of them may not be true any more, now that this is. */
  async closeTo(memory: MemoryRecord, bot: string | undefined): Promise<MemoryRecord[]> {
    const words = keywords(memory.content)
    const isClose = (other: MemoryRecord): boolean => {
      const theirs = keywords(other.content)
      const shared = [...words].filter(word => theirs.has(word)).length
      return shared > 0 && shared / Math.min(words.size, theirs.size) >= 0.5
    }
    const hits = await this.recallAsync({ query: memory.content, limit: 12, isQuiet: true, ...(bot === undefined ? {} : { bot }) })
    return hits.filter(({ record, semanticScore = 0 }) => record.id !== memory.id && record.source !== 'kb-ingest' && (semanticScore >= 0.45 || isClose(record))).slice(0, 3).map(({ record }) => record)
  }

  /**
   * Retrieve ranked memories combining safe FTS5 BM25 matching with local multilingual
   * semantic vector similarity, dense vector similarity, KG spreading activation, and RRF fusion.
   */
  recall(query: MemorySearchQuery): MemorySearchHit[] {
    return this.recallWithDenseQuery(query, undefined)
  }

  /** The same with the service for meaning, when the owner chose one. */
  async recallAsync(query: MemorySearchQuery): Promise<MemorySearchHit[]> {
    const rawQuery = query.query.trim()
    let denseQueryVec: Float32Array | undefined
    if (rawQuery.length > 0 && this.meaning !== undefined) {
      try {
        denseQueryVec = await this.meaning.embed(rawQuery)
      } catch {
        denseQueryVec = undefined
      }
    }
    return this.recallWithDenseQuery(query, denseQueryVec)
  }

  private recallWithDenseQuery(
    query: MemorySearchQuery,
    denseQueryVec: Float32Array | undefined,
  ): MemorySearchHit[] {
    this.ensureOpen()
    const limit = Math.max(1, Math.min(MAX_RECALL_LIMIT, Math.trunc(query.limit ?? DEFAULT_RECALL_LIMIT)))
    const rawQuery = query.query.trim()
    const ftsQuery = buildSafeFtsQuery(rawQuery)
    const includeSuperseded = query.includeSuperseded === true
    const minTrustRank = query.minTrustTier !== undefined ? TRUST_RANK[query.minTrustTier] : 0

    const merged = new Map<string, {
      record: MemoryRecord
      lexical: number
      semantic: number
      denseSim: number
      graphBoost: number
    }>()
    const now = Date.now()
    const neighborLower = rawQuery.length > 0 ? this.relations.near(rawQuery, query.bot) : []
    const seen = seenBy(query.bot)
    const seenInJoin = seenBy(query.bot, 'm.scope')

    if (rawQuery.length === 0) {
      const clauses: string[] = [seen.sql]
      const params: (string | number)[] = [...seen.params]
      if (!includeSuperseded) clauses.push('superseded_by IS NULL')
      if (query.category !== undefined) {
        clauses.push('category = ?')
        params.push(query.category)
      }
      if (query.pinnedOnly) {
        clauses.push('pinned = 1')
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const rows = this.db.prepare(
        `SELECT * FROM memories ${where} ORDER BY pinned DESC, importance DESC, updated_at DESC LIMIT ?`,
      ).all(...params, limit * 2) as SqlRow[]
      for (const row of rows) {
        const record = rowToMemory(row)
        if (TRUST_RANK[record.trustTier] < minTrustRank) continue
        merged.set(record.id, { record, lexical: 0, semantic: 0, denseSim: 0, graphBoost: 0 })
      }
    } else {
      if (ftsQuery !== undefined) {
        const clauses: string[] = ['memories_fts MATCH ?', seenInJoin.sql]
        const params: (string | number)[] = [ftsQuery, ...seenInJoin.params]
        if (!includeSuperseded) clauses.push('m.superseded_by IS NULL')
        if (query.category !== undefined) {
          clauses.push('m.category = ?')
          params.push(query.category)
        }
        if (query.pinnedOnly) {
          clauses.push('m.pinned = 1')
        }
        const rows = this.db.prepare(`
          SELECT m.*, bm25(memories_fts) AS rank_score
          FROM memories_fts
          JOIN memories m ON m.id = memories_fts.id
          WHERE ${clauses.join(' AND ')}
          ORDER BY (m.pinned * 3.0 + m.importance * 0.4 - bm25(memories_fts)) DESC, m.updated_at DESC
          LIMIT ?
        `).all(...params, Math.max(limit * 3, 25)) as SqlRow[]
        for (const row of rows) {
          const record = rowToMemory(row)
          if (TRUST_RANK[record.trustTier] < minTrustRank) continue
          const bm25Raw = asNumber(row.rank_score, 0)
          merged.set(record.id, { record, lexical: Math.max(0.1, -bm25Raw), semantic: 0, denseSim: 0, graphBoost: 0 })
        }
      }

      const queryVec = embedText(rawQuery)
      const clauses: string[] = [seen.sql]
      const params: (string | number)[] = [...seen.params]
      if (!includeSuperseded) clauses.push('superseded_by IS NULL')
      if (query.category !== undefined) {
        clauses.push('category = ?')
        params.push(query.category)
      }
      if (query.pinnedOnly) {
        clauses.push('pinned = 1')
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      const scanRows = this.db.prepare(
        `SELECT ${RECORD}, embedding${denseQueryVec === undefined ? '' : ', dense_embedding'} FROM memories ${where} ORDER BY updated_at DESC LIMIT ${MOST_COMPARED}`,
      ).iterate(...params)
      for (const row of scanRows) {
        const record = rowToMemory(row)
        if (TRUST_RANK[record.trustTier] < minTrustRank) continue
        const id = record.id
        const tags = record.tags
        const content = record.content
        const haystack = `${content} ${tags.join(' ')}`.toLowerCase()
        let matchedNeighbors = 0
        for (const neighbor of neighborLower) {
          if (haystack.includes(neighbor)) matchedNeighbors += 1
        }
        const graphBoost = Math.min(2.7, Number((matchedNeighbors * 1.35).toFixed(4)))

        const blob = asBlob(row.embedding)
        const storedVec = blob !== undefined
          ? deserializeEmbedding(blob)
          : embedText(`${record.key ?? ''} ${record.category} ${content} ${tags.join(' ')}`)
        const sim = storedVec !== undefined ? cosineSimilarity(queryVec, storedVec) : 0

        let denseSim = 0
        if (denseQueryVec !== undefined) {
          const denseBlob = asBlob(row.dense_embedding)
          const denseVec = denseBlob !== undefined ? deserializeAnyEmbedding(denseBlob) : undefined
          if (denseVec !== undefined && denseVec.length === denseQueryVec.length) {
            denseSim = cosineSimilarity(denseQueryVec, denseVec)
          }
        }

        const existing = merged.get(id)
        if (existing !== undefined) {
          existing.semantic = sim
          existing.denseSim = denseSim
          existing.graphBoost = graphBoost
        } else if (sim >= SEMANTIC_THRESHOLD || denseSim >= 0.35 || graphBoost > 0) {
          merged.set(id, { record, lexical: 0, semantic: sim, denseSim, graphBoost })
        }
      }
    }

    // Reciprocal Rank Fusion (RRF) across lexical, hash-vector, dense-vector, and KG signals.
    const rrfScores = new Map<string, number>()
    const addRrfList = (ids: string[], weight: number): void => {
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i]
        if (id === undefined) continue
        rrfScores.set(id, (rrfScores.get(id) ?? 0) + weight / (20 + i + 1))
      }
    }
    if (rawQuery.length > 0) {
      const entries = [...merged.values()]
      addRrfList(entries.filter(e => e.lexical > 0).sort((a, b) => b.lexical - a.lexical).map(e => e.record.id), 30)
      addRrfList(entries.filter(e => e.semantic > 0).sort((a, b) => b.semantic - a.semantic).map(e => e.record.id), 25)
      addRrfList(entries.filter(e => e.denseSim > 0).sort((a, b) => b.denseSim - a.denseSim).map(e => e.record.id), 45)
      addRrfList(entries.filter(e => e.graphBoost > 0).sort((a, b) => b.graphBoost - a.graphBoost).map(e => e.record.id), 20)
    }

    const ranked = [...merged.values()]
      .map((entry) => {
        const recencyScore = computeRecencyWeight(entry.record.updatedAt, entry.record.accessCount, entry.record.pinned, now)
        const trustDelta = TRUST_SCORE_DELTA[entry.record.trustTier]
        const base = (entry.record.pinned ? 3.0 : 0) + entry.record.importance * 0.4 + trustDelta
        const bestSemantic = Math.max(0, entry.semantic, entry.denseSim)
        const rrfBonus = rrfScores.get(entry.record.id) ?? 0
        const rawScore = base + entry.lexical + bestSemantic * 4.0 + rrfBonus + recencyScore * 1.2 + entry.graphBoost
        const score = Number(rawScore.toFixed(4))
        return {
          record: entry.record,
          score,
          recencyScore,
          ...(entry.graphBoost > 0 ? { graphBoost: entry.graphBoost } : {}),
          ...(rawQuery.length > 0 ? { semanticScore: Number(Math.max(entry.semantic, entry.denseSim).toFixed(4)) } : {}),
        }
      })
      .sort((a, b) => b.score - a.score || b.record.updatedAt - a.record.updatedAt)
      .slice(0, limit)

    if (query.isQuiet === true) return ranked
    const touch = this.db.prepare('UPDATE memories SET access_count = access_count + 1 WHERE id = ?')
    return ranked.map((hit) => {
      touch.run(hit.record.id)
      return {
        ...hit,
        record: { ...hit.record, accessCount: hit.record.accessCount + 1 },
      }
    })
  }

  /** Delete a memory, and with it the ones whose place it took. What the owner deletes, nobody finds in older words. */
  forget(idOrKey: string, change: Change = HERS, bot?: string): boolean {
    this.ensureOpen()
    const memory = this.find(idOrKey, bot)
    if (memory === undefined) return false
    this.files.at(() => { this.letGo(memory.id, change) })
    return true
  }

  /** Reading a memory changes its access count, never the revision of its words or audience. */
  revision(kind: MemoryReference['kind'], id: string): number {
    const row = this.db.prepare('SELECT n FROM versions WHERE kind = ? AND item = ? ORDER BY n DESC LIMIT 1').get(kind, id)
    return Number(row?.n ?? 0)
  }

  /** One memory, also when another one took its place. */
  get(id: string): MemoryRecord | undefined {
    this.ensureOpen()
    const row = this.row(id)
    return row === undefined ? undefined : rowToMemory(row)
  }

  /** Every one whose place this one took, also over several steps. */
  private replacedBy(id: string): string[] {
    const all = new Set([id])
    for (const one of all) for (const row of this.db.prepare('SELECT id FROM memories WHERE superseded_by = ?').all(one) as SqlRow[]) all.add(asString(row.id))
    return [...all].slice(1)
  }

  /** What a memory was before, the newest first, with the ones whose place it took. */
  earlier(id: string): EarlierMemory[] {
    this.ensureOpen()
    const own = this.versions.earlier(id, stateOf(this.row(id))).flatMap(({ n, at, by, state }): EarlierMemory[] => state === undefined || state.supersededBy !== '' ? [] : [{ id, n, at, by, state }])
    const replaced = this.replacedBy(id).flatMap((oldId): EarlierMemory[] => {
      const all = this.versions.of(oldId)
      const last = all.find(({ state }) => state?.supersededBy === '') ?? all.find(({ state }) => state !== undefined)
      return last?.state === undefined ? [] : [{ id: oldId, n: last.n, at: last.at, by: last.by, state: { ...last.state, supersededBy: '' } }]
    })
    return [...own, ...replaced].sort((a, b) => b.at - a.at || b.n - a.n)
  }

  /** Whether she may do this by herself, because only she changed it since then, and all that took its place. */
  isHersToTakeBack(id: string, n: number): boolean {
    return this.versions.isHersToTakeBack(id, n, stateOf(this.row(id)))
      && this.rivalsOf(id, this.versions.need(id, n)).every(rival => this.versions.of(rival).every(({ by }) => by === 'nyx') && this.versions.earlier(rival, stateOf(this.row(rival))).length < this.versions.of(rival).length)
  }

  /** What would have to go when this counts again: all that took its place, one after the other, and the one with its key. */
  private rivalsOf(id: string, { key, scope = 'shared' }: MemoryState): string[] {
    const named = key === '' ? undefined : this.rowWithKey(key, scope)
    const now = stateOf(this.row(id)) ?? this.versions.of(id).find(({ state }) => state !== undefined)?.state
    const all = new Set([now?.supersededBy ?? '', asString(named?.id)].filter(Boolean))
    for (const one of all) { const next = asString(this.row(one)?.superseded_by); if (next !== '') all.add(next) }
    all.delete(id)
    return [...all]
  }

  /** Make an earlier version count again. What took its place since then goes, and when it was deleted, its older words are there again too. */
  bringBack(id: string, n: number, change: Change): MemoryRecord {
    this.ensureOpen()
    const record = this.files.at(() => {
      const state = this.versions.need(id, n)
      const older = this.row(id) === undefined ? this.goneWith(id) : []
      for (const rival of this.rivalsOf(id, state)) {
        const its = stateOf(this.row(rival))
        if (its !== undefined && its.supersededBy === '') this.write(rival, { ...its, key: '', pinned: false, supersededBy: id }, change)
        else if (its !== undefined && its.key === state.key) this.write(rival, { ...its, key: '' }, change)
      }
      this.write(id, { ...state, supersededBy: '' }, change)
      for (const { id: one, last } of older) this.write(one, { ...last, key: '' }, change)
      return this.need(id)
    })
    void this.readMeaning(record)
    return record
  }

  /** The deleted ones whose place this one had taken. */
  private goneWith(id: string): Gone<MemoryState>[] {
    const gone = this.versions.gone()
    const all = new Set([id])
    for (const one of all) for (const { id: other, last } of gone) if (last.supersededBy === one) all.add(other)
    return gone.filter(item => item.id !== id && all.has(item.id))
  }

  /** What was deleted. The one whose place another deleted one had taken comes back with that. */
  listGone(): Gone<MemoryState>[] {
    const gone = this.versions.gone()
    const ids = new Set(gone.map(item => item.id))
    return gone.filter(({ last }) => !ids.has(last.supersededBy))
  }

  /** Nothing of its text stays, in no version, in no file of the history, and nothing of its older words. */
  forgetForGood(id: string): void {
    this.files.at(() => {
      if (this.row(id) !== undefined) throw new MemoryValidationError('Delete it first.')
      for (const one of [...this.goneWith(id).map(item => item.id), id]) { this.versions.empty(one); this.wipe(one) }
    })
    this.finishWipe()
  }

  /** Nothing of the text of one earlier version stays. What counts now stays. */
  forgetVersion(id: string, n: number): void {
    this.files.at(() => {
      const { content } = this.versions.need(id, n)
      const next = asString(this.row(id)?.superseded_by)
      if (next === '') { this.versions.emptySome(id, state => state.content === content); this.wipe(id, content); return }
      // Another one took its place, so all of it can go. What it had replaced itself is that one's now.
      for (const row of this.db.prepare('SELECT * FROM memories WHERE superseded_by = ?').all(id) as SqlRow[]) this.write(asString(row.id), { ...stateOf(row) as MemoryState, supersededBy: next }, { by: 'owner' })
      this.write(id, undefined, { by: 'owner' })
      this.versions.empty(id)
      this.wipe(id)
    })
    this.finishWipe()
  }

  /** The same for a promise, a relation or a thing that was deleted. */
  forgetOther(shelf: PromiseStore | RelationStore | ThingStore, id: string): void {
    this.files.at(() => {
      shelf.forgetForGood(id)
      this.relations.dropNames()
      this.wipe(id)
    })
    this.finishWipe()
  }

  /** The same for one earlier version of a rule. */
  forgetRule(id: string, n: number): void {
    this.files.at(() => { this.wipe(id, this.learned.forgetVersion(id, n)) })
    this.finishWipe()
  }

  /** Note what has to go from the history. It stays noted until it is gone, also over a restart. Only a fingerprint of the words is kept. */
  private wipe(id: string, words?: string): void {
    if (this.history !== undefined) this.files.setNote(`wipe ${id} ${words === undefined ? 'all' : fingerprint(words)}`, '')
  }

  private finishWipe(): void {
    this.history?.wipe()
    leaveNothing(this.db)
  }

  private wiped(): { has(text: string): boolean, done(): void } | undefined {
    const notes = (this.db.prepare("SELECT name FROM memory_notes WHERE name LIKE 'wipe %'").all() as SqlRow[]).map(row => asString(row.name))
    const wanted = new Set(notes)
    return notes.length === 0 ? undefined : {
      has: (raw) => {
        const { head: { id = '' }, text } = readPage(raw)
        if (wanted.has(`wipe ${id} all`)) return true
        // What stands there now stays, also when an earlier version said the same.
        const shelf = this.files.shelfOf(id)
        const now = shelf?.now(id)
        if (shelf !== undefined && now !== undefined && fingerprint(shelf.page(now.state).text) === fingerprint(text)) return false
        return wanted.has(`wipe ${id} ${fingerprint(text)}`)
      },
      done: () => {
        this.files.at(() => {
          const drop = this.db.prepare('DELETE FROM memory_notes WHERE name = ?')
          for (const note of notes) drop.run(note)
        })
        leaveNothing(this.db)
      },
    }
  }

  /** Whether something that was deleted for good still stands in the history, because Git didn't work. */
  get isWipeOpen(): boolean { return this.wiped() !== undefined }

  /** What she changed last, and what it was before. */
  latestChanges(limit: number): ReturnType<VersionLog<MemoryState>['hers']> { return this.versions.hers(limit).filter(({ state }) => state?.supersededBy === '') }

  /** What is always in mind. Without a bot, all of it for the owner. */
  listPinned(bot?: string): MemoryRecord[] {
    this.ensureOpen()
    const seen = seenBy(bot)
    return (this.db.prepare(`SELECT ${RECORD} FROM memories WHERE pinned = 1 AND superseded_by IS NULL AND ${seen.sql} ORDER BY importance DESC, updated_at DESC`).all(...seen.params) as SqlRow[]).map(rowToMemory)
  }

  /** The newest, for the owner. One that was replaced by a newer one is left out. */
  listRecent(limit: number = 50): MemoryRecord[] {
    this.ensureOpen()
    return (this.db.prepare(`SELECT ${RECORD} FROM memories WHERE superseded_by IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT ?`).all(Math.max(1, Math.min(100, Math.trunc(limit)))) as SqlRow[]).map(rowToMemory)
  }

  /** What isn't always in mind, newest first, without anything that came from outside. */
  listQuiet(bot?: string, limit: number = 3000): MemoryRecord[] {
    this.ensureOpen()
    const seen = seenBy(bot)
    return (this.db.prepare(`SELECT ${RECORD} FROM memories WHERE superseded_by IS NULL AND pinned = 0 AND trust_tier <> 'external-untrusted' AND ${seen.sql} ORDER BY updated_at DESC LIMIT ?`).all(...seen.params, limit) as SqlRow[]).map(rowToMemory)
  }

  /**
   * Once a day: two memories with the very same words become one, and the text of what was deleted a month ago goes.
   * Nothing else, because only the owner knows whether something still matters.
   */
  tidy(now: number = Date.now()): { readonly same: number, readonly gone: number } {
    this.ensureOpen()
    const rows = this.db.prepare(`SELECT ${RECORD} FROM memories WHERE superseded_by IS NULL ORDER BY pinned DESC, importance DESC, updated_at DESC`).all() as SqlRow[]
    // Only one that she alone ever wrote can go, and never one that is always in mind or that holds older words.
    const isExtra = ({ id, key, pinned }: MemoryRecord): boolean => key === undefined && !pinned && this.versions.of(id).every(({ by }) => by === 'nyx') && this.replacedBy(id).length === 0
    const all = rows.map(rowToMemory).map(record => ({ record, isExtra: isExtra(record) })).sort((a, b) => Number(a.isExtra) - Number(b.isExtra) || TRUST_RANK[b.record.trustTier] - TRUST_RANK[a.record.trustTier])
    const kept = new Set<string>()
    let same = 0
    for (const { record: { id, category, content, scope }, isExtra: canGo } of all) {
      const words = `${scope} ${category} ${content.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()}`
      if (kept.has(words) && canGo && this.forget(id, { by: 'tidying' })) same += 1
      kept.add(words)
    }
    const changes = this.db.prepare('SELECT total_changes() AS total')
    const before = changes.get()?.total
    const gone = this.files.at(() => {
      const ids = [this.versions, this.learned, this.promises, this.relations, this.things].flatMap(kind => kind.tidy(now))
      for (const id of ids) this.wipe(id)
      if (ids.length > 0) this.relations.dropNames()
      return ids
    })
    // A tidy can also empty older revisions of an item that itself stays.
    if (changes.get()?.total !== before) this.finishWipe()
    this.history?.tidy()
    void this.fillMeaning()
    return { same, gone: gone.length }
  }

  /**
   * Format pinned memories into a UTF-8 byte-bounded profile snapshot safe for model context injection.
   * @param maxPinnedBytes - maximum UTF-8 byte length of the returned `text`.
   * @returns bounded snapshot metadata and rendered Markdown text.
   */
  profileSnapshot(maxPinnedBytes: number, bot?: string): MemoryProfileSnapshot {
    this.ensureOpen()
    const pinned = this.listPinned(bot)
    if (pinned.length === 0 || maxPinnedBytes <= 0) {
      return { text: '', bytes: 0, includedCount: 0, omittedCount: pinned.length }
    }
    const lines: string[] = []
    let includedCount = 0
    for (const item of pinned) {
      const prefix = item.key ? `[${item.category}:${item.key}] ` : `[${item.category}] `
      const candidate = `- ${prefix}${item.content}`
      const nextText = lines.length === 0 ? candidate : `${lines.join('\n')}\n${candidate}`
      if (Buffer.byteLength(nextText, 'utf8') > maxPinnedBytes) {
        if (lines.length === 0) {
          const clipped = truncateUtf8(candidate, maxPinnedBytes)
          return {
            text: clipped,
            bytes: Buffer.byteLength(clipped, 'utf8'),
            includedCount: 1,
            omittedCount: pinned.length - 1,
          }
        }
        break
      }
      lines.push(candidate)
      includedCount += 1
    }
    const text = lines.join('\n')
    return {
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      includedCount,
      omittedCount: pinned.length - includedCount,
    }
  }

  /**
   * Return aggregate record counts for diagnostics.
   * @returns total, pinned, entity, and open commitment counts.
   */
  stats(): { totalMemories: number; pinnedMemories: number; totalEntities: number; openCommitments: number } {
    this.ensureOpen()
    const totalRow = this.db.prepare('SELECT COUNT(*) AS count FROM memories').get() as SqlRow
    const pinnedRow = this.db.prepare('SELECT COUNT(*) AS count FROM memories WHERE pinned = 1').get() as SqlRow
    const entityRow = this.db.prepare('SELECT COUNT(*) AS count FROM entities').get() as SqlRow
    const commitmentRow = this.db.prepare('SELECT COUNT(*) AS count FROM commitments WHERE status = \'open\'').get() as SqlRow
    return {
      totalMemories: asNumber(totalRow.count),
      pinnedMemories: asNumber(pinnedRow.count),
      totalEntities: asNumber(entityRow.count),
      openCommitments: asNumber(commitmentRow.count),
    }
  }

  /** Who she is: what the owner saved, and before that the defaults. */
  getPersona(defaults?: PersonaProfilePatch): PersonaProfile {
    this.ensureOpen()
    const row = this.db.prepare('SELECT * FROM persona_profile WHERE id = ?').get('default') as SqlRow | undefined
    if (row !== undefined) {
      return {
        agentName: asString(row.agent_name, DEFAULT_PERSONA_PROFILE.agentName),
        ownerTitle: asString(row.owner_title),
        customCharter: asString(row.custom_charter),
        updatedAt: asNumber(row.updated_at, 0),
      }
    }
    return {
      agentName: defaults?.agentName?.trim() || DEFAULT_PERSONA_PROFILE.agentName,
      ownerTitle: defaults?.ownerTitle?.trim() ?? '',
      customCharter: defaults?.customCharter?.trim() ?? DEFAULT_PERSONA_PROFILE.customCharter,
      updatedAt: 0,
    }
  }

  /** Save what the owner decided about her. Passwords and keys are refused. */
  updatePersona(patch: PersonaProfilePatch, defaults?: PersonaProfilePatch): PersonaProfile {
    this.ensureOpen()
    const current = this.getPersona(defaults)
    const agentName = patch.agentName?.trim() ?? current.agentName
    const ownerTitle = patch.ownerTitle?.trim() ?? current.ownerTitle
    const customCharter = patch.customCharter?.trim() ?? current.customCharter
    if (agentName.length === 0) throw new MemoryValidationError('Enter a name.')
    assertCleanSecret('persona.agentName', agentName)
    assertCleanSecret('persona.ownerTitle', ownerTitle)
    assertCleanSecret('persona.customCharter', customCharter)
    this.db.prepare(`
      INSERT INTO persona_profile (id, agent_name, owner_title, archetype, mood, intimacy_level, custom_charter, updated_at)
      VALUES ('default', ?, ?, 'none', 'balanced', 1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        agent_name = excluded.agent_name,
        owner_title = excluded.owner_title,
        custom_charter = excluded.custom_charter,
        updated_at = excluded.updated_at
    `).run(agentName, ownerTitle, customCharter, Date.now())
    return this.getPersona()
  }

  private rowToBotAvatar(row: SqlRow): BotAvatarProfile {
    const rawShape = asString(row.shape)
    const rawColor = asString(row.color)
    const rawExpr = asString(row.expression)
    const rawAcc = asString(row.accessory)
    return {
      botId: asString(row.bot_id, 'primary'),
      shape: AVATAR_SHAPES.includes(rawShape as AvatarShapeId) ? rawShape as AvatarShapeId : DEFAULT_PRIMARY_AVATAR.shape,
      color: AVATAR_COLORS.includes(rawColor as AvatarColorId) ? rawColor as AvatarColorId : DEFAULT_PRIMARY_AVATAR.color,
      expression: AVATAR_EXPRESSIONS.includes(rawExpr as AvatarExpressionId)
        ? rawExpr as AvatarExpressionId
        : DEFAULT_PRIMARY_AVATAR.expression,
      accessory: AVATAR_ACCESSORIES.includes(rawAcc as AvatarAccessoryId)
        ? rawAcc as AvatarAccessoryId
        : DEFAULT_PRIMARY_AVATAR.accessory,
      // The words of an earlier default, which nobody chose.
      label: asString(row.label) === 'Your private partner' ? '' : asString(row.label),
      customImage: asString(row.custom_image, ''),
      updatedAt: asNumber(row.updated_at, 0),
    }
  }

  /**
   * Read the persisted living face identity for a bot (`'primary'` by default).
   * @param botId - bot identifier (`'primary'` for Nyx, or teammate ID).
   * @returns saved avatar profile or default profile when unset.
   */
  getBotAvatar(botId: string = 'primary'): BotAvatarProfile {
    this.ensureOpen()
    const cleanId = botId.trim() || 'primary'
    const row = this.db.prepare('SELECT * FROM bot_avatars WHERE bot_id = ?').get(cleanId) as SqlRow | undefined
    if (row !== undefined) return this.rowToBotAvatar(row)
    if (cleanId === 'primary') return DEFAULT_PRIMARY_AVATAR
    return {
      botId: cleanId,
      shape: 'pebble',
      color: 'arctic',
      expression: 'attentive',
      accessory: 'none',
      label: '',
      customImage: '',
      updatedAt: 0,
    }
  }

  /**
   * Persist partial updates to a bot's living face identity.
   * Rejects plaintext secrets in `label` and enforces strict image data-URI validation.
   * @param patch - partial face fields to persist.
   * @returns saved avatar profile.
   */
  upsertBotAvatar(patch: BotAvatarPatch): BotAvatarProfile {
    this.ensureOpen()
    const botId = (patch.botId ?? 'primary').trim()
    if (botId.length === 0 || botId.length > 64) {
      throw new MemoryValidationError('Avatar botId must be 1..64 characters.')
    }
    const current = this.getBotAvatar(botId)
    const shape: AvatarShapeId = patch.shape !== undefined && AVATAR_SHAPES.includes(patch.shape)
      ? patch.shape
      : current.shape
    const color: AvatarColorId = patch.color !== undefined && AVATAR_COLORS.includes(patch.color)
      ? patch.color
      : current.color
    const expression: AvatarExpressionId = patch.expression !== undefined && AVATAR_EXPRESSIONS.includes(patch.expression)
      ? patch.expression
      : current.expression
    const accessory: AvatarAccessoryId = patch.accessory !== undefined && AVATAR_ACCESSORIES.includes(patch.accessory)
      ? patch.accessory
      : current.accessory
    const label = patch.label !== undefined ? patch.label.trim().slice(0, 80) : current.label
    if (label.length > 0) assertCleanSecret('avatar.label', label)
    const customImage = patch.customImage !== undefined ? patch.customImage.trim() : current.customImage
    if (customImage.length > 0) {
      if (customImage.length > 350_000 || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(customImage)) {
        throw new MemoryValidationError('Avatar customImage must be a base64 png/jpeg/webp/gif data URI <= 350,000 chars.')
      }
    }
    const updatedAt = Date.now()
    this.db.prepare(`
      INSERT INTO bot_avatars (bot_id, shape, color, expression, accessory, label, custom_image, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bot_id) DO UPDATE SET
        shape = excluded.shape,
        color = excluded.color,
        expression = excluded.expression,
        accessory = excluded.accessory,
        label = excluded.label,
        custom_image = excluded.custom_image,
        updated_at = excluded.updated_at
    `).run(botId, shape, color, expression, accessory, label, customImage, updatedAt)

    return { botId, shape, color, expression, accessory, label, customImage, updatedAt }
  }

  /**
   * Delete a persisted non-primary bot avatar profile.
   * @param botId - bot identifier to remove.
   * @returns `true` if a row was deleted.
   */
  deleteBotAvatar(botId: string): boolean {
    this.ensureOpen()
    const cleanId = botId.trim()
    if (!cleanId || cleanId === 'primary') return false
    const res = this.db.prepare('DELETE FROM bot_avatars WHERE bot_id = ?').run(cleanId)
    return Number(res.changes ?? 0) > 0
  }

  /** What happened last is in the history when this is done. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.files.close()
    if (this.history !== undefined) await this.history.settled()
    this.db.close()
  }
}

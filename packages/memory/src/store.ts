/**
 * SQLite FTS5 + local semantic vector store for personal long-term memories,
 * entity relationships, and companion commitments.
 * @module @nyx-os/memory/store
 */

import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { NyxError, VersionLog, atOnce, brandString, leaveNothing, type Change, type Gone } from '@nyx-os/kernel'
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
  EARLIER_CHARACTERS,
  EARLIER_TITLE,
} from './persona.ts'
import { LearnedStore } from './learned.ts'
import { detectEmbeddedSecret, detectMemoryPoisoning, MemoryPoisoningError, MemorySecretError } from './secret-guard.ts'
import type {
  AvatarAccessoryId,
  AvatarColorId,
  AvatarExpressionId,
  AvatarShapeId,
  BotAvatarPatch,
  BotAvatarProfile,
  CommitmentId,
  CommitmentInput,
  CommitmentRecord,
  CommitmentStatus,
  EarlierMemory,
  EntityId,
  EntityRecord,
  EntityRelationRecord,
  MemoryCategory,
  MemoryState,
  MemoryId,
  MemoryProfileSnapshot,
  MemoryRecord,
  MemorySearchHit,
  MemorySearchQuery,
  MemoryTrustTier,
  MemoryUpsertInput,
  PersonaArchetype,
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

type SqlRow = Record<string, SQLOutputValue>

/** Raised when a memory or commitment entry fails validation or exceeds configured size limits. */
export class MemoryValidationError extends NyxError {
  constructor(message: string) {
    super(message, 'MEMORY_VALIDATION_ERROR')
  }
}

function asString(value: SQLOutputValue | undefined, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asNumber(value: SQLOutputValue | undefined, fallback = 0): number {
  return typeof value === 'number' ? value : fallback
}

function asOptionalString(value: SQLOutputValue | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function asOptionalNumber(value: SQLOutputValue | undefined): number | undefined {
  return typeof value === 'number' ? value : undefined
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

function rowToMemory(row: SqlRow): MemoryRecord {
  const key = asOptionalString(row.key)
  const supersededBy = asOptionalString(row.superseded_by)
  return {
    id: brandString<MemoryId>(asString(row.id)),
    ...(key === undefined ? {} : { key }),
    category: parseCategory(asString(row.category)),
    content: asString(row.content),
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
  key: asString(row.key), category: parseCategory(asString(row.category)), content: asString(row.content), tags: parseTags(asString(row.tags, '[]')), importance: asNumber(row.importance, 5),
  pinned: asNumber(row.pinned, 0) === 1, source: asString(row.source, 'agent'), trustTier: parseTrustTier(asString(row.trust_tier, 'agent-inferred')), supersededBy: asString(row.superseded_by),
}

function rowToEntity(row: SqlRow): EntityRecord {
  return {
    id: brandString<EntityId>(asString(row.id)),
    name: asString(row.name),
    kind: asString(row.kind),
    summary: asString(row.summary),
    updatedAt: asNumber(row.updated_at),
  }
}

function rowToCommitment(row: SqlRow): CommitmentRecord {
  const dueAt = asOptionalNumber(row.due_at)
  const rawStatus = asString(row.status, 'open')
  const status: CommitmentStatus = rawStatus === 'done' ? 'done' : 'open'
  return {
    id: brandString<CommitmentId>(asString(row.id)),
    title: asString(row.title),
    ...(dueAt === undefined ? {} : { dueAt }),
    status,
    note: asString(row.note),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
  }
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

/** Local SQLite FTS5 + vector similarity store for personal memory and commitments. */
export class PersonalMemoryStore {
  private readonly db: DatabaseSync
  private readonly maxContentBytes: number
  private denseEmbedder: DenseEmbedder | undefined
  /** What she learned about working with the owner. */
  readonly learned: LearnedStore
  private readonly versions: VersionLog<MemoryState>
  private closed = false

  /**
   * @param dbPath - filesystem path for the SQLite file, or `:memory:`.
   * @param maxContentBytes - maximum allowed UTF-8 byte length per memory entry.
   */
  constructor(dbPath: string, maxContentBytes: number) {
    this.maxContentBytes = maxContentBytes
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    }
    this.db = new DatabaseSync(dbPath)
    if (dbPath !== ':memory:') {
      chmodSync(dbPath, 0o600)
    }
    this.db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON')
    this.initializeSchema()
    this.keepSearchClean()
    this.learned = new LearnedStore(this.db, assertCleanSecret)
    this.versions = new VersionLog(this.db, 'memory')
    this.versions.catchUp(() => new Map((this.db.prepare('SELECT * FROM memories').all() as SqlRow[]).map(row => [asString(row.id), stateOf(row) as MemoryState])))
    // An older Nyx deletes one and leaves the older words behind, where only she would find them.
    const left = this.db.prepare("SELECT id FROM memories WHERE superseded_by IS NOT NULL AND superseded_by NOT IN (SELECT id FROM memories)").all() as SqlRow[]
    if (left.length > 0) atOnce(this.db, () => { for (const { id } of left) for (const one of [asString(id), ...this.replacedBy(asString(id))]) this.write(one, undefined, { by: 'found' }) })
  }

  setDenseEmbedder(embedder: DenseEmbedder | undefined): void {
    this.denseEmbedder = embedder
  }

  private async backfillDenseEmbedding(id: string, text: string): Promise<void> {
    if (this.denseEmbedder === undefined || this.closed) return
    try {
      const vec = await this.denseEmbedder(text)
      if (vec === undefined || vec.length === 0 || this.closed) return
      const blob = serializeAnyEmbedding(vec)
      // It may say something else by now.
      const row = this.row(id)
      if (row !== undefined && wordsOf(rowToMemory(row)) === text) this.db.prepare('UPDATE memories SET dense_embedding = ? WHERE id = ?').run(blob, id)
    } catch {
      // Offline dense embedder gracefully falls back to local FNV-1a + FTS5.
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

      CREATE TABLE IF NOT EXISTS entities (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      ) STRICT;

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

      CREATE TABLE IF NOT EXISTS commitments (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        due_at INTEGER,
        status TEXT NOT NULL DEFAULT 'open',
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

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
    this.ensureTemporalRelationColumns()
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
  }

  /** Words that go leave the index of the search too, and not only the list of what it finds. */
  private keepSearchClean(): void {
    const isOn = this.db.prepare("SELECT v FROM memories_fts_config WHERE k = 'secure-delete'").get() as SqlRow | undefined
    if (isOn?.v !== 1) this.db.exec("INSERT INTO memories_fts (memories_fts, rank) VALUES ('secure-delete', 1)")
  }

  private ensureTemporalRelationColumns(): void {
    const columns = this.db.prepare('PRAGMA table_info(entity_relations)').all() as SqlRow[]
    if (!columns.some(col => asString(col.name) === 'valid_from')) {
      this.db.exec('ALTER TABLE entity_relations ADD COLUMN valid_from INTEGER NOT NULL DEFAULT 0')
    }
    if (!columns.some(col => asString(col.name) === 'valid_until')) {
      this.db.exec('ALTER TABLE entity_relations ADD COLUMN valid_until INTEGER')
    }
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
    if (this.denseEmbedder !== undefined) void this.backfillDenseEmbedding(record.id, wordsOf(record))
    return record
  }

  /** Persist a memory and await dense embedding generation before returning. */
  async rememberAsync(input: MemoryUpsertInput, change: Change = HERS): Promise<MemoryRecord> {
    const record = this.rememberInternal(input, change)
    if (this.denseEmbedder !== undefined) await this.backfillDenseEmbedding(record.id, wordsOf(record))
    return record
  }

  private rememberInternal(input: MemoryUpsertInput, change: Change, freshId = `mem_${randomUUID()}`): MemoryRecord {
    this.ensureOpen()
    if (!VALID_CATEGORIES.has(input.category)) {
      throw new MemoryValidationError(`Unsupported memory category "${input.category}".`)
    }
    const content = input.content.trim()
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
    const key = input.key?.trim() || asOptionalString(known?.key)
    const tags = [...new Set((input.tags ?? []).map(tag => tag.trim()).filter(tag => tag.length > 0))]
    assertCleanSecret('content', content)
    assertCleanSecret('key', key)
    for (const tag of tags) assertCleanSecret('tag', tag)

    const importance = normalizeImportance(input.importance)
    const source = input.source?.trim() || 'agent'
    return atOnce(this.db, () => {
      const existing = known ?? (key === undefined ? undefined : this.db.prepare('SELECT * FROM memories WHERE key = ?').get(key) as SqlRow | undefined)
      const id = existing === undefined ? freshId : asString(existing.id)
      this.write(id, { key: key ?? '', category: input.category, content, tags, importance, pinned: input.pinned === true, source, trustTier: resolveTrustTier(input.trustTier, source), supersededBy: '' }, change)
      return this.need(id)
    })
  }

  private row(id: string): SqlRow | undefined { return this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as SqlRow | undefined }

  private need(id: string): MemoryRecord {
    const row = this.row(id)
    if (row === undefined) throw new MemoryValidationError('That memory is gone already.')
    return rowToMemory(row)
  }

  /** The one place where a memory changes: the row, what the search reads, and the line that says what it was before. */
  private write(id: string, state: MemoryState | undefined, change: Change): void {
    const now = Date.now()
    const before = this.row(id)
    this.db.prepare('DELETE FROM memories_fts WHERE id = ?').run(id)
    if (state === undefined) {
      this.db.prepare('DELETE FROM memories WHERE id = ?').run(id)
    } else {
      const { key, category, content, tags, importance, pinned, source, trustTier, supersededBy } = state
      const tagsText = tags.join(' ')
      this.db.prepare(`
        INSERT INTO memories (id, key, category, content, tags, importance, pinned, source, trust_tier, superseded_by, created_at, updated_at, access_count, embedding, dense_embedding)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL)
        ON CONFLICT(id) DO UPDATE SET key = excluded.key, category = excluded.category, content = excluded.content, tags = excluded.tags, importance = excluded.importance, pinned = excluded.pinned,
          source = excluded.source, trust_tier = excluded.trust_tier, superseded_by = excluded.superseded_by, updated_at = excluded.updated_at, embedding = excluded.embedding, dense_embedding = NULL
      `).run(id, key || null, category, content, JSON.stringify(tags), importance, pinned ? 1 : 0, source, trustTier, supersededBy || null, now, now, serializeEmbedding(embedText(`${key} ${category} ${content} ${tagsText}`)))
      // One that isn't true any more is only found by who asks for those.
      if (supersededBy === '') this.db.prepare('INSERT INTO memories_fts (id, key, category, content, tags) VALUES (?, ?, ?, ?, ?)').run(id, key, category, content, tagsText)
    }
    this.versions.note(id, stateOf(before), state, change, now)
  }

  /**
   * Supersede an outdated or contradicted memory with a replacement record while preserving the
   * old row linked via `superseded_by` (EverOS / Memory-Centric Continual Learning).
   * @param oldIdOrKey - existing memory id or key to retire.
   * @param replacement - replacement memory entry to store.
   * @returns newly persisted replacement {@link MemoryRecord}.
   */
  supersedeMemory(oldIdOrKey: string, replacement: MemoryUpsertInput, change: Change = HERS): MemoryRecord {
    this.ensureOpen()
    const target = oldIdOrKey.trim()
    const old = this.db.prepare('SELECT * FROM memories WHERE id = ? OR key = ?').get(target, target) as SqlRow | undefined
    const state = stateOf(old)
    if (old === undefined || state === undefined) throw new MemoryValidationError(`Cannot supersede unknown memory "${target}".`)
    return atOnce(this.db, () => {
      const fresh = `mem_${randomUUID()}`
      // Only one can have a key, so the old one lets go of it first.
      const retired = { ...state, key: state.key !== '' && replacement.key?.trim() === state.key ? '' : state.key, pinned: false }
      this.write(asString(old.id), { ...retired, supersededBy: fresh }, change)
      const created = this.rememberInternal(replacement, change, fresh)
      // The key belonged to a third one, which has the new words now.
      if (created.id !== fresh) this.write(asString(old.id), { ...retired, supersededBy: created.id }, change)
      if (this.denseEmbedder !== undefined) void this.backfillDenseEmbedding(created.id, wordsOf(created))
      return created
    })
  }

  /**
   * Retrieve ranked memories combining safe FTS5 BM25 matching with local multilingual
   * semantic vector similarity, dense vector similarity, KG spreading activation, and RRF fusion.
   */
  recall(query: MemorySearchQuery): MemorySearchHit[] {
    return this.recallWithDenseQuery(query, undefined)
  }

  /** Async recall that embeds the query via `denseEmbedder` before Reciprocal Rank Fusion. */
  async recallAsync(query: MemorySearchQuery): Promise<MemorySearchHit[]> {
    const rawQuery = query.query.trim()
    let denseQueryVec: Float32Array | undefined
    if (rawQuery.length > 0 && this.denseEmbedder !== undefined) {
      try {
        denseQueryVec = await this.denseEmbedder(rawQuery)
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
    const neighborLower = rawQuery.length > 0 ? this.resolveOneHopNeighborNames(rawQuery) : []

    if (rawQuery.length === 0) {
      const clauses: string[] = []
      const params: (string | number)[] = []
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
        const clauses: string[] = ['memories_fts MATCH ?']
        const params: (string | number)[] = [ftsQuery]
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
      const clauses: string[] = []
      const params: (string | number)[] = []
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
        `SELECT * FROM memories ${where} ORDER BY updated_at DESC LIMIT 500`,
      ).all(...params) as SqlRow[]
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

    const touch = this.db.prepare('UPDATE memories SET access_count = access_count + 1 WHERE id = ?')
    return ranked.map((hit) => {
      touch.run(hit.record.id)
      return {
        ...hit,
        record: { ...hit.record, accessCount: hit.record.accessCount + 1 },
      }
    })
  }

  private resolveOneHopNeighborNames(rawQuery: string): string[] {
    const queryLower = rawQuery.toLowerCase()
    const entityRows = this.db.prepare('SELECT id, name FROM entities').all() as SqlRow[]
    const matchedIds: string[] = []
    for (const row of entityRows) {
      const name = asString(row.name).trim()
      if (name.length >= 2 && queryLower.includes(name.toLowerCase())) {
        matchedIds.push(asString(row.id))
      }
    }
    if (matchedIds.length === 0) return []
    const neighbors = new Set<string>()
    const relQuery = this.db.prepare(`
      SELECT f.name AS from_name, t.name AS to_name, r.from_entity_id, r.to_entity_id
      FROM entity_relations r
      JOIN entities f ON f.id = r.from_entity_id
      JOIN entities t ON t.id = r.to_entity_id
      WHERE r.valid_until IS NULL AND (r.from_entity_id = ? OR r.to_entity_id = ?)
    `)
    for (const id of matchedIds) {
      const rows = relQuery.all(id, id) as SqlRow[]
      for (const row of rows) {
        const targetName = asString(row.from_entity_id) === id ? asString(row.to_name) : asString(row.from_name)
        const trimmed = targetName.trim().toLowerCase()
        if (trimmed.length >= 2) neighbors.add(trimmed)
      }
    }
    return [...neighbors]
  }

  /** Delete a memory, and with it the ones whose place it took. What the owner deletes, nobody finds in older words. */
  forget(idOrKey: string, change: Change = HERS): boolean {
    this.ensureOpen()
    const row = this.db.prepare('SELECT id FROM memories WHERE id = ? OR key = ?').get(idOrKey, idOrKey) as SqlRow | undefined
    if (row === undefined) return false
    atOnce(this.db, () => { for (const id of [asString(row.id), ...this.replacedBy(asString(row.id))]) this.write(id, undefined, change) })
    return true
  }

  read(id: string): MemoryRecord | undefined {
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
  private rivalsOf(id: string, { key }: MemoryState): string[] {
    const named = key === '' ? undefined : this.db.prepare('SELECT id FROM memories WHERE key = ?').get(key) as SqlRow | undefined
    const now = stateOf(this.row(id)) ?? this.versions.of(id).find(({ state }) => state !== undefined)?.state
    const all = new Set([now?.supersededBy ?? '', asString(named?.id)].filter(Boolean))
    for (const one of all) { const next = asString(this.row(one)?.superseded_by); if (next !== '') all.add(next) }
    all.delete(id)
    return [...all]
  }

  /** Make an earlier version count again. What took its place since then goes, and when it was deleted, its older words are there again too. */
  bringBack(id: string, n: number, change: Change): MemoryRecord {
    this.ensureOpen()
    const record = atOnce(this.db, () => {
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
    if (this.denseEmbedder !== undefined) void this.backfillDenseEmbedding(id, wordsOf(record))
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

  /** Nothing of its text stays, in no version, and nothing of its older words. */
  forgetForGood(id: string): void {
    if (this.row(id) !== undefined) throw new MemoryValidationError('Delete it first.')
    atOnce(this.db, () => { for (const one of [...this.goneWith(id).map(item => item.id), id]) this.versions.empty(one) })
    leaveNothing(this.db)
  }

  /** Nothing of the text of one earlier version stays. What counts now stays. */
  forgetVersion(id: string, n: number): void {
    const { content } = this.versions.need(id, n)
    atOnce(this.db, () => {
      if (asString(this.row(id)?.superseded_by) === '') { this.versions.emptySome(id, state => state.content === content); return }
      // Another one took its place, so all of it can go. What it had replaced itself is that one's now.
      const next = asString(this.row(id)?.superseded_by)
      for (const row of this.db.prepare('SELECT * FROM memories WHERE superseded_by = ?').all(id) as SqlRow[]) this.write(asString(row.id), { ...stateOf(row) as MemoryState, supersededBy: next }, { by: 'owner' })
      this.write(id, undefined, { by: 'owner' })
      this.versions.empty(id)
    })
    leaveNothing(this.db)
  }

  /** What she changed last, and what it was before. */
  latestChanges(limit: number): ReturnType<VersionLog<MemoryState>['hers']> { return this.versions.hers(limit).filter(({ state }) => state?.supersededBy === '') }

  /**
   * Return all active pinned memories ordered by importance and recency.
   * @returns pinned memory records.
   */
  listPinned(): MemoryRecord[] {
    this.ensureOpen()
    const rows = this.db.prepare(
      'SELECT * FROM memories WHERE pinned = 1 AND superseded_by IS NULL ORDER BY importance DESC, updated_at DESC',
    ).all() as SqlRow[]
    return rows.map(rowToMemory)
  }

  /**
   * List recent memories regardless of pinned state. One that was replaced by a newer one is left out.
   * @param limit - max rows to return (1-100).
   * @returns memory records ordered by most recently updated.
   */
  listRecent(limit: number = 50): MemoryRecord[] {
    this.ensureOpen()
    const clamped = Math.max(1, Math.min(100, Math.trunc(limit)))
    const rows = this.db.prepare(
      'SELECT * FROM memories WHERE superseded_by IS NULL ORDER BY updated_at DESC LIMIT ?',
    ).all(clamped) as SqlRow[]
    return rows.map(rowToMemory)
  }

  /** What isn't always in mind, newest first, without anything that came from outside. */
  listQuiet(limit: number = 3000): MemoryRecord[] {
    this.ensureOpen()
    return (this.db.prepare(
      "SELECT * FROM memories WHERE superseded_by IS NULL AND pinned = 0 AND trust_tier <> 'external-untrusted' ORDER BY updated_at DESC LIMIT ?",
    ).all(limit) as SqlRow[]).map(rowToMemory)
  }

  /**
   * Record a personal commitment, promise, or scheduled follow-up check-in.
   * @param input - commitment details.
   * @returns stored commitment record.
   */
  addCommitment(input: CommitmentInput): CommitmentRecord {
    this.ensureOpen()
    const title = input.title.trim()
    const note = input.note?.trim() ?? ''
    if (title.length === 0) {
      throw new MemoryValidationError('Commitment title cannot be empty.')
    }
    assertCleanSecret('commitment title', title)
    assertCleanSecret('commitment note', note)
    const now = Date.now()
    const id = `cmt_${randomUUID()}`
    this.db.prepare(`
      INSERT INTO commitments (id, title, due_at, status, note, created_at, updated_at)
      VALUES (?, ?, ?, 'open', ?, ?, ?)
    `).run(id, title, input.dueAt ?? null, note, now, now)
    const row = this.db.prepare('SELECT * FROM commitments WHERE id = ?').get(id) as SqlRow
    return rowToCommitment(row)
  }

  /**
   * Mark an existing personal commitment as completed.
   * @param id - commitment identifier (`cmt_*`).
   * @returns `true` if updated, `false` if not found.
   */
  completeCommitment(id: string): boolean {
    this.ensureOpen()
    const now = Date.now()
    const res = this.db.prepare(
      'UPDATE commitments SET status = \'done\', updated_at = ? WHERE id = ?',
    ).run(now, id.trim())
    return res.changes > 0
  }

  /**
   * List personal commitments, optionally filtered by status.
   * @param status - optional `'open'` or `'done'` filter.
   * @returns ordered commitment records (earliest due date first for open items).
   */
  listCommitments(status?: CommitmentStatus): CommitmentRecord[] {
    this.ensureOpen()
    const rows = status === undefined
      ? this.db.prepare(
        'SELECT * FROM commitments ORDER BY CASE WHEN status = \'open\' THEN 0 ELSE 1 END, COALESCE(due_at, 9223372036854775807) ASC, updated_at DESC',
      ).all() as SqlRow[]
      : this.db.prepare(
        'SELECT * FROM commitments WHERE status = ? ORDER BY COALESCE(due_at, 9223372036854775807) ASC, updated_at DESC',
      ).all(status) as SqlRow[]
    return rows.map(rowToCommitment)
  }

  /**
   * Insert or update a named entity node in the personal knowledge graph.
   * @param name - unique display name of the entity.
   * @param kind - entity category such as `person`, `project`, or `server`.
   * @param summary - concise factual summary.
   * @returns the stored entity record.
   */
  upsertEntity(name: string, kind: string, summary: string): EntityRecord {
    this.ensureOpen()
    const trimmedName = name.trim()
    const trimmedKind = kind.trim()
    const trimmedSummary = summary.trim()
    if (trimmedName.length === 0 || trimmedKind.length === 0) {
      throw new MemoryValidationError('Entity name and kind must be non-empty.')
    }
    assertCleanSecret('entity name', trimmedName)
    assertCleanSecret('entity summary', trimmedSummary)
    const now = Date.now()
    const existing = this.db.prepare('SELECT id FROM entities WHERE name = ?').get(trimmedName) as SqlRow | undefined
    const id = existing !== undefined ? asString(existing.id) : `ent_${randomUUID()}`
    if (existing !== undefined) {
      this.db.prepare('UPDATE entities SET kind = ?, summary = ?, updated_at = ? WHERE id = ?')
        .run(trimmedKind, trimmedSummary, now, id)
    } else {
      this.db.prepare('INSERT INTO entities (id, name, kind, summary, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, trimmedName, trimmedKind, trimmedSummary, now)
    }
    const row = this.db.prepare('SELECT * FROM entities WHERE id = ?').get(id) as SqlRow
    return rowToEntity(row)
  }

  /**
   * List entity nodes in the personal knowledge graph.
   * @param limit - max entities returned (1-100).
   * @returns entity records ordered by recency.
   */

  /**
   * Connect two named entities with a directed bi-temporal relation, creating either node if absent.
   * Active edges preserve their original `validFrom`; re-activating an invalidated edge starts a fresh epoch.
   * @param fromName - source entity name.
   * @param relation - relation verb such as `owns`, `maintains`, or `prefers`.
   * @param toName - target entity name.
   * @param note - optional relation note.
   * @param validFrom - optional epoch ms start timestamp.
   * @returns the stored relation record.
   */
  linkEntities(
    fromName: string,
    relation: string,
    toName: string,
    note: string = '',
    validFrom: number = Date.now(),
  ): EntityRelationRecord {
    this.ensureOpen()
    const trimmedRel = relation.trim()
    const trimmedNote = note.trim()
    if (trimmedRel.length === 0) {
      throw new MemoryValidationError('Entity relation label must be non-empty.')
    }
    assertCleanSecret('relation note', trimmedNote)
    const fromRow = this.db.prepare('SELECT * FROM entities WHERE name = ?').get(fromName.trim()) as SqlRow | undefined
    const toRow = this.db.prepare('SELECT * FROM entities WHERE name = ?').get(toName.trim()) as SqlRow | undefined
    const from = fromRow !== undefined ? rowToEntity(fromRow) : this.upsertEntity(fromName, 'entity', '')
    const to = toRow !== undefined ? rowToEntity(toRow) : this.upsertEntity(toName, 'entity', '')
    const now = Date.now()
    this.db.prepare(`
      INSERT INTO entity_relations (from_entity_id, relation, to_entity_id, note, valid_from, valid_until, updated_at)
      VALUES (?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(from_entity_id, relation, to_entity_id) DO UPDATE SET
        note = excluded.note,
        updated_at = excluded.updated_at,
        valid_from = CASE WHEN entity_relations.valid_until IS NULL THEN entity_relations.valid_from ELSE excluded.valid_from END,
        valid_until = NULL
    `).run(from.id, trimmedRel, to.id, trimmedNote, validFrom, now)
    const stored = this.db.prepare(`
      SELECT valid_from, valid_until, updated_at
      FROM entity_relations
      WHERE from_entity_id = ? AND relation = ? AND to_entity_id = ?
    `).get(from.id, trimmedRel, to.id) as SqlRow
    const storedValidUntil = asOptionalNumber(stored.valid_until)
    return {
      fromEntityId: from.id,
      fromName: from.name,
      relation: trimmedRel,
      toEntityId: to.id,
      toName: to.name,
      note: trimmedNote,
      validFrom: asNumber(stored.valid_from, validFrom),
      ...(storedValidUntil === undefined ? {} : { validUntil: storedValidUntil }),
      updatedAt: asNumber(stored.updated_at, now),
    }
  }

  /**
   * Invalidate an active entity relation by recording `validUntil` without deleting historical truth.
   * @param fromName - source entity name.
   * @param relation - relation verb.
   * @param toName - target entity name.
   * @param endedAt - optional epoch ms end timestamp.
   * @returns `true` if an active edge was marked superseded.
   */
  invalidateEntityRelation(
    fromName: string,
    relation: string,
    toName: string,
    endedAt: number = Date.now(),
  ): boolean {
    this.ensureOpen()
    const fromRow = this.db.prepare('SELECT id FROM entities WHERE name = ?').get(fromName.trim()) as SqlRow | undefined
    const toRow = this.db.prepare('SELECT id FROM entities WHERE name = ?').get(toName.trim()) as SqlRow | undefined
    if (fromRow === undefined || toRow === undefined) return false
    const res = this.db.prepare(`
      UPDATE entity_relations
      SET valid_until = ?, updated_at = ?
      WHERE from_entity_id = ? AND relation = ? AND to_entity_id = ? AND valid_until IS NULL
    `).run(endedAt, Date.now(), asString(fromRow.id), relation.trim(), asString(toRow.id))
    return res.changes > 0
  }

  /**
   * Read an entity and all directly connected incoming and outgoing relations.
   * @param name - entity display name.
   * @param includeHistorical - when true, include invalidated edges carrying `validUntil`.
   * @returns matching entity and relations, or `undefined` if unknown.
   */
  getEntityGraph(
    name: string,
    includeHistorical: boolean = false,
  ): { entity: EntityRecord; relations: EntityRelationRecord[] } | undefined {
    this.ensureOpen()
    const row = this.db.prepare('SELECT * FROM entities WHERE name = ?').get(name.trim()) as SqlRow | undefined
    if (row === undefined) return undefined
    const entity = rowToEntity(row)
    const activeClause = includeHistorical ? '' : 'AND r.valid_until IS NULL'
    const relRows = this.db.prepare(`
      SELECT r.from_entity_id, f.name AS from_name, r.relation, r.to_entity_id, t.name AS to_name, r.note, r.valid_from, r.valid_until, r.updated_at
      FROM entity_relations r
      JOIN entities f ON f.id = r.from_entity_id
      JOIN entities t ON t.id = r.to_entity_id
      WHERE (r.from_entity_id = ? OR r.to_entity_id = ?) ${activeClause}
      ORDER BY r.updated_at DESC
    `).all(entity.id, entity.id) as SqlRow[]
    const relations: EntityRelationRecord[] = relRows.map((rel) => {
      const validUntil = asOptionalNumber(rel.valid_until)
      return {
        fromEntityId: brandString<EntityId>(asString(rel.from_entity_id)),
        fromName: asString(rel.from_name),
        relation: asString(rel.relation),
        toEntityId: brandString<EntityId>(asString(rel.to_entity_id)),
        toName: asString(rel.to_name),
        note: asString(rel.note),
        validFrom: asNumber(rel.valid_from, 0),
        ...(validUntil === undefined ? {} : { validUntil }),
        updatedAt: asNumber(rel.updated_at),
      }
    })
    return { entity, relations }
  }

  /**
   * Once a day: two memories with the very same words become one, and the text of what was deleted a month ago goes.
   * Nothing else, because only the owner knows whether something still matters.
   */
  tidy(now: number = Date.now()): { readonly same: number, readonly gone: number } {
    this.ensureOpen()
    const rows = this.db.prepare('SELECT * FROM memories WHERE superseded_by IS NULL ORDER BY pinned DESC, importance DESC, updated_at DESC').all() as SqlRow[]
    // Only one that she alone ever wrote can go, and never one that is always in mind or that holds older words.
    const isExtra = ({ id, key, pinned }: MemoryRecord): boolean => key === undefined && !pinned && this.versions.of(id).every(({ by }) => by === 'nyx') && this.replacedBy(id).length === 0
    const all = rows.map(rowToMemory).map(record => ({ record, isExtra: isExtra(record) })).sort((a, b) => Number(a.isExtra) - Number(b.isExtra) || TRUST_RANK[b.record.trustTier] - TRUST_RANK[a.record.trustTier])
    const kept = new Set<string>()
    let same = 0
    for (const { record: { id, category, content }, isExtra: canGo } of all) {
      const words = `${category} ${content.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()}`
      if (kept.has(words) && canGo && this.forget(id, { by: 'tidying' })) same += 1
      kept.add(words)
    }
    this.learned.tidy(now)
    const gone = this.versions.tidy(now).length
    if (gone > 0) leaveNothing(this.db)
    return { same, gone }
  }

  /**
   * Format pinned memories into a UTF-8 byte-bounded profile snapshot safe for model context injection.
   * @param maxPinnedBytes - maximum UTF-8 byte length of the returned `text`.
   * @returns bounded snapshot metadata and rendered Markdown text.
   */
  profileSnapshot(maxPinnedBytes: number): MemoryProfileSnapshot {
    this.ensureOpen()
    const pinned = this.listPinned()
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
    const earlierOf = (id: string): Pick<PersonaProfile, 'earlier'> => Object.hasOwn(EARLIER_CHARACTERS, id) ? { earlier: EARLIER_CHARACTERS[id as PersonaArchetype] } : {}
    // That name came with the character. Nobody chose it for themselves.
    const titleOf = (title: string): string => title === EARLIER_TITLE ? '' : title
    if (row !== undefined) {
      return {
        agentName: asString(row.agent_name, DEFAULT_PERSONA_PROFILE.agentName),
        ownerTitle: titleOf(asString(row.owner_title)),
        customCharter: asString(row.custom_charter),
        ...earlierOf(asString(row.archetype)),
        updatedAt: asNumber(row.updated_at, 0),
      }
    }
    return {
      agentName: defaults?.agentName?.trim() || DEFAULT_PERSONA_PROFILE.agentName,
      ownerTitle: titleOf(defaults?.ownerTitle?.trim() ?? ''),
      customCharter: defaults?.customCharter?.trim() ?? DEFAULT_PERSONA_PROFILE.customCharter,
      ...earlierOf(defaults?.archetype ?? ''),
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
    if (agentName.length === 0) throw new MemoryValidationError('She needs a name.')
    assertCleanSecret('persona.agentName', agentName)
    assertCleanSecret('persona.ownerTitle', ownerTitle)
    assertCleanSecret('persona.customCharter', customCharter)
    const saved = this.db.prepare('SELECT archetype FROM persona_profile WHERE id = ?').get('default')?.archetype
    const archetype = patch.archetype ?? (typeof saved === 'string' ? saved : defaults?.archetype ?? 'none')
    this.db.prepare(`
      INSERT INTO persona_profile (id, agent_name, owner_title, archetype, mood, intimacy_level, custom_charter, updated_at)
      VALUES ('default', ?, ?, ?, 'balanced', 1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        agent_name = excluded.agent_name,
        owner_title = excluded.owner_title,
        archetype = excluded.archetype,
        custom_charter = excluded.custom_charter,
        updated_at = excluded.updated_at
    `).run(agentName, ownerTitle, archetype, customCharter, Date.now())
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
   * List all persisted bot face identities, always placing `'primary'` first.
   * @returns array of avatar profiles including default `'primary'` if unset.
   */
  listBotAvatars(): BotAvatarProfile[] {
    this.ensureOpen()
    const rows = this.db.prepare('SELECT * FROM bot_avatars ORDER BY updated_at DESC').all() as SqlRow[]
    const map = new Map<string, BotAvatarProfile>()
    for (const row of rows) {
      const profile = this.rowToBotAvatar(row)
      map.set(profile.botId, profile)
    }
    const primary = map.get('primary') ?? DEFAULT_PRIMARY_AVATAR
    map.delete('primary')
    return [primary, ...map.values()]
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

  /** Close the underlying SQLite connection. Idempotent. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}

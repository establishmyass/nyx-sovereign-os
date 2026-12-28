import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PersonalMemoryStore } from '../src/store.ts'

describe('local memory storage and retention', () => {
  let folder: string
  let path: string
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-retention-'))
    path = join(folder, 'memory.sqlite')
  })
  afterEach(() => { rmSync(folder, { force: true, recursive: true }) })

  it('rebuilds a legacy search index from live rows and purges old free pages, including from a SQLite copy', async () => {
    const original = new PersonalMemoryStore(path, 4096)
    const kept = original.remember({ content: 'currentmemoryvalue', category: 'knowledge' })
    await original.close()
    const legacy = new DatabaseSync(path)
    legacy.exec(`
      PRAGMA secure_delete = OFF;
      DROP TABLE nyx_maintenance;
      INSERT INTO memories_fts(memories_fts, rank) VALUES ('secure-delete', 0);
      DELETE FROM memories_fts;
      INSERT INTO memories_fts(id, content) VALUES ('missing', 'legacyindexvalue');
      CREATE TABLE obsolete(text TEXT);
      INSERT INTO obsolete VALUES (replace(hex(zeroblob(5000)), '00', 'legacyunusedvalue'));
      DROP TABLE obsolete;
    `)
    legacy.close()
    for (const text of ['legacyindexvalue', 'legacyunusedvalue']) expect(readFileSync(path).includes(text)).toBe(true)
    const upgraded = new PersonalMemoryStore(path, 4096)
    try {
      expect(upgraded.recall({ query: 'currentmemoryvalue' }).map(hit => hit.record.id)).toEqual([kept.id])
      const gone = upgraded.remember({ content: 'discardedafterupgrade', category: 'knowledge' })
      upgraded.forget(gone.id)
      upgraded.forgetForGood(gone.id)
      expect(statSync(path + '-wal').size).toBe(0)
    } finally { await upgraded.close() }
    const copy = join(folder, 'copy.sqlite')
    const db = new DatabaseSync(path)
    try {
      expect(db.prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok')
      expect(db.prepare("SELECT v FROM memories_fts_config WHERE k = 'secure-delete'").get()?.v).toBe(1)
      expect(db.prepare("SELECT id FROM memories_fts WHERE memories_fts MATCH 'currentmemoryvalue'").all()).toEqual([{ id: kept.id }])
      db.prepare('VACUUM INTO ?').run(copy)
    } finally { db.close() }
    for (const file of [path, copy]) {
      const bytes = readFileSync(file)
      expect(bytes.includes('currentmemoryvalue')).toBe(true)
      for (const text of ['legacyindexvalue', 'legacyunusedvalue', 'discardedafterupgrade']) expect(bytes.includes(text)).toBe(false)
    }
  })

  it('truncates WAL after pruning old revisions even when no entire record expired', async () => {
    const memory = new PersonalMemoryStore(path, 4096)
    try {
      const { id } = memory.remember({ content: 'oldestrevisionvalue', category: 'knowledge' })
      for (let i = 0; i < 105; i += 1) memory.remember({ id, content: `later revision ${i}`, category: 'knowledge' }, { by: 'owner' })
      expect(memory.tidy().gone).toBe(0)
      expect(statSync(path + '-wal').size).toBe(0)
    } finally { await memory.close() }
    expect(readFileSync(path).includes('oldestrevisionvalue')).toBe(false)
  })

  it('clears saved vectors and makes no further calls to a disabled service, even on delayed failure', async () => {
    const memory = new PersonalMemoryStore(path, 4096)
    try {
      memory.remember({ content: 'first source', category: 'knowledge' })
      memory.useMeaning({ name: 'formerembeddingprovider', embed: async () => new Float32Array([1, 0]) })
      await memory.fillMeaning()
      const check = new DatabaseSync(path, { readOnly: true })
      try {
        const vectors = check.prepare('SELECT count(dense_embedding) AS n FROM memories')
        expect(vectors.get()?.n).toBe(1)
        memory.useMeaning(undefined)
        expect(statSync(path + '-wal').size).toBe(0)
        expect(vectors.get()?.n).toBe(0)
      } finally { check.close() }
      let calls = 0
      memory.useMeaning({ name: 'temporaryembeddingprovider', embed: async () => { calls += 1; throw new Error('offline') } })
      const pending = memory.fillMeaning()
      memory.useMeaning(undefined)
      await pending
      expect(calls).toBe(1)
    } finally { await memory.close() }
    const bytes = readFileSync(path)
    expect(bytes.includes('formerembeddingprovider')).toBe(false)
    expect(bytes.includes('temporaryembeddingprovider')).toBe(false)
  })

  it('uses indexes for the newest memories and superseded items without sorting the entire store', async () => {
    const memory = new PersonalMemoryStore(path, 4096)
    await memory.close()
    const db = new DatabaseSync(path)
    try {
      const recent = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM memories WHERE superseded_by IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT 50').all()
      expect(JSON.stringify(recent)).toContain('memories_recent')
      expect(JSON.stringify(recent)).not.toContain('TEMP B-TREE')
      const replaced = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM memories WHERE superseded_by = ?').all('a')
      expect(JSON.stringify(replaced)).toContain('memories_replaced')
    } finally { db.close() }
  })
})

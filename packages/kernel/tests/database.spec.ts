import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openPrivateDatabase } from '../src/database.ts'
import { leaveNothing, resumeCleanup } from '../src/versions.ts'

describe('private SQLite storage', () => {
  let folder: string
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'nyx-private-')) })
  afterEach(() => { rmSync(folder, { recursive: true, force: true }) })

  it.each([':memory:', ''])('keeps SQLite temporary storage semantics for "%s"', path => {
    const db = openPrivateDatabase(path)
    try {
      expect(db.location()).toBeNull()
      expect(db.prepare('PRAGMA secure_delete').get()?.secure_delete).toBe(1)
      expect(db.prepare('PRAGMA trusted_schema').get()?.trusted_schema).toBe(0)
      expect(db.prepare('PRAGMA journal_size_limit').get()?.journal_size_limit).toBe(0)
      expect(db.prepare('PRAGMA temp_store').get()?.temp_store).toBe(2)
      leaveNothing(db)
    } finally { db.close() }
  })

  it.skipIf(process.platform === 'win32')('supports a linked parent and repairs existing file permissions, including active WAL files', () => {
    const alias = join(folder, 'volume')
    symlinkSync(folder, alias, 'dir')
    const file = join(alias, 'private', 'data.sqlite')
    const files = [file, file + '-wal', file + '-shm']
    const db = openPrivateDatabase(file)
    try {
      db.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (n INTEGER); INSERT INTO items VALUES (42)')
      expect(statSync(join(folder, 'private')).mode & 0o777).toBe(0o700)
      for (const path of files) {
        expect(statSync(path).mode & 0o777).toBe(0o600)
        chmodSync(path, 0o644)
      }
      const reader = openPrivateDatabase(join(folder, 'private', 'data.sqlite'))
      try {
        expect(reader.prepare('SELECT n FROM items').get()?.n).toBe(42)
        for (const path of files) expect(statSync(path).mode & 0o777).toBe(0o600)
      } finally { reader.close() }
    } finally { db.close() }
  })

  it.skipIf(process.platform === 'win32').each(['', '-wal', '-shm', '-journal'])('rejects linked SQLite files (%s) without modifying the target', suffix => {
    const target = join(folder, 'other')
    writeFileSync(target, 'untouched')
    chmodSync(target, 0o644)
    for (const link of [symlinkSync, linkSync]) {
      const file = join(folder, link.name + '.sqlite')
      link(target, file + suffix)
      expect(() => openPrivateDatabase(file)).toThrow(expect.objectContaining({ code: 'UNSAFE_DATABASE' }))
    }
    expect(statSync(target).mode & 0o777).toBe(0o644)
    expect(readFileSync(target, 'utf8')).toBe('untouched')
  })

  it('reports a blocked checkpoint and truncates only after the last reader leaves', () => {
    const file = join(folder, 'data.sqlite')
    const db = openPrivateDatabase(file)
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 0;
      CREATE TABLE items (text TEXT); INSERT INTO items VALUES ('syntheticpreviousvalue')`)
    const reader = openPrivateDatabase(file)
    try {
      reader.exec('BEGIN; SELECT * FROM items')
      db.exec('DELETE FROM items')
      expect(() => leaveNothing(db)).toThrow(expect.objectContaining({ code: 'DATABASE_CLEANUP_PENDING' }))
      expect(statSync(file + '-wal').size).toBeGreaterThan(0)
      expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'nyx_checkpoint_pending'").get()).toBeDefined()
      reader.exec('ROLLBACK')
      const reopened = openPrivateDatabase(file)
      try {
        resumeCleanup(reopened)
        expect(reopened.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'nyx_checkpoint_pending'").get()).toBeUndefined()
        expect(reopened.prepare('SELECT * FROM items').all()).toEqual([])
      } finally { reopened.close() }
      leaveNothing(db) // also flush the removal of the retry flag
      expect(statSync(file + '-wal').size).toBe(0)
    } finally { reader.close(); db.close() }
    expect(readFileSync(file).includes('syntheticpreviousvalue')).toBe(false)
  })

  it('lets the caller test an exclusive home lock without reading its schema at open', () => {
    const path = join(folder, '.running')
    const primary = openPrivateDatabase(path)
    try {
      primary.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE')
      const other = openPrivateDatabase(path)
      try {
        expect(() => other.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE')).toThrow(/locked|busy/i)
        primary.exec('ROLLBACK')
        other.exec('BEGIN EXCLUSIVE; ROLLBACK')
      } finally { other.close() }
    } finally { primary.close() }
  })
})

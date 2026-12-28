/** Private SQLite storage for Nyx state. Never apply these policies to a user's own data files. */
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { NyxError } from './errors.ts'
import { atOnce, leaveNothing, resumeCleanup } from './versions.ts'

const unsafe = (): NyxError => new NyxError('Nyx requires a private, regular SQLite file and journals without links.', 'UNSAFE_DATABASE')

function privateFile(path: string, required: boolean): void {
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (file === undefined && !required) return
  if (!file?.isFile() || file.nlink !== 1) throw unsafe()
  // Do not open/close another descriptor on an existing SQLite file. On POSIX
  // this would cancel locks held by other connections in the same process.
  if (process.platform !== 'win32' && (file.mode & 0o7777) !== 0o600) chmodSync(path, 0o600)
}

function privatePath(path: string): string {
  if (path === ':memory:' || path === '') return path
  if (path.startsWith('file:') || path.includes('\0')) throw unsafe()
  const folder = dirname(path)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  // A user may place the entire data directory on another volume using a link.
  // A link or shared inode at the database or journal itself is never safe.
  const file = join(realpathSync(folder), basename(path))
  for (const suffix of ['-wal', '-shm', '-journal']) privateFile(file + suffix, false)
  try {
    closeSync(openSync(file, 'wx', 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  privateFile(file, true)
  return file
}

/** Create the main file privately before SQLite can create a journal with its permissions. */
export function openPrivateDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(privatePath(path))
  try {
    db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA trusted_schema = OFF;
      PRAGMA secure_delete = ON;
      PRAGMA temp_store = MEMORY;
      PRAGMA journal_size_limit = 0;
    `)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/**
 * FTS5 has a separate deletion policy. Enabling it does not purge old terms,
 * deleted rows or stale copies retained by earlier versions. Repopulate the
 * index from live records once, then reclaim legacy free pages. A failed
 * migration never records completion, even if the index itself was committed.
 */
export function protectSearch(db: DatabaseSync, table: 'memories_fts' | 'messages_fts', refill: () => void): void {
  if (table !== 'memories_fts' && table !== 'messages_fts') throw unsafe()
  resumeCleanup(db)
  const key = `secure-fts-v1:${table}`
  db.exec('CREATE TABLE IF NOT EXISTS nyx_maintenance (done TEXT PRIMARY KEY) STRICT')
  if (db.prepare(`SELECT v FROM ${table}_config WHERE k = 'secure-delete'`).get()?.v === 1 &&
      db.prepare('SELECT 1 FROM nyx_maintenance WHERE done = ?').get(key)) return
  atOnce(db, () => {
    db.prepare('DELETE FROM nyx_maintenance WHERE done = ?').run(key)
    db.exec(`
      DELETE FROM ${table};
      INSERT INTO ${table}(${table}) VALUES ('rebuild');
      INSERT INTO ${table}(${table}, rank) VALUES ('secure-delete', 1);
    `)
    refill()
  })
  // freelist_count cannot detect remnants in the unused part of a live page.
  if (db.location() !== null) db.exec('VACUUM')
  leaveNothing(db)
  db.prepare('INSERT OR IGNORE INTO nyx_maintenance(done) VALUES (?)').run(key)
}

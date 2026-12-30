/**
 * Encrypted backups (`nyx backup`, `nyx restore`, every night, and "Save a copy" in the app).
 *
 * A backup holds her chats, memory, settings, keys, playbooks, pages and the files in the workspace. It is written and
 * read in bounded chunks. The file: one line of JSON, then AES-256-GCM over gzip, then the tag.
 * @module @nyx-os/cli/backup
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, scryptSync } from 'node:crypto'
import { chmodSync, chownSync, closeSync, constants, copyFileSync, createReadStream, createWriteStream, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync, writeSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip, gunzipSync } from 'node:zlib'
import { CredentialsVault, openPrivateDatabase, openVault, vaultKeyFrom } from '@nyx-os/kernel'
import { openWorkspace, type WorkspaceAddress } from '@nyx-os/workspace'

const FORMAT = 'nyx-backup-v3'
const PREVIOUS = 'nyx-backup-v2'
const MAX_FILES = 1_000_000
const MAX_UNPACKED = 256 * 1024 ** 3
const MAX_LEGACY_JSON = 512 * 1024 ** 2
// A library page has at most 2 million UTF-16 units, plus its tag, nonce and base64url expansion.
const MAX_SEALED_PAGE = 8 * 1024 ** 2

// Work factors are fixed by the format, never supplied by the file.
function backupKey(secret: string, salt: Buffer, modern: boolean): Promise<Buffer> {
  return new Promise((resolveKey, reject) => {
    scrypt(secret, salt, 32, { N: modern ? 2 ** 17 : 2 ** 14, r: 8, p: 1, maxmem: 192 * 1024 ** 2 },
      (error, key) => { if (error) reject(error); else resolveKey(key) })
  })
}

const TAG_BYTES = 16
/** These belong together, so a restore never leaves an old one beside new ones. */
// Expiring chat uploads are excluded from long-term archives. Never inherit another installation's uploads.
const TOGETHER = ['vault.enc.json', 'state', 'memory', 'skills', 'artifacts', 'received']
/** Keys from before a restore. Backups and sealed values from back then still open with them. */
const OLD_KEYS = '.old-keys'
const WRONG = 'This backup doesn\'t open. The passphrase is wrong, or the file is damaged. Nothing was changed.'

export interface BackupResult {
  readonly outPath: string
  readonly fileCount: number
  readonly bytes: number
  /** Files in the workspace that were too large or couldn't be read. */
  readonly leftOut: number
  /** The workspace didn't answer, so none of its files are in here. */
  readonly isWithoutFiles: boolean
}

/** The workspace is a folder of the owner outside of her home. They keep it themselves, so no backup holds it. */
export const isTheirOwn = (homeDir: string, { door, root }: WorkspaceAddress): boolean => door === undefined && !resolve(root).startsWith(resolve(homeDir) + sep)

const unsafeEntry = (): Error => new Error('Nyx needs ordinary files and directories without links for backup and restore.')

function checkFile(path: string): void {
  const info = lstatSync(path)
  if (!info.isFile() || info.nlink !== 1) throw unsafeEntry()
}

function readPrivate(path: string, limit = Number.POSITIVE_INFINITY): Buffer {
  checkFile(path)
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.nlink !== 1) throw unsafeEntry()
    if (opened.size > limit) throw new Error('The encrypted library revision exceeds the size limit.')
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

const linesOf = (path: string): string[] => existsSync(path) ? readPrivate(path).toString('utf8').split('\n').map(line => line.trim()).filter(Boolean) : []

/** What opens a backup: the passphrase, or else a key that this server has or had. The first one also closes a new backup. */
function secretsOf(homeDir: string, passphrase: string | undefined): string[] {
  if (passphrase !== undefined && passphrase.trim() !== '') return [passphrase.trim()]
  const all = [...linesOf(join(homeDir, '.master.key')), process.env.NYX_MASTER_KEY?.trim() ?? '', ...linesOf(join(homeDir, OLD_KEYS))].filter(Boolean)
  if (all.length === 0) throw new Error('A backup needs --passphrase, or the file .master.key in the Nyx data directory.')
  return [...new Set(all)]
}

/** The keys of a vault, as they stand in `.master.key` and `.old-keys`. */
const vaultKeys = (lines: readonly string[]): Buffer[] => lines.filter(line => /^[0-9a-f]{64}$/i.test(line)).map(line => Buffer.from(line, 'hex'))
function explicitKeys(homeDir: string, secret = process.env.NYX_MASTER_KEY): string[] {
  if (!secret?.trim()) return []
  const path = join(homeDir, '.master.salt')
  const current = existsSync(path) ? [vaultKeyFrom(secret, readPrivate(path)).toString('hex')] : []
  // A restored database may still have individual fields sealed by v1.
  return [...current, vaultKeyFrom(secret).toString('hex')]
}

/** Whether she could start with this vault. */
function opensVault(path: string, lines: readonly string[]): boolean {
  if (!existsSync(path)) return true
  checkFile(path)
  try { openVault(path, vaultKeys(lines)); return true } catch { return false }
}

/** Read only a private SQLite snapshot. A concurrent undo can remove the page while the archive is being written. */
function sealedPages(snapshot: string): Set<string> {
  const pages = new Set<string>()
  if (!existsSync(snapshot)) return pages
  const db = new DatabaseSync(snapshot, { readOnly: true })
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='artifacts'").get()) return pages
    for (const row of db.prepare("SELECT file_path FROM artifacts WHERE file_path LIKE '%.sealed'").iterate()) {
      pages.add(basename(String(row.file_path).replaceAll('\\', '/')))
    }
    return pages
  } finally { db.close() }
}

/** Newly installed servers can have sealed pages but no vault.enc.json yet. Verify old revisions too. */
function opensPage(name: string, bytes: Buffer, keys: readonly Buffer[]): boolean {
  const match = /^(art_[\w-]+)\.v([1-9]\d*)\.sealed$/.exec(name)
  if (!match) return false
  return CredentialsVault.unsealWith(bytes.toString('utf8'), `library:${match[1]}:${match[2]}`, keys) !== undefined
}

/** A program that serves from this home folder holds this until it ends, however it ends. Nothing comes back while another one does. */
export function holdHome(homeDir: string): (() => void) | undefined {
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const db = openPrivateDatabase(join(homeDir, '.running'))
  try {
    db.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE')
    return () => { if (db.isOpen) db.close() }
  } catch (error) {
    db.close()
    if (/locked|busy/i.test(String(error))) return undefined
    throw error
  }
}

const NOTE = '.unfinished'

/** A restore that was cut off in the middle of changing folders is taken back, so that she starts as she was before. */
export function tidyRestores(homeDir: string): void {
  const names = existsSync(homeDir) ? readdirSync(homeDir, { withFileTypes: true }).filter(item => item.isDirectory()).map(item => item.name) : []
  const cutOff = names.filter(name => name.startsWith('before-restore-') && existsSync(join(homeDir, name, NOTE)))
  const left = names.filter(name => name.startsWith('.restoring-'))
  if (cutOff.length + left.length === 0) return
  const release = holdHome(homeDir)
  // It is going on right now.
  if (release === undefined) return
  try {
    for (const name of cutOff) takeBack(homeDir, join(homeDir, name))
    for (const name of left) rmSync(join(homeDir, name), { recursive: true, force: true })
  } finally {
    release()
  }
}

function takeBack(homeDir: string, aside: string): void {
  // The note lists the new parts. It is empty until every old one is out of the way.
  const note = readPrivate(join(aside, NOTE)).toString('utf8')
  const pending = note === '' ? [] : note.split('\n')
  // Validate the whole recovery journal before removing anything. Each entry is a top-level name.
  for (const part of pending) {
    if (part === '.' || part === '..' || /[\\/\r\n]/.test(part) || targetOf(homeDir, part) !== join(homeDir, part)) throw unsafeEntry()
  }
  for (const part of pending) rmSync(join(homeDir, part), { recursive: true, force: true })
  // From here on, what stands in her home folder is hers again. So a second stop must not remove it.
  writeFileSync(join(aside, NOTE), '', { mode: 0o600 })
  for (const part of readdirSync(aside)) {
    if (part === NOTE) continue
    // The old part stands here, so what has its name there is a new one that the note doesn't list yet.
    rmSync(join(homeDir, part), { recursive: true, force: true })
    renameSync(join(aside, part), join(homeDir, part))
  }
  rmSync(aside, { recursive: true, force: true })
}

/** Restored by an administrator, her files still have to be hers. */
function giveTo(path: string, uid: number, gid: number): void {
  chownSync(path, uid, gid)
  if (statSync(path).isDirectory()) for (const name of readdirSync(path)) giveTo(join(path, name), uid, gid)
}

const isGone = (error: unknown): boolean => (error as { code?: unknown } | undefined)?.code === 'ENOENT'

/** Write everything into one file. It gets its name only when it is whole, and was read back to prove it. */
export async function exportSovereignBackup(options: { readonly homeDir: string, readonly outPath: string, readonly passphrase?: string | undefined, readonly workspace?: WorkspaceAddress | undefined }): Promise<BackupResult> {
  const homeDir = resolve(options.homeDir)
  const outPath = resolve(options.outPath)
  const hasPassphrase = options.passphrase !== undefined && options.passphrase.trim() !== ''
  const [secret = ''] = secretsOf(homeDir, options.passphrase)
  const place = options.workspace ?? { root: join(homeDir, 'workspace') }
  let leftOut = 0
  let isWithoutFiles = false

  function* filesIn(folder: string): Generator<string> {
    let names: string[] = []
    try {
      // Backwards, so that in the history of her memory the name of the last change comes before what it is made of.
      // What is added meanwhile is then only too much, and nothing is missing.
      if (!lstatSync(folder).isDirectory()) throw unsafeEntry()
      names = readdirSync(folder).sort().reverse()
    } catch (error) {
      if (isGone(error)) return
      throw error
    }
    for (const name of names) {
      const path = join(folder, name)
      const about = lstatSync(path, { throwIfNoEntry: false })
      // What a database keeps beside its file goes into the copy of it.
      // Never open and close an active SQLite file to inspect its header. POSIX would release its locks.
      const isPart = /\.sqlite-(?:wal|shm|journal)$/.test(name)
      if (about?.isDirectory() === true) yield* filesIn(path)
      // A link could lead anywhere, so it isn't followed.
      else if (about?.isFile() === true && !isPart) yield path
    }
  }

  mkdirSync(dirname(outPath), { recursive: true })
  const work = mkdtempSync(join(dirname(outPath), '.nyx-backup-'))
  const unfinished = join(work, 'unfinished')
  const copy = join(work, 'copy')
  let fileCount = 0
  const headOf = (path: string, mode: number, size: number): Buffer => {
    const head = Buffer.from(JSON.stringify({ path: relative(homeDir, path).split(sep).join('/'), mode, size }))
    const length = Buffer.alloc(4)
    length.writeUInt32BE(head.length)
    fileCount += 1
    return Buffer.concat([length, head])
  }
  // A file is read at once. So one that is replaced meanwhile is the old or the new one, never half of both.
  function* whole(path: string, bytes: Buffer, mode: number): Generator<Buffer> { yield headOf(path, mode, bytes.length); yield bytes }
  const copyDatabase = (path: string): void => {
    rmSync(copy, { force: true })
    checkFile(path)
    const db = openPrivateDatabase(path)
    try {
      db.exec('PRAGMA busy_timeout = 10000')
      db.exec(`VACUUM INTO '${copy.replaceAll('\'', '\'\'')}'`)
    } finally {
      db.close()
    }
  }
  async function* copied(path: string): AsyncGenerator<Buffer> {
    yield headOf(path, 0o600, statSync(copy).size)
    yield* createReadStream(copy) as AsyncIterable<Buffer>
  }
  // In a container of their own, or in a folder that belongs to her home.
  async function* herFiles(): AsyncGenerator<Buffer> {
    if (isTheirOwn(homeDir, place)) return
    const folder = place.door === undefined ? resolve(place.root) : join(homeDir, 'workspace')
    const files = openWorkspace(place, { watches: false }).keep()
    let next: Awaited<ReturnType<typeof files.next>>
    try {
      next = await files.next()
    } catch (error) {
      // Her memory without these files is worth more than nothing.
      if (place.door === undefined) throw error
      isWithoutFiles = true
      return
    }
    for (; next.done !== true; next = await files.next()) {
      const { path, mode, size, content } = next.value
      yield headOf(join(folder, path), mode, size)
      yield* content
    }
    leftOut += next.value
  }
  async function* pieces(): AsyncGenerator<Buffer> {
    const keys = [...new Set([...explicitKeys(homeDir), ...linesOf(join(homeDir, '.master.key')), ...linesOf(join(homeDir, OLD_KEYS))])]
    const pageKeys = vaultKeys(keys)
    let pages = new Set<string>()
    // With a passphrase it opens on another server too, so the key of the vault goes along.
    if (hasPassphrase) {
      if (!opensVault(join(homeDir, 'vault.enc.json'), keys)) throw new Error('Set NYX_MASTER_KEY to the value used on the server and try again.')
      if (keys[0] !== undefined) yield* whole(join(homeDir, '.master.key'), Buffer.from(keys[0]), 0o600)
      if (keys.length > 1) yield* whole(join(homeDir, OLD_KEYS), Buffer.from(keys.slice(1).join('\n')), 0o600)
    }
    const own = function* (): Generator<string> {
      if (!hasPassphrase && existsSync(join(homeDir, '.master.salt'))) yield join(homeDir, '.master.salt')
      yield* ['vault.enc.json', 'settings.json', '.env'].map(name => join(homeDir, name)).filter(path => existsSync(path))
      for (const name of ['state', 'memory', 'skills', 'artifacts']) yield* filesIn(join(homeDir, name))
    }
    for (const path of own()) {
      // Short-lived development copies and pending dispatches must never follow a restored server.
      if (path === join(homeDir, 'state', 'developer.sqlite')) continue
      if (path.endsWith('.sqlite')) {
        copyDatabase(path)
        if (path === join(homeDir, 'state', 'agent.sqlite')) pages = sealedPages(copy)
        yield* copied(path)
        continue
      }
      let bytes: Buffer
      const sealedPage = dirname(path) === join(homeDir, 'artifacts') && path.endsWith('.sealed')
      try {
        bytes = readPrivate(path, sealedPage ? MAX_SEALED_PAGE : undefined)
      } catch (error) {
        if (isGone(error)) continue
        throw error
      }
      if (sealedPage) {
        if (!opensPage(basename(path), bytes, pageKeys)) throw new Error('Cannot open a library revision. Check NYX_MASTER_KEY and the original key files.')
        pages.delete(basename(path))
      }
      yield* whole(path, bytes, 0o600)
    }
    if (pages.size > 0) throw new Error('A library page is missing from the snapshot. Check the library and try again.')
    yield* herFiles()
    yield Buffer.alloc(4)
  }
  try {
    const salt = randomBytes(16)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', await backupKey(secret, salt, true), iv)
    const header = Buffer.from(JSON.stringify({ format: FORMAT, createdAt: Date.now(), salt: salt.toString('base64'), iv: iv.toString('base64') }) + '\n')
    cipher.setAAD(header)
    writeFileSync(unfinished, header, { mode: 0o600, flag: 'wx' })
    await pipeline(Readable.from(pieces()), createGzip(), cipher, createWriteStream(unfinished, { flags: 'a' }))
    writeFileSync(unfinished, cipher.getAuthTag(), { flag: 'a' })
    // Better to find out now than on the day when it is needed.
    const proven = await unpackBackup(unfinished, [secret], undefined).catch(() => undefined)
    if (proven?.paths.length !== fileCount) throw new Error('The backup was written, but it could not be read back.')
    renameSync(unfinished, outPath)
    return { outPath, fileCount, bytes: statSync(outPath).size, leftOut, isWithoutFiles }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** Where a file of a backup belongs. Nothing in a backup may leave her home folder, or stand among what isn't part of one. */
function targetOf(root: string, path: string): string {
  // Windows allows fewer signs in names than Linux.
  const name = sep === '\\' ? path.replace(/[\\:*?"<>|]/g, '_') : path
  const target = resolve(root, name)
  const [top = ''] = relative(root, target).split(sep)
  if (path === '' || /[\\/\r\n]/.test(top) || path.includes('\0') || !target.startsWith(root + sep) || /^(?:backups|before-restore-.*|\.restoring-.*|\.running.*)$/.test(top)) throw new Error(`This backup holds a file with a bad name: "${path.slice(0, 100)}".`)
  return target
}

const isSecret = (path: string): boolean => /(?:^|\/)(?:\.master\.(?:key|salt)|\.old-keys|\.env|vault\.enc\.json|settings\.json|[^/]+\.sqlite)$/.test(path)

/** Takes the files out of the stream again, into `root`, or only to see whether it could. */
class Unpack extends Writable {
  readonly paths = new Set<string>()
  isWhole = false
  private readonly root: string | undefined
  private waiting: Buffer = Buffer.alloc(0)
  private headSize: number | undefined
  private left = 0
  private isInFile = false
  private remaining = MAX_UNPACKED
  private file: number | undefined

  constructor(root: string | undefined) {
    super()
    this.root = root
    if (root !== undefined) {
      const { bavail, bsize } = statfsSync(root)
      this.remaining = Math.min(this.remaining, bavail * bsize)
    }
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    try { this.unpack(chunk); done() } catch (error) { done(error instanceof Error ? error : new Error(String(error))) }
  }

  private unpack(chunk: Buffer): void {
    let data = this.waiting.length === 0 ? chunk : Buffer.concat([this.waiting, chunk])
    while (!this.isWhole) {
      if (this.isInFile) {
        const part = data.subarray(0, this.left)
        for (let at = 0; this.file !== undefined && at < part.length;) at += writeSync(this.file, part, at)
        this.left -= part.length
        data = data.subarray(part.length)
        if (this.left > 0) break
        this.endFile()
      }
      if (this.headSize === undefined) {
        if (data.length < 4) break
        this.headSize = data.readUInt32BE()
        data = data.subarray(4)
        if (this.headSize > 100_000) throw new Error('This backup is damaged.')
        this.isWhole = this.headSize === 0
        continue
      }
      if (data.length < this.headSize) break
      const { path, mode, size } = JSON.parse(data.subarray(0, this.headSize).toString('utf8')) as { path: string, mode: number, size: number }
      data = data.subarray(this.headSize)
      this.headSize = undefined
      if (typeof path !== 'string' || !Number.isSafeInteger(mode) || !Number.isSafeInteger(size) || size < 0) throw new Error(WRONG)
      if (this.paths.size >= MAX_FILES || size > this.remaining) throw new Error('Backup too large.', { cause: 'limit' })
      this.remaining -= size
      const target = targetOf(this.root ?? resolve('/nyx'), path)
      if (this.paths.has(path)) throw new Error('This backup holds a file twice.')
      this.paths.add(path)
      if (this.root !== undefined) {
        mkdirSync(dirname(target), { recursive: true })
        this.file = openSync(target, 'wx', isSecret(path) ? 0o600 : mode & 0o755)
      }
      this.isInFile = true
      this.left = size
    }
    if (this.isWhole && data.length > 0) throw new Error(WRONG)
    this.waiting = Buffer.from(data)
  }

  private endFile(): void {
    if (this.file !== undefined) closeSync(this.file)
    this.file = undefined
    this.isInFile = false
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void { this.endFile(); done(error) }
}

/** Read a whole backup with the first secret that opens it. The files go into a folder in `into`. */
async function unpackBackup(inPath: string, secrets: readonly string[], into: string | undefined): Promise<{ readonly paths: readonly string[], readonly secret: string }> {
  const { size } = statSync(inPath)
  const start = Buffer.alloc(1000)
  const tag = Buffer.alloc(TAG_BYTES)
  const file = openSync(inPath, 'r')
  try {
    readSync(file, start)
    if (size > TAG_BYTES) readSync(file, tag, 0, TAG_BYTES, size - TAG_BYTES)
  } finally {
    closeSync(file)
  }
  const lineEnd = start.indexOf('\n')
  const header = start.subarray(0, lineEnd + 1)
  const text = header.toString('utf8')
  const modern = text.includes(`"format":"${FORMAT}"`)
  const streaming = modern || text.includes(`"format":"${PREVIOUS}"`)
  if (!streaming && size > MAX_LEGACY_JSON) throw new Error('This file exceeds the legacy JSON backup limit of 512 MiB. Nothing was changed.')
  for (const [i, secret] of secrets.entries()) {
    const folder = into === undefined ? undefined : join(into, String(i))
    if (folder !== undefined) mkdirSync(folder)
    try {
      if (!streaming) return { paths: readOldBackup(inPath, secret, folder), secret }
      const head = JSON.parse(text) as { format: string, salt: string, iv: string }
      const salt = Buffer.from(head.salt, 'base64')
      const iv = Buffer.from(head.iv, 'base64')
      if (head.format !== (modern ? FORMAT : PREVIOUS) || salt.length !== 16 || iv.length !== 12) throw new Error(WRONG)
      const key = await backupKey(secret, salt, modern)
      const open = () => {
        const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES })
        if (modern) decipher.setAAD(header)
        decipher.setAuthTag(tag)
        return decipher
      }
      const body = () => createReadStream(inPath, { start: header.length, end: size - TAG_BYTES - 1 })
      // Authenticate the private, immutable copy before starting gzip or creating any restored files.
      await pipeline(body(), open(), new Writable({ write(_chunk, _encoding, done) { done() } }))
      const unpack = new Unpack(folder)
      await pipeline(body(), open(), createGunzip(), unpack)
      if (unpack.isWhole) return { paths: [...unpack.paths], secret }
    } catch (error) {
      if (error instanceof Error && error.cause === 'limit') throw new Error('The backup exceeds the file count or available space limit. Nothing was changed.')
      // A full disk or a folder that is closed to her is no wrong passphrase.
      const code = String((error as { code?: unknown } | undefined)?.code ?? '')
      if (code === 'ENOSPC' || code === 'EDQUOT') throw new Error('There is too little free space to bring this backup back. Nothing was changed.')
      if (/^E(?:ACCES|PERM|IO|ROFS|MFILE|NFILE|NAMETOOLONG)$/.test(code)) throw new Error(`This backup could not be brought back: ${error instanceof Error ? error.message : code}. Nothing was changed.`)
    }
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true })
  }
  throw new Error(WRONG)
}

const resetFlag = '.reset-device-trust'

function clearRestoredLogins(homeDir: string): void {
  const path = join(homeDir, 'state', 'auth.sqlite')
  if (!existsSync(path)) return
  const db = openPrivateDatabase(path)
  try { db.exec('PRAGMA journal_mode = DELETE; DELETE FROM devices; DROP TABLE IF EXISTS first_install;') } finally { db.close() }
}

/**
 * Both restore paths put the flag beside the restored vault. Only start accepting
 * connections after the normal vault has opened and all old trust is gone.
 * A failed or interrupted reset leaves the flag in place for the next start.
 */
export function finishDeviceReset(homeDir: string, vault: CredentialsVault): void {
  const flag = join(homeDir, resetFlag)
  if (!existsSync(flag)) return
  // App imports already removed sessions in staging. A fresh sign-in between
  // import and startup belongs to the restored server and must survive.
  if (readFileSync(flag, 'utf8') !== 'computers') clearRestoredLogins(homeDir)
  const path = join(homeDir, 'state', 'mesh.sqlite')
  if (existsSync(path)) {
    const db = openPrivateDatabase(path)
    try { db.exec('DELETE FROM mesh_nodes') } finally { db.close() }
  }
  // Pairing keys may have outlived a device record. Leave unrelated credentials alone.
  for (const key of vault.listVaultKeys()) if (key.startsWith('NYX_PC_KEY_')) vault.deleteSecret(key)
  rmSync(flag)
}

/**
 * Bring a backup back. Nothing changes before all of it is read and proven to be whole. What was there before goes into a
 * folder beside it, and comes back by itself when something goes wrong.
 */
export async function importSovereignBackup(options: { readonly homeDir: string, readonly inPath: string, readonly passphrase?: string | undefined }): Promise<{ homeDir: string, restoredFiles: number, before: string | undefined }> {
  const homeDir = resolve(options.homeDir)
  const inPath = resolve(options.inPath)
  const secrets = secretsOf(homeDir, options.passphrase)
  if (statSync(inPath, { throwIfNoEntry: false })?.isFile() !== true) throw new Error(`There is no file ${inPath}. Nothing was changed.`)
  const release = holdHome(homeDir)
  if (release === undefined) throw new Error('Nyx is running with this data directory, so stop Nyx first. Nothing was changed.')
  const work = mkdtempSync(join(homeDir, '.restoring-'))
  try {
    // Do not reopen a caller-controlled path between verification and extraction.
    const archive = join(work, 'encrypted')
    copyFileSync(inPath, archive, constants.COPYFILE_FICLONE)
    const { paths, secret } = await unpackBackup(archive, secrets, work)
    rmSync(archive)
    const source = join(work, readdirSync(work)[0] ?? '')
    clearRestoredLogins(source)
    writeFileSync(join(source, resetFlag), 'computers', { mode: 0o600, flush: true })
    const oldKeys = [...new Set([...linesOf(join(source, OLD_KEYS)), ...linesOf(join(homeDir, OLD_KEYS)), ...(existsSync(join(source, '.master.key')) ? linesOf(join(homeDir, '.master.key')) : [])])]
    const keyFile = linesOf(join(source, '.master.key'))
    const saltDir = existsSync(join(source, '.master.salt')) ? source : homeDir
    const keys = [...explicitKeys(saltDir), ...(keyFile.length > 0 ? keyFile : linesOf(join(homeDir, '.master.key'))), ...oldKeys]
    // An automatic backup can have been opened with the originating key. This also matters
    // for installations with no API key vault, whose only encrypted content is a library page.
    let triedOrigin = false
    const tryOrigin = (): void => {
      if (triedOrigin) return
      triedOrigin = true
      oldKeys.push(...(/^[0-9a-f]{64}$/i.test(secret) ? [secret] : []), ...explicitKeys(saltDir, secret))
    }
    if (!opensVault(join(source, 'vault.enc.json'), keys)) tryOrigin()
    if (!opensVault(join(source, 'vault.enc.json'), [...keys, ...oldKeys])) throw new Error('The backup opened but its key store requires another master key. Set NYX_MASTER_KEY to the value of the server that made it, and try again. Nothing was changed.')
    const pages = sealedPages(join(source, 'state', 'agent.sqlite'))
    let pageKeys = vaultKeys([...keys, ...oldKeys])
    for (const path of paths) {
      if (!/^artifacts\/[^/]+\.sealed$/.test(path)) continue
      const bytes = readPrivate(targetOf(source, path), MAX_SEALED_PAGE)
      if (!opensPage(basename(path), bytes, pageKeys)) {
        tryOrigin()
        pageKeys = vaultKeys([...keys, ...oldKeys])
        if (!opensPage(basename(path), bytes, pageKeys)) throw new Error('Cannot open a library revision. Check NYX_MASTER_KEY and the original key files. Nothing was changed.')
      }
      pages.delete(basename(path))
    }
    if (pages.size > 0) throw new Error('A library page is missing from the backup. Nothing was changed.')
    rmSync(join(source, OLD_KEYS), { force: true })
    if (oldKeys.length > 0) writeFileSync(join(source, OLD_KEYS), `${oldKeys.join('\n')}\n`, { mode: 0o600 })

    const aside = join(homeDir, `before-restore-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}-${randomBytes(2).toString('hex')}`)
    const newParts = readdirSync(source)
    const oldParts = [...new Set([...TOGETHER, ...newParts])].filter(name => existsSync(join(homeDir, name)))
    if (process.getuid?.() === 0) {
      const { uid, gid } = statSync(homeDir)
      for (const path of [source, join(homeDir, '.running')]) if (existsSync(path)) giveTo(path, uid, gid)
    }
    try {
      mkdirSync(aside, { mode: 0o700 })
      writeFileSync(join(aside, NOTE), '', { mode: 0o600 })
      if (process.getuid?.() === 0) giveTo(aside, statSync(homeDir).uid, statSync(homeDir).gid)
      for (const name of oldParts) renameSync(join(homeDir, name), join(aside, name))
      writeFileSync(join(aside, NOTE), newParts.join('\n'), { flush: true })
      for (const name of newParts) renameSync(join(source, name), join(homeDir, name))
      rmSync(oldParts.length > 0 ? join(aside, NOTE) : aside, { recursive: true, force: true })
    } catch (error) {
      if (existsSync(aside)) takeBack(homeDir, aside)
      throw new Error(`The backup is fine, but it could not be put in place: ${error instanceof Error ? error.message : String(error)}. Everything is as it was.`)
    }
    for (const path of paths) if (isSecret(path) && existsSync(targetOf(homeDir, path))) chmodSync(targetOf(homeDir, path), 0o600)
    return { homeDir, restoredFiles: paths.length, before: oldParts.length > 0 ? aside : undefined }
  } finally {
    rmSync(work, { recursive: true, force: true })
    release()
  }
}

/** The backups from before December 25, 2026: one piece of JSON. */
function readOldBackup(inPath: string, secret: string, into: string | undefined): string[] {
  const head = JSON.parse(readFileSync(inPath, 'utf8')) as Record<'format' | 'salt' | 'iv' | 'tag' | 'ciphertext', string>
  if (head.format !== 'nyx-backup-v1') throw new Error('An unknown format.')
  const decipher = createDecipheriv('aes-256-gcm', scryptSync(secret, Buffer.from(head.salt, 'base64'), 32), Buffer.from(head.iv, 'base64'), { authTagLength: TAG_BYTES })
  decipher.setAuthTag(Buffer.from(head.tag, 'base64'))
  const { files } = JSON.parse(gunzipSync(Buffer.concat([decipher.update(Buffer.from(head.ciphertext, 'base64')), decipher.final()]), { maxOutputLength: MAX_LEGACY_JSON }).toString('utf8')) as { files: readonly { readonly relPath: string, readonly mode: number, readonly dataBase64: string, readonly sha256: string }[] }
  if (files.length > MAX_FILES) throw new Error(WRONG)
  return files.map(({ relPath, mode, dataBase64, sha256 }) => {
    const bytes = Buffer.from(dataBase64, 'base64')
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(`"${basename(relPath)}" is damaged.`)
    const target = targetOf(into ?? resolve('/nyx'), relPath)
    if (into !== undefined) {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes, { mode: isSecret(relPath) ? 0o600 : mode & 0o755, flag: 'wx' })
    }
    return relPath
  })
}

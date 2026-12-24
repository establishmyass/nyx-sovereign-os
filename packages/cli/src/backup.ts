/**
 * Encrypted backups (`nyx backup`, `nyx restore`, every night, and "Save a copy" in the app).
 *
 * A backup holds her chats, memory, settings, keys, playbooks, pages and the files in her workspace. It is written and
 * read piece by piece, so its size doesn't matter. The file: one line of JSON, then AES-256-GCM over gzip, then the tag.
 * @module @nyx-os/cli/backup
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto'
import { chmodSync, closeSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable, Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip, gunzipSync } from 'node:zlib'

const FORMAT = 'nyx-backup-v2'
const TAG_BYTES = 16
/** Files in her workspace beyond these are left out: they can be made or fetched again. */
const MAX_WORK_FILE = 50_000_000
const MAX_WORK = 1_000_000_000
const NOT_KEPT = new Set(['node_modules', '.git', '.venv', '__pycache__', '.cache'])

export interface BackupResult {
  readonly outPath: string
  readonly fileCount: number
  readonly bytes: number
  /** Files in the workspace that were too large. */
  readonly leftOut: number
}

/** A backup without a passphrase opens only with the key of the server that made it. */
function keyMaterialOf(homeDir: string, passphrase: string | undefined): string {
  if (passphrase !== undefined && passphrase.trim() !== '') return passphrase.trim()
  const path = join(homeDir, '.master.key')
  if (existsSync(path)) return readFileSync(path, 'utf8').trim()
  const fromEnv = process.env.NYX_MASTER_KEY?.trim()
  if (fromEnv) return fromEnv
  throw new Error('A backup needs --passphrase, or the file .master.key in her home folder.')
}

function* filesIn(folder: string, isKept: (name: string) => boolean = () => true): Generator<string> {
  if (!existsSync(folder)) return
  for (const name of readdirSync(folder)) {
    if (!isKept(name)) continue
    const path = join(folder, name)
    const about = lstatSync(path, { throwIfNoEntry: false })
    if (about?.isDirectory() === true) yield* filesIn(path, isKept)
    // A link could lead anywhere, so it isn't followed.
    else if (about?.isFile() === true && !/-(?:wal|shm|journal)$/.test(name)) yield path
  }
}

/** Write everything into one file. It gets its name only when it is whole. */
export async function exportSovereignBackup(options: { readonly homeDir: string, readonly outPath: string, readonly passphrase?: string | undefined, readonly workspace?: string | undefined }): Promise<BackupResult> {
  const homeDir = resolve(options.homeDir)
  const outPath = resolve(options.outPath)
  const hasPassphrase = options.passphrase !== undefined && options.passphrase.trim() !== ''
  const secret = keyMaterialOf(homeDir, options.passphrase)
  const files = ['vault.enc.json', 'settings.json', '.env'].map(name => join(homeDir, name)).filter(path => existsSync(path))
  for (const name of ['state', 'skills', 'artifacts']) files.push(...filesIn(join(homeDir, name)))
  let leftOut = 0
  let workBytes = 0
  const workspace = resolve(options.workspace ?? join(homeDir, 'workspace'))
  if (workspace.startsWith(homeDir + sep)) {
    for (const path of filesIn(workspace, name => !NOT_KEPT.has(name))) {
      const { size } = statSync(path)
      if (size > MAX_WORK_FILE || workBytes + size > MAX_WORK) { leftOut += 1; continue }
      workBytes += size
      files.push(path)
    }
  }

  mkdirSync(dirname(outPath), { recursive: true })
  const work = mkdtempSync(join(dirname(outPath), '.nyx-backup-'))
  const unfinished = join(work, 'unfinished')
  let fileCount = 0
  async function* one(path: string, source: string): AsyncGenerator<Buffer> {
    const about = statSync(source, { throwIfNoEntry: false })
    // It may be gone since it was listed.
    if (about === undefined) return
    const head = Buffer.from(JSON.stringify({ path, mode: about.mode, size: about.size }))
    const length = Buffer.alloc(4)
    length.writeUInt32BE(head.length)
    yield Buffer.concat([length, head])
    let size = 0
    if (about.size > 0) for await (const chunk of createReadStream(source, { end: about.size - 1 }) as AsyncIterable<Buffer>) { size += chunk.length; yield chunk }
    if (size !== about.size) throw new Error(`"${basename(path)}" got shorter while it was copied.`)
    fileCount += 1
  }
  async function* pieces(): AsyncGenerator<Buffer> {
    if (hasPassphrase) {
      // With a passphrase it opens on another server too, so the key of the vault goes along.
      const key = join(homeDir, '.master.key')
      const copy = join(work, 'key')
      if (existsSync(key)) yield* one('.master.key', key)
      else if (process.env.NYX_MASTER_KEY?.trim()) {
        writeFileSync(copy, scryptSync(process.env.NYX_MASTER_KEY.trim(), 'nyx-os-vault-v1', 32).toString('hex'), { mode: 0o600 })
        yield* one('.master.key', copy)
      }
    }
    for (const path of files) {
      let source = path
      if (path.endsWith('.sqlite') && !path.startsWith(workspace + sep)) {
        source = join(work, 'copy.sqlite')
        rmSync(source, { force: true })
        const db = new DatabaseSync(path)
        try {
          db.exec('PRAGMA busy_timeout = 10000')
          db.exec(`VACUUM INTO '${source.replaceAll('\'', '\'\'')}'`)
        } finally {
          db.close()
        }
      }
      yield* one(relative(homeDir, path).replaceAll('\\', '/'), source)
    }
    yield Buffer.alloc(4)
  }
  try {
    const salt = randomBytes(16)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', scryptSync(secret, salt, 32), iv)
    writeFileSync(unfinished, `${JSON.stringify({ format: FORMAT, createdAt: Date.now(), salt: salt.toString('base64'), iv: iv.toString('base64') })}\n`, { mode: 0o600, flag: 'wx' })
    await pipeline(Readable.from(pieces()), createGzip(), cipher, createWriteStream(unfinished, { flags: 'a' }))
    writeFileSync(unfinished, cipher.getAuthTag(), { flag: 'a' })
    renameSync(unfinished, outPath)
    return { outPath, fileCount, bytes: statSync(outPath).size, leftOut }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** Where a file of a backup belongs. Nothing in a backup may leave her home folder. */
function targetOf(root: string, path: string): string {
  const target = resolve(root, path)
  if (path === '' || path.includes('\0') || !target.startsWith(root + sep)) throw new Error(`This backup holds a file with a bad name: "${path.slice(0, 100)}".`)
  return target
}

const isSecret = (path: string): boolean => /(?:^|\/)(?:\.master\.key|\.env|vault\.enc\.json|settings\.json|[^/]+\.sqlite)$/.test(path)

/** Takes the files out of the stream again. */
class Unpack extends Transform {
  readonly paths: string[] = []
  isWhole = false
  private readonly root: string
  private waiting: Buffer = Buffer.alloc(0)
  private headSize: number | undefined
  private left = 0
  private file: number | undefined

  constructor(root: string) { super(); this.root = root }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    try { this.unpack(chunk); done() } catch (error) { done(error instanceof Error ? error : new Error(String(error))) }
  }

  private unpack(chunk: Buffer): void {
    let data = this.waiting.length === 0 ? chunk : Buffer.concat([this.waiting, chunk])
    while (!this.isWhole) {
      if (this.file !== undefined) {
        const part = data.subarray(0, this.left)
        if (part.length > 0) writeSync(this.file, part)
        this.left -= part.length
        data = data.subarray(part.length)
        if (this.left > 0) break
        closeSync(this.file)
        this.file = undefined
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
      const target = targetOf(this.root, path)
      mkdirSync(dirname(target), { recursive: true })
      this.file = openSync(target, 'wx', isSecret(path) ? 0o600 : mode & 0o755)
      this.left = size
      this.paths.push(path)
    }
    this.waiting = Buffer.from(data)
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    if (this.file !== undefined) closeSync(this.file)
    this.file = undefined
    done(error)
  }
}

const WRONG = 'This backup doesn\'t open. The passphrase is wrong, or the file is damaged. Nothing was changed.'

/** Bring a backup back. Nothing in the home folder changes before all of it is read and proven to be whole. */
export async function importSovereignBackup(options: { readonly homeDir: string, readonly inPath: string, readonly passphrase?: string | undefined }): Promise<{ homeDir: string, restoredFiles: number }> {
  const homeDir = resolve(options.homeDir)
  const inPath = resolve(options.inPath)
  const secret = keyMaterialOf(homeDir, options.passphrase)
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  const work = mkdtempSync(join(homeDir, '.restoring-'))
  try {
    const { size } = statSync(inPath)
    const start = Buffer.alloc(1000)
    const tag = Buffer.alloc(TAG_BYTES)
    const file = openSync(inPath, 'r')
    readSync(file, start)
    if (size > TAG_BYTES) readSync(file, tag, 0, TAG_BYTES, size - TAG_BYTES)
    closeSync(file)
    const lineEnd = start.indexOf('\n')
    let paths: readonly string[]
    if (start.subarray(0, Math.max(0, lineEnd)).includes(`"format":"${FORMAT}"`)) {
      const head = JSON.parse(start.subarray(0, lineEnd).toString('utf8')) as { salt: string, iv: string }
      const decipher = createDecipheriv('aes-256-gcm', scryptSync(secret, Buffer.from(head.salt, 'base64'), 32), Buffer.from(head.iv, 'base64'), { authTagLength: TAG_BYTES })
      decipher.setAuthTag(tag)
      const unpack = new Unpack(work)
      unpack.resume()
      await pipeline(createReadStream(inPath, { start: lineEnd + 1, end: size - TAG_BYTES - 1 }), decipher, createGunzip(), unpack).catch(() => { throw new Error(WRONG) })
      if (!unpack.isWhole) throw new Error(WRONG)
      ;({ paths } = unpack)
    } else {
      paths = readOldBackup(inPath, secret, work)
    }
    for (const path of paths) {
      const target = targetOf(homeDir, path)
      mkdirSync(dirname(target), { recursive: true })
      // What a database had written beside its file belongs to the old one, and would damage this one.
      if (path.endsWith('.sqlite')) for (const ending of ['-wal', '-shm', '-journal']) rmSync(target + ending, { force: true })
      renameSync(join(work, path), target)
      if (isSecret(path)) chmodSync(target, 0o600)
    }
    // A backup can hold a device that was removed later, so after a restore every device signs in again.
    const authDb = join(homeDir, 'state', 'auth.sqlite')
    if (existsSync(authDb)) {
      const db = new DatabaseSync(authDb)
      try { db.exec('DELETE FROM devices') } finally { db.close() }
    }
    return { homeDir, restoredFiles: paths.length }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** The backups from before December 25, 2026: one piece of JSON. */
function readOldBackup(inPath: string, secret: string, work: string): string[] {
  let files: readonly { readonly relPath: string, readonly mode: number, readonly dataBase64: string, readonly sha256: string }[]
  try {
    const head = JSON.parse(readFileSync(inPath, 'utf8')) as Record<'format' | 'salt' | 'iv' | 'tag' | 'ciphertext', string>
    if (head.format !== 'nyx-backup-v1') throw new Error('An unknown format.')
    const decipher = createDecipheriv('aes-256-gcm', scryptSync(secret, Buffer.from(head.salt, 'base64'), 32), Buffer.from(head.iv, 'base64'), { authTagLength: TAG_BYTES })
    decipher.setAuthTag(Buffer.from(head.tag, 'base64'))
    ;({ files } = JSON.parse(gunzipSync(Buffer.concat([decipher.update(Buffer.from(head.ciphertext, 'base64')), decipher.final()])).toString('utf8')) as { files: typeof files })
  } catch {
    throw new Error(WRONG)
  }
  return files.map(({ relPath, mode, dataBase64, sha256 }) => {
    const target = targetOf(work, relPath)
    const bytes = Buffer.from(dataBase64, 'base64')
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(WRONG)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, bytes, { mode: isSecret(relPath) ? 0o600 : mode & 0o755, flag: 'wx' })
    return relPath
  })
}

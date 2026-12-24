/**
 * Zero-dependency transactional encrypted backup & restore (`nyx backup` / `nyx restore`)
 * using SQLite `VACUUM INTO`, gzip compression, SHA-256 file integrity checks, and AES-256-GCM.
 * @module @nyx-os/cli/backup
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gunzipSync, gzipSync } from 'node:zlib'

interface ArchiveFileEntry {
  readonly relPath: string
  readonly mode: number
  readonly dataBase64: string
  readonly sha256: string
}

interface ArchivePayload {
  readonly version: '3.0.0' | '4.0.0' | '4.1.0'
  readonly createdAt: number
  readonly files: readonly ArchiveFileEntry[]
}

interface EncryptedBackupEnvelope {
  readonly format: 'nyx-backup-v1'
  readonly salt: string
  readonly iv: string
  readonly tag: string
  readonly ciphertext: string
}

function deriveKey(secretText: string, salt: Buffer): Buffer {
  return scryptSync(secretText, salt, 32)
}

function resolveKeyMaterial(homeDir: string, passphrase: string | undefined): string {
  if (passphrase !== undefined && passphrase.trim().length > 0) {
    return passphrase.trim()
  }
  const masterPath = join(homeDir, '.master.key')
  if (existsSync(masterPath)) {
    return readFileSync(masterPath, 'utf8').trim()
  }
  throw new Error('Backup encryption requires either --passphrase or an existing <homeDir>/.master.key.')
}

function collectFiles(rootDir: string, currentDir: string, out: string[]): void {
  if (!existsSync(currentDir)) return
  for (const name of readdirSync(currentDir)) {
    const full = join(currentDir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      collectFiles(rootDir, full, out)
    } else if (st.isFile()) {
      if (name.endsWith('-wal') || name.endsWith('-shm') || name.endsWith('-journal')) continue
      out.push(relative(rootDir, full).replaceAll('\\', '/'))
    }
  }
}

export function exportSovereignBackup(options: {
  readonly homeDir: string
  readonly outPath: string
  readonly passphrase?: string | undefined
}): { outPath: string; fileCount: number; bytes: number; sha256: string } {
  const homeDir = resolve(options.homeDir)
  const outPath = resolve(options.outPath)
  const hasPassphrase = options.passphrase !== undefined && options.passphrase.trim().length > 0
  const keyMaterial = resolveKeyMaterial(homeDir, options.passphrase)

  const candidates: string[] = []
  for (const topFile of ['vault.enc.json', '.env', ...(hasPassphrase ? ['.master.key'] : [])]) {
    const p = join(homeDir, topFile)
    if (existsSync(p) && statSync(p).isFile()) {
      candidates.push(topFile)
    }
  }
  for (const subDir of ['state', 'skills', 'artifacts']) {
    collectFiles(homeDir, join(homeDir, subDir), candidates)
  }

  const tempWork = mkdtempSync(join(tmpdir(), 'nyx-bak-'))
  try {
    const entries: ArchiveFileEntry[] = []
    for (const relPath of [...new Set(candidates)].sort()) {
      const fullPath = join(homeDir, relPath)
      const st = statSync(fullPath)
      let bytes: Buffer
      if (relPath.endsWith('.sqlite')) {
        const snapPath = join(tempWork, `${createHash('sha256').update(relPath).digest('hex').slice(0, 16)}.sqlite`)
        const db = new DatabaseSync(fullPath)
        try {
          db.exec(`VACUUM INTO '${snapPath.replaceAll("'", "''")}'`)
        } finally {
          db.close()
        }
        bytes = readFileSync(snapPath)
      } else {
        bytes = readFileSync(fullPath)
      }
      entries.push({
        relPath,
        mode: st.mode & 0o777,
        dataBase64: bytes.toString('base64'),
        sha256: createHash('sha256').update(bytes).digest('hex'),
      })
    }

    const payload: ArchivePayload = {
      version: '4.1.0',
      createdAt: Date.now(),
      files: entries,
    }
    const compressed = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'))
    const salt = randomBytes(16)
    const iv = randomBytes(12)
    const key = deriveKey(keyMaterial, salt)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()])
    const tag = cipher.getAuthTag()
    const envelope: EncryptedBackupEnvelope = {
      format: 'nyx-backup-v1',
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }
    const serialized = Buffer.from(JSON.stringify(envelope, null, 2), 'utf8')
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, serialized, { mode: 0o600 })
    chmodSync(outPath, 0o600)
    return {
      outPath,
      fileCount: entries.length,
      bytes: serialized.byteLength,
      sha256: createHash('sha256').update(serialized).digest('hex'),
    }
  } finally {
    rmSync(tempWork, { recursive: true, force: true })
  }
}

export function importSovereignBackup(options: {
  readonly homeDir: string
  readonly inPath: string
  readonly passphrase?: string | undefined
}): { homeDir: string; restoredFiles: number } {
  const homeDir = resolve(options.homeDir)
  const inPath = resolve(options.inPath)
  const keyMaterial = resolveKeyMaterial(homeDir, options.passphrase)

  const envelope = JSON.parse(readFileSync(inPath, 'utf8')) as EncryptedBackupEnvelope
  if (envelope.format !== 'nyx-backup-v1') {
    throw new Error(`Unsupported backup format "${String(envelope.format)}".`)
  }
  const salt = Buffer.from(envelope.salt, 'base64')
  const iv = Buffer.from(envelope.iv, 'base64')
  const tag = Buffer.from(envelope.tag, 'base64')
  const key = deriveKey(keyMaterial, salt)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  const compressed = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
    decipher.final(),
  ])
  const payload = JSON.parse(gunzipSync(compressed).toString('utf8')) as ArchivePayload
  if (!Array.isArray(payload.files)) {
    throw new Error('Corrupted backup payload: missing files array.')
  }

  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  for (const file of payload.files) {
    const cleanRel = normalize(file.relPath).replace(/^(\.\.(\/|\\|$))+/, '')
    if (cleanRel.length === 0 || cleanRel.startsWith('..') || cleanRel.startsWith('/')) {
      throw new Error(`Unsafe path rejected in backup archive: "${file.relPath}"`)
    }
    const targetPath = resolve(homeDir, cleanRel)
    if (!targetPath.startsWith(homeDir)) {
      throw new Error(`Path traversal rejected in backup archive: "${file.relPath}"`)
    }
    const bytes = Buffer.from(file.dataBase64, 'base64')
    const actualHash = createHash('sha256').update(bytes).digest('hex')
    if (actualHash !== file.sha256) {
      throw new Error(`SHA-256 integrity mismatch for "${file.relPath}".`)
    }
    mkdirSync(dirname(targetPath), { recursive: true })
    const isSensitive = cleanRel.endsWith('.key') || cleanRel === '.env' || cleanRel === 'vault.enc.json' || cleanRel.endsWith('.sqlite')
    const mode = isSensitive ? 0o600 : (file.mode || 0o644)
    writeFileSync(targetPath, bytes, { mode })
    if (isSensitive) chmodSync(targetPath, 0o600)
  }

  // A backup can hold a device that was removed later, so after a restore every device signs in again.
  const authDb = join(homeDir, 'state', 'auth.sqlite')
  if (existsSync(authDb)) {
    const db = new DatabaseSync(authDb)
    try {
      db.exec('DELETE FROM devices')
    } finally {
      db.close()
    }
  }

  return { homeDir, restoredFiles: payload.files.length }
}

/**
 * Everything the sign-in keeps: one owner, recovery codes, device keys and failed tries.
 * Passwords, codes and keys are stored only as hashes. The authenticator key is stored encrypted.
 * @module @nyx-os/auth/store
 */

import { mkdirSync, openSync, closeSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { openPrivateDatabase } from '@nyx-os/kernel'

export interface OwnerRecord {
  readonly passwordHash: string
  readonly sealedTotpSecret: string
  readonly createdAt: number
}

export interface DeviceRecord {
  readonly id: string
  readonly name: string
  readonly userAgent: string
  readonly createdAt: number
  readonly lastSeenAt: number
  readonly lastIp: string
}

const DEVICE_COLUMNS = 'id, name, user_agent AS userAgent, created_at AS createdAt, last_seen_at AS lastSeenAt, last_ip AS lastIp'

export class AuthStore {
  private readonly db: DatabaseSync

  constructor(path: string, firstInstall = false) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    // Never mark an existing database as a new installation. Even after an auth reset.
    const fresh = firstInstall && (path === ':memory:' || createNew(path))
    this.db = openPrivateDatabase(path)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS owner (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        password_hash TEXT NOT NULL,
        sealed_totp_secret TEXT NOT NULL,
        last_totp_step INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recovery_codes (hash TEXT PRIMARY KEY) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        key_hash TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        user_agent TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        last_ip TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS failed_tries (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, resets_at INTEGER NOT NULL) WITHOUT ROWID;
      -- Only a brand new deployment has this row. No credential, even hashed, goes in the backup.
      CREATE TABLE IF NOT EXISTS first_install (id INTEGER PRIMARY KEY CHECK (id = 1), generation TEXT NOT NULL);
    `)
    if (fresh) this.db.exec("INSERT OR IGNORE INTO first_install SELECT 1, '' WHERE NOT EXISTS (SELECT 1 FROM owner)")
  }

  close(): void {
    this.db.close()
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = work()
      this.db.exec('COMMIT')
      return out
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  owner(): OwnerRecord | undefined {
    return this.db.prepare('SELECT password_hash AS passwordHash, sealed_totp_secret AS sealedTotpSecret, created_at AS createdAt FROM owner WHERE id = 1')
      .get() as OwnerRecord | undefined
  }

  hasOwner(): boolean {
    return this.db.prepare('SELECT 1 FROM owner WHERE id = 1').get() !== undefined
  }

  get firstInstall(): string | undefined {
    return this.db.prepare('SELECT generation FROM first_install WHERE id = 1').get()?.generation as string | undefined
  }

  renewLink(generation: string): boolean {
    return Number(this.db.prepare('UPDATE first_install SET generation = ? WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM owner)').run(generation).changes) === 1
  }

  closeFirstInstall(): void { this.db.exec('DELETE FROM first_install') }

  /** Check the generation again under the write lock. A terminal can revoke a link during password hashing. */
  createOwner(input: { passwordHash: string, sealedTotpSecret: string, totpStep: number, recoveryHashes: readonly string[], now: number, generation?: string }): boolean {
    return this.transaction(() => {
      if (input.generation !== undefined && this.firstInstall !== input.generation) return false
      const made = this.db.prepare('INSERT OR IGNORE INTO owner VALUES (1, ?, ?, ?, ?)')
        .run(input.passwordHash, input.sealedTotpSecret, input.totpStep, input.now)
      if (Number(made.changes) === 0) return false
      this.db.exec('DELETE FROM devices; DELETE FROM failed_tries; DELETE FROM first_install;')
      this.replaceRecoveryRows(input.recoveryHashes)
      return true
    })
  }

  /** Forget the owner and every device. Only the server's own command line does this. */
  reset(): void {
    this.transaction(() => {
      this.db.exec('DELETE FROM owner; DELETE FROM recovery_codes; DELETE FROM devices; DELETE FROM failed_tries; DELETE FROM first_install;')
    })
  }

  setPasswordHash(hash: string): void {
    this.db.prepare('UPDATE owner SET password_hash = ? WHERE id = 1').run(hash)
  }

  setTotpSecret(sealed: string, step: number): void {
    this.db.prepare('UPDATE owner SET sealed_totp_secret = ?, last_totp_step = ? WHERE id = 1').run(sealed, step)
  }

  /** Use up a time step. Returns false when it, or a later one, was used before. */
  takeTotpStep(step: number): boolean {
    return Number(this.db.prepare('UPDATE owner SET last_totp_step = ? WHERE id = 1 AND last_totp_step < ?').run(step, step).changes) > 0
  }

  /** Use up a recovery code. Returns false when it is unknown or was used before. */
  takeRecoveryCode(hash: string): boolean {
    return Number(this.db.prepare('DELETE FROM recovery_codes WHERE hash = ?').run(hash).changes) > 0
  }

  recoveryCodesLeft(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM recovery_codes').get() as { n: number }).n)
  }

  private replaceRecoveryRows(hashes: readonly string[]): void {
    this.db.exec('DELETE FROM recovery_codes')
    const insert = this.db.prepare('INSERT INTO recovery_codes VALUES (?)')
    for (const hash of hashes) insert.run(hash)
  }

  replaceRecoveryCodes(hashes: readonly string[]): void {
    this.transaction(() => { this.replaceRecoveryRows(hashes) })
  }

  addDevice(device: DeviceRecord, keyHash: string): void {
    this.db.prepare('INSERT INTO devices VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(device.id, keyHash, device.name, device.userAgent, device.createdAt, device.lastSeenAt, device.lastIp)
  }

  deviceByKeyHash(keyHash: string): DeviceRecord | undefined {
    return this.db.prepare(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE key_hash = ?`).get(keyHash) as DeviceRecord | undefined
  }

  listDevices(): DeviceRecord[] {
    return this.db.prepare(`SELECT ${DEVICE_COLUMNS} FROM devices ORDER BY last_seen_at DESC`).all() as unknown as DeviceRecord[]
  }

  hasDevice(id: string, since: number): boolean {
    return this.db.prepare('SELECT 1 FROM devices WHERE id = ? AND last_seen_at >= ?').get(id, since) !== undefined
  }

  touchDevice(id: string, now: number, ip: string): void {
    this.db.prepare('UPDATE devices SET last_seen_at = ?, last_ip = ? WHERE id = ?').run(now, ip, id)
  }

  renameDevice(id: string, name: string): boolean {
    return Number(this.db.prepare('UPDATE devices SET name = ? WHERE id = ?').run(name, id).changes) > 0
  }

  removeDevice(id: string): boolean {
    return Number(this.db.prepare('DELETE FROM devices WHERE id = ?').run(id).changes) > 0
  }

  /** Milliseconds until another try is allowed, or 0. */
  waitFor(bucket: string, limit: number, now: number): number {
    const row = this.db.prepare('SELECT count, resets_at AS resetsAt FROM failed_tries WHERE bucket = ?')
      .get(bucket) as { count: number, resetsAt: number } | undefined
    return row !== undefined && row.count >= limit && row.resetsAt > now ? row.resetsAt - now : 0
  }

  noteFailure(bucket: string, windowMs: number, now: number): void {
    this.db.prepare('DELETE FROM failed_tries WHERE resets_at <= ?').run(now)
    this.db.prepare(`
      INSERT INTO failed_tries VALUES (?, 1, ?)
      ON CONFLICT (bucket) DO UPDATE SET count = count + 1
    `).run(bucket, now + windowMs)
  }

  clearFailures(bucket: string): void {
    this.db.prepare('DELETE FROM failed_tries WHERE bucket = ?').run(bucket)
  }
}

function createNew(path: string): boolean {
  try { closeSync(openSync(path, 'wx', 0o600)); return true } catch { return false }
}

/**
 * AES-256-GCM encrypted credentials vault with `.env` fallback and secret redaction.
 * @module @nyx-os/kernel/vault
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, scryptSync } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

interface VaultEnvelope {
  readonly version: 1
  readonly iv: string
  readonly tag: string
  readonly ciphertext: string
}

/** Parse simple KEY=VALUE lines from an optional `.env` file. */
export function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let val = line.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && val.length > 0) {
      out[key] = val
    }
  }
  return out
}

export type SecretSourceKind = 'vault' | 'env-file' | 'process-env' | 'missing'

export interface SecretStatusEntry {
  readonly key: string
  readonly configured: boolean
  readonly source: SecretSourceKind
}

/** The key that a vault gets from `NYX_MASTER_KEY`. */
export const vaultKeyFrom = (masterKey: string): Buffer => scryptSync(masterKey.trim(), 'nyx-os-vault-v1', 32)

/** Read a vault with the first key that opens it. It throws when none does. */
export function openVault(path: string, keys: readonly Buffer[]): Record<string, unknown> {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as VaultEnvelope
  let problem: unknown = new Error('There is no key for this vault.')
  for (const key of keys) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(raw.iv, 'base64'))
      decipher.setAuthTag(Buffer.from(raw.tag, 'base64'))
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(raw.ciphertext, 'base64')), decipher.final()]).toString('utf8')) as Record<string, unknown>
    } catch (error) {
      problem = error
    }
  }
  throw problem
}

/**
 * Encrypted local secret store backed by AES-256-GCM.
 * Resolution priority: encrypted vault -> `.env` file -> `process.env`.
 */
export class CredentialsVault {
  /** Where Nyx keeps everything of hers. */
  readonly homeDir: string
  private readonly vaultPath: string
  private readonly keyPath: string
  private readonly envValues: Record<string, string>
  private readonly processEnv: NodeJS.ProcessEnv
  private readonly masterKey: Buffer
  private readonly otherKeys: readonly Buffer[]
  private readonly secrets = new Map<string, string>()

  constructor(options: {
    readonly homeDir?: string
    readonly envFilePath?: string
    readonly masterKey?: string
    readonly env?: NodeJS.ProcessEnv
  } = {}) {
    this.processEnv = options.env ?? process.env
    this.homeDir = options.homeDir ?? this.processEnv.NYX_HOME ?? process.cwd()
    this.vaultPath = join(this.homeDir, 'vault.enc.json')
    this.keyPath = join(this.homeDir, '.master.key')
    this.masterKey = this.loadOrCreateMasterKey(options.masterKey ?? this.processEnv.NYX_MASTER_KEY)
    this.otherKeys = this.readOtherKeys()
    const envPath = options.envFilePath ?? join(this.homeDir, '.env')
    this.envValues = existsSync(envPath)
      ? parseEnvFile(readFileSync(envPath, 'utf8'))
      : {}
    this.loadVault()
  }

  private loadOrCreateMasterKey(explicit: string | undefined): Buffer {
    if (explicit !== undefined && explicit.trim().length > 0) {
      return vaultKeyFrom(explicit)
    }
    if (existsSync(this.keyPath)) {
      const hex = readFileSync(this.keyPath, 'utf8').trim()
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        return Buffer.from(hex, 'hex')
      }
    }
    const generated = randomBytes(32)
    mkdirSync(dirname(this.keyPath), { recursive: true, mode: 0o700 })
    writeFileSync(this.keyPath, generated.toString('hex'), { mode: 0o600 })
    chmodSync(this.keyPath, 0o600)
    return generated
  }

  private loadVault(): void {
    if (!existsSync(this.vaultPath)) return
    for (const [k, v] of Object.entries(openVault(this.vaultPath, [this.masterKey, ...this.otherKeys]))) {
      if (typeof v === 'string' && v.length > 0) this.secrets.set(k, v)
    }
  }

  /** After a restore, things can still be closed with the key that came with the backup, or with one from before. New things get the usual key. */
  private readOtherKeys(): Buffer[] {
    return [this.keyPath, join(this.homeDir, '.old-keys')].flatMap(path => existsSync(path) ? readFileSync(path, 'utf8').split('\n') : [])
      .map(line => line.trim()).filter(line => /^[0-9a-f]{64}$/i.test(line)).map(line => Buffer.from(line, 'hex'))
  }

  private saveVault(): void {
    mkdirSync(dirname(this.vaultPath), { recursive: true, mode: 0o700 })
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.masterKey, iv)
    const plaintext = JSON.stringify(Object.fromEntries(this.secrets.entries()))
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    const envelope: VaultEnvelope = {
      version: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }
    writeFileSync(this.vaultPath, JSON.stringify(envelope, null, 2), { mode: 0o600 })
    chmodSync(this.vaultPath, 0o600)
  }

  /** Resolve a credential value from encrypted vault, `.env` file, or `process.env`. */
  resolve(name: string): string | undefined {
    const key = name.trim()
    if (key.length === 0) return undefined
    const fromVault = this.secrets.get(key)
    if (fromVault !== undefined && fromVault.length > 0) return fromVault
    const fromEnvFile = this.envValues[key]
    if (fromEnvFile !== undefined && fromEnvFile.length > 0) return fromEnvFile
    const fromProcess = this.processEnv[key]
    if (fromProcess !== undefined && fromProcess.length > 0) return fromProcess
    return undefined
  }

  /**
   * A key for a tool that she made or a plugin that she added. What opens Nyx herself, the owner's accounts and their
   * computers never goes there, and neither does a setting that is no key.
   */
  resolveForTool(name: string): string | undefined {
    const key = name.trim()
    if (/^(?:NYX|SOVEREIGN|ACCOUNT|LOGIN)_/i.test(key)) return undefined
    return this.secrets.has(key) || /KEY|TOKEN|SECRET|PASS|AUTH|BEARER|LOGIN|CREDENTIAL/i.test(key) ? this.resolve(key) : undefined
  }

  /** Persist a secret encrypted at rest inside `vault.enc.json`. */
  setSecret(name: string, value: string): void {
    const key = name.trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid secret identifier "${name}".`)
    }
    if (value.length === 0) {
      throw new Error(`Secret value for "${key}" must not be empty.`)
    }
    this.secrets.set(key, value)
    this.saveVault()
  }

  /** Remove a secret from the encrypted vault (does not mutate process.env). */
  deleteSecret(name: string): boolean {
    const removed = this.secrets.delete(name.trim())
    if (removed) this.saveVault()
    return removed
  }

  private sealingKey(purpose: string, key: Buffer = this.masterKey): Buffer {
    return Buffer.from(hkdfSync('sha256', key, 'nyx-seal-v1', purpose, 32))
  }

  /** Encrypt a value that another store keeps. It opens only with this vault's key and the same purpose. */
  seal(value: string, purpose: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.sealingKey(purpose), iv)
    const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')
  }

  /** Open a value from `seal`. Returns `undefined` when the key or the purpose is another one. */
  unseal(sealed: string, purpose: string): string | undefined {
    const raw = Buffer.from(sealed, 'base64url')
    if (raw.length < 28) return undefined
    for (const key of [this.masterKey, ...this.otherKeys]) {
      try {
        const decipher = createDecipheriv('aes-256-gcm', this.sealingKey(purpose, key), raw.subarray(0, 12))
        decipher.setAuthTag(raw.subarray(12, 28))
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
      } catch { /* Maybe another key opens it. */ }
    }
    return undefined
  }

  /** Check whether a secret is resolvable from any backing source. */
  has(name: string): boolean {
    return this.resolve(name) !== undefined
  }

  /** List secret keys stored in the encrypted vault (names only, never values). */
  listVaultKeys(): string[] {
    return [...this.secrets.keys()].sort()
  }

  /** Report whether each key is configured and which source satisfies it, without exposing plaintext values. */
  listSecretStatus(keys: readonly string[]): SecretStatusEntry[] {
    return keys.map((rawKey) => {
      const key = rawKey.trim()
      if (key.length === 0) {
        return { key, configured: false, source: 'missing' as const }
      }
      const fromVault = this.secrets.get(key)
      if (fromVault !== undefined && fromVault.length > 0) {
        return { key, configured: true, source: 'vault' as const }
      }
      const fromEnvFile = this.envValues[key]
      if (fromEnvFile !== undefined && fromEnvFile.length > 0) {
        return { key, configured: true, source: 'env-file' as const }
      }
      const fromProcess = this.processEnv[key]
      if (fromProcess !== undefined && fromProcess.length > 0) {
        return { key, configured: true, source: 'process-env' as const }
      }
      return { key, configured: false, source: 'missing' as const }
    })
  }

  /** Scrub any resolvable secret values (`>= 8` chars) and vault master keys from text before logging or returning to a model. */
  redact(text: string): string {
    if (text.length < 8) return text
    let sanitized = text
    const candidates = new Set<string>()
    for (const keyBuf of [this.masterKey, ...this.otherKeys]) {
      const hex = keyBuf.toString('hex')
      if (hex.length >= 8) candidates.add(hex)
      const b64 = keyBuf.toString('base64')
      if (b64.length >= 8) candidates.add(b64)
    }
    for (const v of this.secrets.values()) {
      if (v.length >= 8) candidates.add(v)
    }
    for (const v of Object.values(this.envValues)) {
      if (v.length >= 8) candidates.add(v)
    }
    for (const [k, v] of Object.entries(this.processEnv)) {
      if (v !== undefined && v.length >= 8 && /(KEY|TOKEN|SECRET|PASSWORD|PASS|AUTH|BEARER)/i.test(k)) {
        candidates.add(v)
      }
    }
    for (const secret of [...candidates].sort((a, b) => b.length - a.length)) {
      if (sanitized.includes(secret)) {
        sanitized = sanitized.replaceAll(secret, '[REDACTED]')
      }
    }
    return sanitized
  }
}

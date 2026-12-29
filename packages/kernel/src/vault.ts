/**
 * AES-256-GCM encrypted credentials vault with `.env` fallback and secret redaction.
 * @module @nyx-os/kernel/vault
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, scryptSync } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

interface VaultEnvelope {
  readonly version: 1 | 2 | 3
  readonly salt?: string
  readonly iv: string
  readonly tag: string
  readonly ciphertext: string
}

/** Public summary of Nyx's symmetric, post-quantum-resistant vault encryption parameters. */
export const VAULT_CRYPTO_INFO = {
  version: 3,
  cipher: 'AES-256-GCM',
  perWriteKdf: 'HKDF-SHA512',
  passphraseKdf: 'scrypt (N=131072, 128 MiB)',
  postQuantumSymmetricBits: 128,
} as const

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

const VAULT_CONTEXT = Buffer.from('nyx-vault-v2')
const VAULT_V3_CONTEXT = Buffer.from('nyx-vault-v3')

/** Derive a fresh one-time 256-bit AES key per vault write using HKDF-SHA512 to eliminate GCM nonce-reuse bounds. */
function deriveWriteKey(masterKey: Buffer, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha512', masterKey, salt, VAULT_V3_CONTEXT, 32))
}

/** The unsalted call is exclusively for opening records from installations before v2. */
export function vaultKeyFrom(masterKey: string, salt?: Buffer): Buffer {
  if (salt === undefined) return scryptSync(masterKey.trim(), 'nyx-os-vault-v1', 32)
  if (salt.length !== 16) throw new Error('Invalid vault salt. Restore the original .master.salt from backup.')
  return scryptSync(masterKey.trim(), salt, 32, { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 ** 2 })
}

/** Read a vault (v1, v2, or v3) with the first key that opens it. It throws when none does. */
export function openVault(path: string, keys: readonly Buffer[]): Record<string, unknown> {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as VaultEnvelope
  const iv = Buffer.from(raw.iv, 'base64')
  const tag = Buffer.from(raw.tag, 'base64')
  const salt = raw.version === 3 ? Buffer.from(raw.salt ?? '', 'base64') : undefined
  if (
    (raw.version !== 1 && raw.version !== 2 && raw.version !== 3)
    || iv.length !== 12
    || tag.length !== 16
    || (raw.version === 3 && (salt === undefined || salt.length !== 32))
  ) {
    throw new Error('Invalid vault envelope.')
  }
  let problem: unknown = new Error('There is no key for this vault.')
  for (const key of keys) {
    try {
      const dataKey = raw.version === 3 && salt !== undefined ? deriveWriteKey(key, salt) : key
      const decipher = createDecipheriv('aes-256-gcm', dataKey, iv, { authTagLength: 16 })
      if (raw.version === 2) decipher.setAAD(VAULT_CONTEXT)
      else if (raw.version === 3 && salt !== undefined) decipher.setAAD(Buffer.concat([VAULT_V3_CONTEXT, salt]))
      decipher.setAuthTag(tag)
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(raw.ciphertext, 'base64')), decipher.final()]).toString('utf8')) as Record<string, unknown>
    } catch (error) {
      problem = error
    }
  }
  throw problem
}

/**
 * Encrypted local secret store backed by AES-256-GCM with per-write HKDF-SHA512 subkeys (v3).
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
    const explicit = (options.masterKey ?? this.processEnv.NYX_MASTER_KEY)?.trim()
    this.masterKey = this.loadOrCreateMasterKey(explicit)
    this.otherKeys = [...this.readOtherKeys(), ...(explicit ? [vaultKeyFrom(explicit)] : [])].filter(key => !key.equals(this.masterKey))
    const envPath = options.envFilePath ?? join(this.homeDir, '.env')
    this.envValues = existsSync(envPath)
      ? parseEnvFile(readFileSync(envPath, 'utf8'))
      : {}
    this.loadVault()
  }

  private loadOrCreateMasterKey(explicit: string | undefined): Buffer {
    if (explicit !== undefined && explicit.trim().length > 0) {
      const path = join(this.homeDir, '.master.salt')
      if (!existsSync(path)) {
        mkdirSync(this.homeDir, { recursive: true, mode: 0o700 })
        writeFileSync(path, randomBytes(16), { mode: 0o600, flag: 'wx', flush: true })
      }
      return vaultKeyFrom(explicit, readFileSync(path))
    }
    if (existsSync(this.keyPath)) {
      const hex = readFileSync(this.keyPath, 'utf8').trim()
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        return Buffer.from(hex, 'hex')
      }
      throw new Error('Invalid .master.key. Restore the original key before starting Nyx.')
    }
    if (existsSync(this.vaultPath) && !existsSync(join(this.homeDir, '.old-keys'))) throw new Error('Missing vault key. Restore .master.key or set NYX_MASTER_KEY.')
    const generated = randomBytes(32)
    mkdirSync(dirname(this.keyPath), { recursive: true, mode: 0o700 })
    writeFileSync(this.keyPath, generated.toString('hex'), { mode: 0o600, flag: 'wx', flush: true })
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

  private saveVault(next: ReadonlyMap<string, string>): void {
    mkdirSync(dirname(this.vaultPath), { recursive: true, mode: 0o700 })
    const salt = randomBytes(32)
    const iv = randomBytes(12)
    const writeKey = deriveWriteKey(this.masterKey, salt)
    const cipher = createCipheriv('aes-256-gcm', writeKey, iv)
    cipher.setAAD(Buffer.concat([VAULT_V3_CONTEXT, salt]))
    const plaintext = JSON.stringify(Object.fromEntries(next))
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    const envelope: VaultEnvelope = {
      version: 3,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }
    const pending = this.vaultPath + '.' + randomBytes(12).toString('hex') + '.tmp'
    try {
      writeFileSync(pending, JSON.stringify(envelope), { mode: 0o600, flag: 'wx', flush: true })
      renameSync(pending, this.vaultPath)
    } finally {
      rmSync(pending, { force: true })
    }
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
  resolveForTool(name: string, plugin?: string, legacy = false): string | undefined {
    if (!plugin) return undefined
    const key = name.trim()
    const scope = plugin.toUpperCase().replace(/[^A-Z0-9_]/g, '_')
    if (!scope || scope.includes('__')) return undefined
    if (key.startsWith(`PLUGIN_${scope}__`) || key === `PLUGIN_${scope}_TOKEN`) return this.resolve(key)
    // Old owner-created configurations can still refer to a saved custom key. Never inherit
    // environment variables, another plugin's key, model API keys, personal vault records, or channel credentials.
    if (!legacy || /^(?:PLUGIN|NYX|SOVEREIGN|ACCOUNT|LOGIN|CARD|PROFILE|VAULT|CODING|VAPID|TELEGRAM|SLACK|WHATSAPP|FEISHU|DISCORD|QQ|TWILIO|GOOGLE|GITHUB|X)_|(?:^|_)API_KEY$/i.test(key)) return undefined
    return this.secrets.get(key)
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
    this.saveVault(new Map(this.secrets).set(key, value))
    this.secrets.set(key, value)
  }

  /** Remove a secret from the encrypted vault (does not mutate process.env). */
  deleteSecret(name: string): boolean {
    const next = new Map(this.secrets)
    if (!next.delete(name.trim())) return false
    this.saveVault(next)
    return this.secrets.delete(name.trim())
  }

  private static sealingKey(purpose: string, key: Buffer): Buffer {
    return Buffer.from(hkdfSync('sha256', key, 'nyx-seal-v1', purpose, 32))
  }

  /** Encrypt a value that another store keeps. It opens only with this vault's key and the same purpose. */
  seal(value: string, purpose: string): string {
    return this.sealBytes(Buffer.from(value, 'utf8'), purpose).toString('base64url')
  }

  /** The same authenticated envelope without base64 expansion for binary stores. */
  sealBytes(value: Buffer, purpose: string): Buffer {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', CredentialsVault.sealingKey(purpose, this.masterKey), iv)
    const body = Buffer.concat([cipher.update(value), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), body])
  }

  /** Open a value from `seal`. Returns `undefined` when the key or the purpose is another one. */
  unseal(sealed: string, purpose: string): string | undefined {
    return CredentialsVault.unsealWith(sealed, purpose, [this.masterKey, ...this.otherKeys])
  }

  /** Verify portable backup fields without creating a vault or writing a key into either home. */
  static unsealWith(sealed: string, purpose: string, keys: readonly Buffer[]): string | undefined {
    const raw = Buffer.from(sealed, 'base64url')
    if (raw.toString('base64url') !== sealed) return undefined
    return CredentialsVault.openBytes(raw, purpose, keys)?.toString('utf8')
  }

  unsealBytes(raw: Buffer, purpose: string): Buffer | undefined {
    return CredentialsVault.openBytes(raw, purpose, [this.masterKey, ...this.otherKeys])
  }

  private static openBytes(raw: Buffer, purpose: string, keys: readonly Buffer[]): Buffer | undefined {
    if (raw.length < 28) return undefined
    for (const key of keys) {
      try {
        const decipher = createDecipheriv('aes-256-gcm', CredentialsVault.sealingKey(purpose, key), raw.subarray(0, 12))
        decipher.setAuthTag(raw.subarray(12, 28))
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()])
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

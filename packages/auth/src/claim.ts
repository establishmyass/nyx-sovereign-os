/**
 * The only copy of a first sign-in link is printed by the terminal. Its verifier lives in a private tmpfs
 * of the app container. An auth database by itself (including a backup) cannot verify any link.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseDomain, safeEqualString } from '@nyx-os/kernel'
import type { AuthStore } from './store.ts'
import { hashToken } from './totp.ts'

const TEN_MINUTES = 600_000
export interface Claim {
  readonly generation: string
  readonly origin: string
  readonly expiresAt: number
  readonly digest: string
}

/** Ownership has already invalidated every generation in SQLite. Cleanup must not lose the recovery codes. */
export function discardLink(directory: string | undefined): void {
  if (!directory) return
  try { unlinkSync(join(directory, 'current')) } catch { /* Absent or read-only tmpfs. */ }
}

export function issueLink(store: AuthStore, directory: string, origin: string, now: number): string | undefined {
  const domain = parseDomain(origin)
  if (domain === undefined || origin !== `https://${domain}` || store.firstInstall === undefined) return undefined
  const token = randomBytes(32).toString('base64url')
  const generation = randomUUID()
  const grant: Claim = { generation, origin, expiresAt: now + TEN_MINUTES, digest: hashToken(token) }
  const pending = join(directory, generation)
  writeFileSync(pending, JSON.stringify(grant), { flag: 'wx', mode: 0o600 })
  // A race or a crash here can invalidate a link, never bring an earlier one back.
  renameSync(pending, join(directory, 'current'))
  if (!store.renewLink(generation)) return undefined
  return `${origin}/#claim=${token}`
}

export function verifyLink(store: AuthStore, directory: string | undefined, origin: string, token: string, now: number): Claim | undefined {
  if (!directory || !/^[\w-]{43}$/.test(token)) return undefined
  try {
    const grant = JSON.parse(readFileSync(join(directory, 'current'), 'utf8')) as Claim
    if (!grant.generation || grant.generation !== store.firstInstall || grant.origin !== origin ||
      !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now || grant.expiresAt > now + TEN_MINUTES ||
      !safeEqualString(grant.digest, hashToken(token))) return undefined
    return grant
  } catch { return undefined }
}

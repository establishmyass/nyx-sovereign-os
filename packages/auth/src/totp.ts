/**
 * Authenticator app codes (RFC 6238: SHA-1, 6 digits, 30 seconds) and recovery codes.
 * @module @nyx-os/auth/totp
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
export const TOTP_STEP_SECONDS = 30

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += BASE32[(value >>> bits) & 31]
    }
    value &= (1 << bits) - 1
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out
}

export function base32Decode(text: string): Buffer {
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const char of text.toUpperCase().replace(/[\s=-]/g, '')) {
    const digit = BASE32.indexOf(char)
    if (digit < 0) throw new Error('Not a base32 value.')
    value = (value << 5) | digit
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out.push((value >>> bits) & 255)
      value &= (1 << bits) - 1
    }
  }
  return Buffer.from(out)
}

export function createTotpSecret(): string {
  return base32Encode(randomBytes(20))
}

export function totpStep(now: number = Date.now()): number {
  return Math.floor(now / 1000 / TOTP_STEP_SECONDS)
}

export function totpCode(secret: string, step: number): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', base32Decode(secret)).update(counter).digest()
  const offset = (mac[19] ?? 0) & 15
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

/**
 * Find the time step that a code belongs to, one step early or late included, because phone clocks drift.
 * The caller must refuse a step that it has accepted before.
 */
export function matchTotpStep(secret: string, code: string, now: number = Date.now()): number | undefined {
  const digits = code.replace(/\s/g, '')
  if (!/^\d{6}$/.test(digits)) return undefined
  const current = totpStep(now)
  const supplied = Buffer.from(digits)
  let match: number | undefined
  // Compare every window, keeping the current step first if two codes happen to coincide.
  for (const step of [current, current - 1, current + 1]) {
    if (step < 0) continue
    const same = timingSafeEqual(Buffer.from(totpCode(secret, step)), supplied)
    if (same && match === undefined) match = step
  }
  return match
}

export function totpUri(secret: string, account: string): string {
  // SHA-1, six digits and 30 seconds are what every app takes without being told. Leaving them out keeps the QR code small.
  const query = new URLSearchParams({ secret, issuer: 'Nyx' })
  return `otpauth://totp/Nyx:${encodeURIComponent(account)}?${query.toString()}`
}

/** Sixteen characters, 80 random bits, such as `K7QM-2XPA-9TRW-HC4E`. */
export function createRecoveryCode(): string {
  return base32Encode(randomBytes(10)).replace(/(.{4})(?=.)/g, '$1-')
}

export function looksLikeRecoveryCode(code: string): boolean {
  return /^[A-Z2-7]{16}$/.test(normalizeRecoveryCode(code))
}

function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, '')
}

/** A plain hash is enough for values with this many random bits. */
export function hashToken(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function hashRecoveryCode(code: string): string {
  return hashToken(`recovery:${normalizeRecoveryCode(code)}`)
}

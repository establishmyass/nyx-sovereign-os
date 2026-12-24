/**
 * Slow password hashing with scrypt.
 * @module @nyx-os/auth/password
 */

import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

/** 128 MB of memory per try, which makes guessing on graphics cards slow. */
export const DEFAULT_SCRYPT_COST = 2 ** 17
export const MIN_PASSWORD_LENGTH = 10
const MAX_PASSWORD_LENGTH = 512

function derive(password: string, salt: Buffer, cost: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, 32, { N: cost, r: 8, p: 1, maxmem: 256 * cost * 8 }, (error, key) => {
      if (error !== null) reject(error)
      else resolve(key)
    })
  })
}

/** The hash holds its own cost and salt, so the cost can be raised later. */
export async function hashPassword(password: string, cost: number = DEFAULT_SCRYPT_COST): Promise<string> {
  const salt = randomBytes(16)
  const key = await derive(password, salt, cost)
  return ['scrypt', cost, salt.toString('base64url'), key.toString('base64url')].join('$')
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, cost, salt, key] = stored.split('$')
  if (scheme !== 'scrypt' || !cost || !salt || !key || password.length > MAX_PASSWORD_LENGTH) return false
  const expected = Buffer.from(key, 'base64url')
  const actual = await derive(password, Buffer.from(salt, 'base64url'), Number(cost))
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/** What is wrong with a new password, or `undefined` when it is fine. */
export function describePasswordProblem(password: string): string | undefined {
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`
  if (password.length > MAX_PASSWORD_LENGTH) return `Use at most ${MAX_PASSWORD_LENGTH} characters.`
  if (new Set(password).size < 5) return 'Use more different characters.'
  if (/^(?:password|qwerty|letmein|nyx|admin|welcome|iloveyou|1234567890|abcdefghij)[\d!.]*$/i.test(password)) {
    return 'That one is easy to guess. A few random words work well.'
  }
  return undefined
}

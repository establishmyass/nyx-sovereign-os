/** Identify the original request even after attachments are released or a task is edited. */
import { createHash } from 'node:crypto'

export const RECEIPT_CONFLICT = 'This request ID was already used. Check the original message or task before sending again.'

/** Keep array order (especially attachments), ignore object key order. Never log or return the digest. */
export function requestDigest(input: object): string {
  const json = JSON.stringify(input, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
  return createHash('sha256').update(json).digest('hex')
}

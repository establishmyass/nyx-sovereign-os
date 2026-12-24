/**
 * Dates and times as the owner reads them on their own clock.
 * @module @nyx-os/agent/owner-time
 */

export function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value === '') return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return true
  } catch {
    return false
  }
}

/** Such as `Thu, Dec 24, 2026, 7:05 AM`. */
export function ownerTime(at: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(at)
}

/** How far the clock in a time zone is ahead of UTC at a moment. */
function offsetAt(at: number, timeZone: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(at).map(part => [part.type, Number(part.value)]))
  return Date.UTC(parts.year ?? 0, (parts.month ?? 1) - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(at / 1000) * 1000
}

/**
 * Read a date and time that names no time zone, such as `2026-12-25T09:00`, as the owner's clock shows it.
 * A time that says its own zone, such as `2026-12-25T09:00Z`, keeps it.
 */
export function readOwnerTime(value: string, timeZone: string): number | undefined {
  const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim())
  if (local === null) {
    const at = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value.trim()) ? Date.parse(value) : Number.NaN
    return Number.isNaN(at) ? undefined : at
  }
  const [year = 0, month = 1, day = 1, hour = 0, minute = 0, second = 0] = local.slice(1).map(part => Number(part ?? 0))
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second)
  if (new Date(asUtc).getUTCDate() !== day || hour > 23 || minute > 59) return undefined
  // The second look corrects days on which the clock changes.
  const guess = asUtc - offsetAt(asUtc, timeZone)
  return asUtc - offsetAt(guess, timeZone)
}

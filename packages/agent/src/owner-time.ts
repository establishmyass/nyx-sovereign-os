/**
 * Dates and times as the owner reads them on their own clock.
 * @module @nyx-os/agent/owner-time
 */

/** Each clock is made once. A long conversation shows a time with every message, and a new clock takes much memory. */
const clocks = new Map<string, Intl.DateTimeFormat>()
function clock(language: 'en-US' | 'en-CA', options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = language + JSON.stringify(options)
  const known = clocks.get(key) ?? new Intl.DateTimeFormat(language, options)
  clocks.set(key, known)
  return known
}

export function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value === '') return false
  try {
    clock('en-US', { timeZone: value })
    return true
  } catch {
    return false
  }
}

/** Such as `Thu, Dec 24, 2026, 7:05 AM`. */
export function ownerTime(at: number, timeZone: string): string {
  return clock('en-US', {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(at)
}

/** Models often name the wrong weekday for a date, so they get the next ones to read. */
export function nextDays(at: number, timeZone: string, count: number = 8): string {
  const today = Date.parse(`${clock('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)}T12:00Z`)
  const day = (ahead: number, options: Intl.DateTimeFormatOptions): string => clock('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', ...options }).format(today + ahead * 86_400_000)
  return `Today is ${day(0, { year: 'numeric' })}. The next days: ${Array.from({ length: count }, (_, index) => day(index + 1, {}).replace(',', '')).join(', ')}.`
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

/** The minutes since midnight of a time that somebody types, such as `21:40` or `9:40 PM`. `'half'` when it could be morning or evening. */
export function readClock(words: string): number | 'half' | undefined {
  const [, hours = '', minutes = '', half] = /^(\d{1,2})[:.h](\d{2})\s*(?:([ap])\.?\s?m\.?)?$/i.exec(words.trim()) ?? []
  const hour = Number(hours)
  if (hours === '' || Number(minutes) > 59 || hour > 23 || (half !== undefined && (hour < 1 || hour > 12))) return undefined
  if (half === undefined && hour >= 1 && hour <= 12 && !hours.startsWith('0')) return 'half'
  return (half === undefined ? hour : hour % 12 + (half.toLowerCase() === 'p' ? 12 : 0)) * 60 + Number(minutes)
}

/** A time zone in which a clock shows this many minutes since midnight now. It knows no city, so the app corrects it later. */
export function zoneOfClock(minutes: number, now: number): string {
  let ahead = Math.round((minutes - Math.floor(now / 60_000) % 1440) / 15) * 15
  // The same clock can stand on two days. The places with more people win.
  while (ahead <= -615) ahead += 1440
  while (ahead > 825) ahead -= 1440
  const found = ahead % 60 === 0 ? undefined : Intl.supportedValuesOf('timeZone').find(zone => offsetAt(now, zone) === ahead * 60_000)
  if (found !== undefined) return found
  const hours = Math.round(ahead / 60)
  return hours === 0 ? 'UTC' : `Etc/GMT${hours > 0 ? '-' : '+'}${Math.abs(hours)}`
}

/** Whether a time zone is only the difference to UTC, without a place. */
export const isBareZone = (timeZone: string): boolean => /^(?:Etc\/|UTC$)/.test(timeZone)

/** The time zone in words. `Etc/GMT+6` means six hours *behind*, which nobody expects. */
export const zoneName = (timeZone: string): string => timeZone.replace(/^Etc\/GMT([+-])(\d+)$/, (_, sign: string, hours: string) => `UTC${sign === '+' ? '-' : '+'}${hours}`)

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

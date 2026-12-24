import { describe, expect, it } from 'vitest'
import { isTimeZone, ownerTime, readOwnerTime } from '../src/owner-time.ts'

describe('the owner\'s clock', () => {
  it('shows a moment in their time zone', () => {
    expect(ownerTime(Date.UTC(2026, 11, 24, 7, 5), 'America/Chicago')).toBe('Thu, Dec 24, 2026, 1:05 AM')
    expect(isTimeZone('America/Chicago')).toBe(true)
    expect(isTimeZone('Mars/Base')).toBe(false)
    expect(isTimeZone('')).toBe(false)
  })

  it('reads a time without a zone as theirs, also when the clock changes', () => {
    const read = (value: string, zone = 'America/Chicago'): string | undefined => {
      const at = readOwnerTime(value, zone)
      return at === undefined ? undefined : new Date(at).toISOString()
    }
    expect(read('2026-12-25T09:00')).toBe('2026-12-25T15:00:00.000Z')
    expect(read('2026-07-01 09:00')).toBe('2026-07-01T14:00:00.000Z')
    // The night on which summer time starts, just before and after.
    expect(read('2027-03-14T01:30')).toBe('2027-03-14T07:30:00.000Z')
    expect(read('2027-03-14T03:30')).toBe('2027-03-14T08:30:00.000Z')
    expect(read('2026-12-25T09:00Z')).toBe('2026-12-25T09:00:00.000Z')
    expect(read('2026-12-25T09:00', 'Asia/Kolkata')).toBe('2026-12-25T03:30:00.000Z')
    for (const value of ['tomorrow', '2026-02-30T09:00', '2026-12-25', '2026-12-25T25:00', '']) expect(read(value), value).toBeUndefined()
  })
})

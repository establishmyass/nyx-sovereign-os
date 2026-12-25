import { describe, expect, it } from 'vitest'
import { isBareZone, isTimeZone, ownerTime, readClock, readOwnerTime, zoneName, zoneOfClock } from '../src/owner-time.ts'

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

  it('finds the time zone from what the owner\'s clock shows', () => {
    expect(['21:40', '9:40 PM', '9.40pm', '9:40 p.m.', '12:05 AM', '12:05 pm', '09:40', '0:15'].map(readClock)).toEqual([1300, 1300, 1300, 1300, 5, 725, 580, 15])
    for (const words of ['9:40', '12:00']) expect(readClock(words), words).toBe('half')
    for (const words of ['', '9 PM', '25:00', '13:10 PM', '9:75', 'late']) expect(readClock(words), words).toBeUndefined()
    // 5:27 in the morning in London, and a clock that is two minutes off.
    const now = Date.UTC(2026, 11, 25, 5, 27)
    const zoneAt = (words: string): string => zoneOfClock(readClock(words) as number, now)
    expect(zoneAt('11:25 PM')).toBe('Etc/GMT+6')
    expect(ownerTime(now, zoneAt('11:25 PM'))).toBe(ownerTime(now, 'America/Chicago'))
    for (const [words, zone] of [['7:27 PM', 'Pacific/Honolulu'], ['6:29 PM', 'Pacific/Auckland'], ['5:27 PM', 'Pacific/Fiji'], ['10:57 AM', 'Asia/Kolkata'], ['11:12 AM', 'Asia/Kathmandu'], ['05:28', 'UTC'], ['12:27 PM', 'Asia/Ho_Chi_Minh']] as const) expect(ownerTime(now, zoneAt(words)), words).toBe(ownerTime(now, zone))
    expect(zoneName('Etc/GMT+6')).toBe('UTC-6')
    expect(zoneName('America/Chicago')).toBe('America/Chicago')
    expect([isBareZone('Etc/GMT+6'), isBareZone('UTC'), isBareZone('America/Chicago')]).toEqual([true, true, false])
  })
})

import { describe, expect, it } from 'vitest'
import { buildEvent, readEvents, repeat } from '../src/accounts/ical.ts'

const zone = 'America/Chicago'
const calendar = (...lines: string[]): string => ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', ...lines, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
const year = [Date.parse('2026-01-01T06:00:00Z'), Date.parse('2027-01-01T06:00:00Z')] as const
const starts = (source: string, from: number = year[0], to: number = year[1]): string[] => readEvents(source, from, to, zone).map(event => new Date(event.start).toISOString().slice(0, 16))
const days = (rule: string, start: string, count: number): string[] => [...repeat(rule, Date.parse(`${start}Z`), Date.parse('2030-01-01'))].slice(0, count).map(day => new Date(day).toISOString().slice(0, 10))

describe('calendars', () => {
  it('knows the rules that calendars use', () => {
    expect(days('FREQ=WEEKLY;BYDAY=MO,WE', '2026-12-23T09:00', 4)).toEqual(['2026-12-23', '2026-12-28', '2026-12-30', '2027-01-04'])
    expect(days('FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,SU;WKST=SU', '1997-08-05T09:00', 4)).toEqual(['1997-08-05', '1997-08-17', '1997-08-19', '1997-08-31'])
    expect(days('FREQ=MONTHLY;BYDAY=-1FR', '2026-12-25T09:00', 3)).toEqual(['2026-12-25', '2027-01-29', '2027-02-26'])
    expect(days('FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', '2026-12-31T09:00', 3)).toEqual(['2026-12-31', '2027-01-29', '2027-02-26'])
    expect(days('FREQ=MONTHLY', '2027-01-31T09:00', 3)).toEqual(['2027-01-31', '2027-03-31', '2027-05-31'])
    expect(days('FREQ=MONTHLY;BYMONTHDAY=-1', '2027-01-31T09:00', 2)).toEqual(['2027-01-31', '2027-02-28'])
    expect(days('FREQ=YEARLY;BYMONTH=11;BYDAY=4TH', '2026-11-26T09:00', 2)).toEqual(['2026-11-26', '2027-11-25'])
    expect(days('FREQ=YEARLY', '2024-02-29T09:00', 2)).toEqual(['2024-02-29', '2028-02-29'])
    expect(days('FREQ=DAILY;COUNT=2', '2026-12-24T09:00', 9)).toHaveLength(2)
    expect(days('FREQ=SECONDLY', '2026-12-24T09:00', 9)).toHaveLength(1)
  })

  it('keeps nine o\'clock at nine o\'clock through summer and winter, also with Microsoft\'s names', () => {
    const rule = 'RRULE:FREQ=MONTHLY;UNTIL=20260401T140000Z'
    expect(starts(calendar('UID:a', 'DTSTART;TZID=Central Standard Time:20260201T090000', rule))).toEqual(['2026-02-01T15:00', '2026-03-01T15:00', '2026-04-01T14:00'])
    expect(starts(calendar('UID:a', 'DTSTART;TZID="Europe/Berlin":20260701T090000'))).toEqual(['2026-07-01T07:00'])
    expect(starts(calendar('UID:a', 'DTSTART:20260701T090000'))).toEqual(['2026-07-01T14:00'])
  })

  it('leaves out days that were dropped, and shows moved ones where they are now', () => {
    const source = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:x', 'SUMMARY:Class\\, room 2', 'DTSTART;TZID=America/Chicago:20260105T180000', 'DURATION:PT1H30M', 'RRULE:FREQ=WEEKLY;COUNT=4', 'EXDATE;TZID=America/Chicago:20260112T180000', 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:x', 'RECURRENCE-ID;TZID=America/Chicago:20260119T180000', 'SUMMARY:Class', 'DTSTART;TZID=America/Chicago:20260120T190000', 'DTEND;TZID=America/Chicago:20260120T200000', 'END:VEVENT', 'END:VCALENDAR'].join('\n')
    expect(starts(source)).toEqual(['2026-01-06T00:00', '2026-01-21T01:00', '2026-01-27T00:00'])
    expect(readEvents(source, ...year, zone)[0]).toMatchObject({ title: 'Class, room 2', repeats: true })
  })

  it('shows whole days as days of the owner, and nothing that was cancelled', () => {
    const [trip] = readEvents(calendar('UID:t', 'SUMMARY:Trip', 'DTSTART;VALUE=DATE:20261229', 'DTEND;VALUE=DATE:20261231'), ...year, zone)
    expect(trip).toMatchObject({ isAllDay: true, start: Date.parse('2026-12-29T06:00Z'), end: Date.parse('2026-12-31T06:00Z') })
    expect(starts(calendar('UID:t', 'STATUS:CANCELLED', 'DTSTART:20260701T090000Z'))).toEqual([])
  })

  it('writes an event that it can read again', () => {
    const start = Date.parse('2026-12-28T21:00Z')
    const { source } = buildEvent({ title: 'Răng; bác sĩ, 2', start, end: start + 3_600_000, isAllDay: false, zone, location: `${'Main St, '.repeat(12)}`, notes: 'One\nTwo', repeat: 'FREQ=WEEKLY;COUNT=2', remindBefore: 30 })
    expect(Math.max(...source.split('\r\n').map(line => Buffer.byteLength(line)))).toBeLessThanOrEqual(75)
    const events = readEvents(source, start, start + 30 * 86_400_000, 'UTC')
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ title: 'Răng; bác sĩ, 2', start, notes: 'One\nTwo' })
  })

  it('isn\'t held up by a rule that never fits', () => {
    const begun = Date.now()
    expect(days('FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30', '2026-01-01T00:00', 5)).toEqual([])
    expect(starts(calendar('UID:a', 'DTSTART:19700101T000000Z', 'RRULE:FREQ=DAILY'))).toHaveLength(365)
    expect(Date.now() - begun).toBeLessThan(2000)
  })
})

import { describe, expect, it } from 'vitest'
import { extractReadableHtml, plainText } from '@nyx-os/kernel'
import { decodeFolder } from '@nyx-os/adapters'
import { readEvents } from '../src/accounts/ical.ts'
import { decodeWords, parseMail, parseRecipients, readAddresses, readableText, showAddress } from '../src/accounts/mime.ts'

const mail = (...lines: string[]): Buffer => Buffer.from(lines.join('\r\n'))
const zone = 'America/Chicago'
const year = [Date.parse('2026-01-01T06:00:00Z'), Date.parse('2027-01-01T06:00:00Z')] as const
const starts = (source: string): string[] => readEvents(source, ...year, zone).map(event => new Date(event.start).toISOString().slice(0, 16))

/** Anybody can send her a mail or an invitation. One of them must not keep her busy for minutes, because she does nothing else meanwhile. */
describe('odd and hostile input', () => {
  const long = 300_000
  const quick = (work: () => unknown): void => {
    const start = performance.now()
    work()
    expect(performance.now() - start).toBeLessThan(1500)
  }

  it('reads hostile HTML quickly', () => {
    for (const piece of ['<', '<a', '<!--', '<script>', '<nav>', '<title>', '<a href="', '<img alt=\'', '<main>', '<a href="x">', '&#', '<p> \n', '<title><svg>', '<a b="', '<a b=">', '<!-- >']) quick(() => extractReadableHtml(piece.repeat(long / piece.length)))
    quick(() => plainText('<'.repeat(long)))
    quick(() => extractReadableHtml(`${'<'.repeat(4_000_000)}>`))
  })

  it('reads the HTML that people really write', () => {
    const read = (html: string): string => extractReadableHtml(html, 'https://a.example/').text
    expect(read('<p>İyi</p><script>document.write("<script src=x.js><\\/script>")</script><p>günler</p>')).toBe('İyi\ngünler')
    expect(read('<img alt="a > b"> <a href="/x?a>b">Go</a> 1 < 2')).toBe('[Picture: a > b] Go (https://a.example/x?a%3Eb) 1 < 2')
    expect(read('<a title="see href=foo" href="https://yes.example/">Yes</a>')).toBe('Yes (https://yes.example/)')
    expect(read('<p title="forgotten>One</p><p>Two</p>')).toContain('Two')
    expect(read("<p>it's <b class='x'>5\" wide</b></p>")).toBe('it\'s 5" wide')
  })

  it('reads hostile mail quickly', () => {
    for (const char of ['"', '(', '<', '\\"', ',', ' ', '"<', '=?', '=?a?q?', 'a:']) quick(() => readAddresses(char.repeat(long / char.length)))
    quick(() => parseMail(mail('Content-Transfer-Encoding: quoted-printable', '', `${' '.repeat(long)}x`)))
    quick(() => parseMail(mail(`Date: ${'('.repeat(long)}`, `Subject: ${'=?a?q?x?= '.repeat(long / 10)}`, `Content-Type: text/plain${';a="'.repeat(long / 4)}`, '', 'x')))
    quick(() => parseMail(Buffer.from(`${'Content-Type: message/rfc822\r\n\r\n'.repeat(20_000)}x`)))
    quick(() => expect(parseMail(mail('Content-Type: multipart/mixed; boundary=b', '', '--b\r\nContent-Type: a/b\r\n\r\n'.repeat(20_000))).attachments.length).toBeLessThan(600))
  })

  it('reads hostile calendars quickly', () => {
    const event = (...lines: string[]): string => ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:a', ...lines, 'END:VEVENT', 'END:VCALENDAR'].join('\n')
    quick(() => readEvents(event(`DTSTART${';A='.repeat(20_000)}`, `X${';A=,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,,'.repeat(50)}`), ...year, zone))
    quick(() => readEvents(event('DTSTART:00010101T000000Z', `RRULE:FREQ=YEARLY;COUNT=999999;BYDAY=${'1MO,-1SU,'.repeat(20_000)}`), ...year, zone))
    quick(() => readEvents(Array.from({ length: 300 }, () => event('DTSTART:10010101T000000Z', 'RRULE:FREQ=DAILY;COUNT=99999999')).join('\n'), ...year, zone))
    quick(() => readEvents(event('DTSTART:20260101T000000Z', 'RRULE:FREQ=MONTHLY;INTERVAL=99999999999999999999'), ...year, zone))
    expect(starts(event('DTSTART:20250101T150000Z', 'RRULE:FREQ=DAILY;COUNT=365'))).toEqual([])
    expect(starts(event('DTSTART:20250101T150000Z', 'RRULE:FREQ=DAILY;COUNT=366'))).toEqual(['2026-01-01T15:00'])
    // An old one that still goes on is there all the same.
    expect(readEvents(event('DTSTART;VALUE=DATE:19000704', 'RRULE:FREQ=YEARLY'), ...year, zone)).toHaveLength(1)
    expect(readEvents(event('DTSTART:19700105T150000Z', 'RRULE:FREQ=WEEKLY;INTERVAL=2'), ...year, zone)).toHaveLength(26)
  })

  it('shows a name that looks like an address as the name that it is', () => {
    const [found] = readAddresses('"bank@example.com, you" <x@evil.example>')
    expect(found).toEqual({ name: 'bank@example.com, you', address: 'x@evil.example' })
    if (found === undefined) return
    expect(showAddress(found)).toBe('"bank@example.com, you" <x@evil.example>')
    expect(parseRecipients(showAddress(found))).toEqual([found])
    expect(parseRecipients('"Doe, \\"J\\"" <j@example.com>, a@example.com')).toHaveLength(2)
    for (const bad of ['"open <a@example.com>', '<a@example.com> b@example.com', '<a@example.com, b@example.com>', '<a@example.com']) expect(() => parseRecipients(bad), bad).toThrow('no mail address')
  })

  it('reads headers in plain UTF-8, and letters that were cut in half', () => {
    expect(parseMail(mail('Subject: Chúc mừng', 'From: Mẹ <me@example.com>', '', 'x'))).toMatchObject({ subject: 'Chúc mừng', from: [{ name: 'Mẹ' }] })
    expect(decodeWords('=?utf-8?B?4bs=?= =?UTF-8?B?qw==?= a')).toBe('ừ a')
    expect(decodeWords('=?utf-8?Q?a_?= =?utf-8?Q?b?=')).toBe('a b')
    expect(decodeWords('=?ISO-2022-JP?B?GyRCJCIbKEI=?= =?ISO-2022-JP?B?GyRCJCIbKEI=?=')).toBe('ああ')
    expect(readAddresses('Sad :( <a@b.example>, 5" Pipe Co <c@b.example>').map(item => item.address)).toEqual(['a@b.example', 'c@b.example'])
  })

  it('reads the HTML when the plain part has only a line about it', () => {
    const both = (plain: string): Buffer => mail('Content-Type: multipart/alternative; boundary=b', '', '--b', '', plain, '--b', 'Content-Type: text/html', '', `<p>${'Your train leaves at 7:15. '.repeat(20)}</p>`, '--b--')
    expect(readableTextOf(both('Unsubscribe here'))).toMatch(/^Your train[\s\S]*Unsubscribe here$/)
    expect(readableTextOf(both('Your train leaves at 7:15. '.repeat(18)))).not.toContain('\n')
  })

  it('knows the time zones that a file explains by itself', () => {
    const own = (name: string, winter: string, summer: string, extra = ''): string => `BEGIN:VCALENDAR\nBEGIN:VTIMEZONE\nTZID:${name}\n${extra}BEGIN:STANDARD\nTZOFFSETTO:${winter}\nEND:STANDARD\nBEGIN:DAYLIGHT\nTZOFFSETTO:${summer}\nEND:DAYLIGHT\nEND:VTIMEZONE\nBEGIN:VEVENT\nUID:a\nDTSTART;TZID="${name}":20260701T090000\nEND:VEVENT\nEND:VCALENDAR`
    expect(starts(own('(UTC+01:00) Amsterdam, Berlin', '+0100', '+0200'))).toEqual(['2026-07-01T07:00'])
    expect(starts(own('Hanoi', '+0700', '+0700'))).toEqual(['2026-07-01T02:00'])
    expect(starts(own('Mine', '+0000', '+0000', 'X-LIC-LOCATION:Asia/Tokyo\n'))).toEqual(['2026-07-01T00:00'])
    expect(starts('BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART;TZID=/mozilla.org/20050126_1/Europe/Berlin:20260701T090000\nEND:VEVENT\nEND:VCALENDAR')).toEqual(['2026-07-01T07:00'])
  })

  it('takes little time for an invitation that asks for a lot of work', () => {
    const many = (...lines: string[]): string => `BEGIN:VCALENDAR\n${`BEGIN:VEVENT\nDTSTART:19700101T000000Z\n${lines.join('\n')}\nEND:VEVENT\n`.repeat(2500)}END:VCALENDAR`
    for (const rule of ['RRULE:FREQ=YEARLY;COUNT=999999;BYDAY=1MO,2TU,3WE', 'RRULE:FREQ=MONTHLY;COUNT=999999;BYDAY=5MO', `RRULE:FREQ=YEARLY;COUNT=999999;BYMONTH=${'1,'.repeat(900)}2`, 'RRULE:FREQ=DAILY']) {
      const start = performance.now()
      expect(readEvents(many(rule), ...year, zone).length).toBeLessThan(21_000)
      expect(performance.now() - start, rule).toBeLessThan(5000)
    }
  })

  it('leaves a folder name alone that it can\'t read', () => {
    expect([decodeFolder('A & B - C'), decodeFolder('&-'), decodeFolder('Entw&APw-rfe')]).toEqual(['A & B - C', '&', 'Entwürfe'])
  })
})

const readableTextOf = (raw: Buffer): string => readableText(parseMail(raw))

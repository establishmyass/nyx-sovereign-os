/**
 * Reading and writing calendar files (RFC 5545), repeating events included. No network here.
 * @module @nyx-os/forge/accounts/ical
 */

import { randomUUID } from 'node:crypto'

export interface CalendarEvent {
  readonly uid: string
  readonly title: string
  readonly start: number
  readonly end: number
  readonly isAllDay: boolean
  readonly location: string
  readonly notes: string
  readonly repeats: boolean
  readonly isCancelled: boolean
}

interface Property {
  readonly name: string
  readonly parameters: ReadonlyMap<string, string>
  readonly value: string
}

interface Component {
  readonly name: string
  readonly properties: Property[]
  readonly children: Component[]
}

const DAY = 86_400_000

/** Names that Microsoft uses instead of the usual ones. */
const WINDOWS_ZONES: Readonly<Record<string, string>> = {
  'Dateline Standard Time': 'Etc/GMT+12', 'Hawaiian Standard Time': 'Pacific/Honolulu', 'Alaskan Standard Time': 'America/Anchorage', 'Pacific Standard Time': 'America/Los_Angeles',
  'US Mountain Standard Time': 'America/Phoenix', 'Mountain Standard Time': 'America/Denver', 'Central Standard Time': 'America/Chicago', 'Canada Central Standard Time': 'America/Regina',
  'Central America Standard Time': 'America/Guatemala', 'Central Standard Time (Mexico)': 'America/Mexico_City', 'Eastern Standard Time': 'America/New_York', 'US Eastern Standard Time': 'America/Indiana/Indianapolis',
  'SA Pacific Standard Time': 'America/Bogota', 'Atlantic Standard Time': 'America/Halifax', 'E. South America Standard Time': 'America/Sao_Paulo', 'Argentina Standard Time': 'America/Argentina/Buenos_Aires',
  'GMT Standard Time': 'Europe/London', 'Greenwich Standard Time': 'Atlantic/Reykjavik', 'W. Europe Standard Time': 'Europe/Berlin', 'Romance Standard Time': 'Europe/Paris', 'Central Europe Standard Time': 'Europe/Budapest',
  'Central European Standard Time': 'Europe/Warsaw', 'E. Europe Standard Time': 'Europe/Chisinau', 'FLE Standard Time': 'Europe/Kyiv', 'GTB Standard Time': 'Europe/Bucharest', 'Turkey Standard Time': 'Europe/Istanbul',
  'Israel Standard Time': 'Asia/Jerusalem', 'South Africa Standard Time': 'Africa/Johannesburg', 'Egypt Standard Time': 'Africa/Cairo', 'Russian Standard Time': 'Europe/Moscow', 'Arab Standard Time': 'Asia/Riyadh',
  'Arabian Standard Time': 'Asia/Dubai', 'Pakistan Standard Time': 'Asia/Karachi', 'India Standard Time': 'Asia/Kolkata', 'SE Asia Standard Time': 'Asia/Bangkok', 'China Standard Time': 'Asia/Shanghai',
  'Singapore Standard Time': 'Asia/Singapore', 'Taipei Standard Time': 'Asia/Taipei', 'W. Australia Standard Time': 'Australia/Perth', 'Tokyo Standard Time': 'Asia/Tokyo', 'Korea Standard Time': 'Asia/Seoul',
  'AUS Eastern Standard Time': 'Australia/Sydney', 'E. Australia Standard Time': 'Australia/Brisbane', 'New Zealand Standard Time': 'Pacific/Auckland', UTC: 'UTC',
}

const formats = new Map<string, Intl.DateTimeFormat>()

/** What a clock on the wall shows, written as if it were UTC. */
export function wallTime(at: number, zone: string): number {
  let format = formats.get(zone)
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    formats.set(zone, format)
  }
  const parts = Object.fromEntries(format.formatToParts(at).map(part => [part.type, Number(part.value)]))
  return Date.UTC(parts.year ?? 0, (parts.month ?? 1) - 1, parts.day, parts.hour, parts.minute, parts.second)
}

/** The moment at which a clock in this zone shows `wall`. */
export function fromWallTime(wall: number, zone: string): number {
  const guess = wall - (wallTime(wall, zone) - wall)
  return guess + wall - wallTime(guess, zone)
}

function knownZone(name: string | undefined, fallback: string): string {
  if (name === undefined) return fallback
  for (const candidate of [name, WINDOWS_ZONES[name], /([A-Za-z]+\/[A-Za-z_+\-/0-9]+)$/.exec(name)?.[1]]) {
    if (candidate === undefined) continue
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: candidate })
      return candidate
    } catch { /* Try the next one. */ }
  }
  return fallback
}

function parse(source: string): Component {
  const root: Component = { name: '', properties: [], children: [] }
  const stack = [root]
  for (const line of source.replace(/\r?\n[ \t]/g, '').split(/\r?\n/)) {
    const match = /^([\w-]+)((?:;[\w-]+=(?:"[^"]*"|[^;:"]*)(?:,(?:"[^"]*"|[^;:",]*))*)*):(.*)$/.exec(line)
    if (match === null) continue
    const [, name = '', rest = '', value = ''] = match
    const key = name.toUpperCase()
    if (key === 'BEGIN') {
      const child: Component = { name: value.trim().toUpperCase(), properties: [], children: [] }
      stack.at(-1)?.children.push(child)
      if (stack.length < 20) stack.push(child)
    } else if (key === 'END') {
      if (stack.length > 1) stack.pop()
    } else {
      const parameters = new Map([...rest.matchAll(/;([\w-]+)=("[^"]*"|[^;:]*)/g)].map(item => [(item[1] ?? '').toUpperCase(), (item[2] ?? '').replace(/^"|"$/g, '')]))
      stack.at(-1)?.properties.push({ name: key, parameters, value })
    }
  }
  return root
}

const find = (component: Component, name: string): Property | undefined => component.properties.find(item => item.name === name)
const words = (component: Component, name: string): string => (find(component, name)?.value ?? '').replace(/\\([nN,;\\])/g, (_whole, char: string) => char.toLowerCase() === 'n' ? '\n' : char)

interface Moment {
  /** The time on the wall, as if it were UTC. */
  readonly wall: number
  readonly zone: string
  readonly isDay: boolean
}

function readMoment(property: Property | undefined, value: string | undefined, zone: string): Moment | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec((value ?? '').trim())
  if (match === null) return undefined
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(item => Number(item ?? 0))
  return {
    wall: Date.UTC(year ?? 0, (month ?? 1) - 1, day, hour, minute, second),
    zone: match[7] === 'Z' ? 'UTC' : knownZone(property?.parameters.get('TZID'), zone),
    isDay: match[4] === undefined,
  }
}

const at = (moment: Moment): number => fromWallTime(moment.wall, moment.zone)

function readDuration(value: string): number {
  const match = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim())
  if (match === null) return 0
  const [weeks, days, hours, minutes, seconds] = match.slice(2).map(item => Number(item ?? 0))
  return (match[1] === '-' ? -1 : 1) * ((((weeks ?? 0) * 7 + (days ?? 0)) * 24 + (hours ?? 0)) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0)) * 1000
}

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

/** The days of a repeating event, as times on the wall. It stops at `until`, or after 100,000 steps. */
export function* repeat(rule: string, start: number, until: number): Generator<number> {
  const parts = new Map(rule.toUpperCase().split(';').map(item => item.split('=') as [string, string]))
  const every = Math.max(1, Number(parts.get('INTERVAL') ?? 1) || 1)
  const count = parts.has('COUNT') ? Number(parts.get('COUNT')) : Number.POSITIVE_INFINITY
  const frequency = parts.get('FREQ') ?? ''
  const numbers = (name: string): number[] => (parts.get(name) ?? '').split(',').filter(item => item !== '').map(Number)
  const days = (parts.get('BYDAY') ?? '').split(',').flatMap((item) => {
    const match = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/.exec(item)
    return match === null ? [] : [{ nth: Number(match[1] ?? 0), day: WEEKDAYS.indexOf(match[2] ?? '') }]
  })
  const months = numbers('BYMONTH')
  const monthDays = numbers('BYMONTHDAY')
  const places = numbers('BYSETPOS')
  const weekStart = Math.max(0, WEEKDAYS.indexOf(parts.get('WKST') ?? 'MO'))
  const first = new Date(start)
  const time = start % DAY
  const midnight = start - time

  /** Which days of a month (or, for a yearly rule without months, a year) fit. */
  const inSpan = (from: number, to: number): number[] => {
    const all: number[] = []
    for (let day = from; day < to; day += DAY) all.push(day)
    const byNumber = monthDays.length === 0 ? all : all.filter((day) => {
      const date = new Date(day)
      const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()
      return monthDays.includes(date.getUTCDate()) || monthDays.includes(date.getUTCDate() - last - 1)
    })
    if (days.length === 0) return monthDays.length > 0 ? byNumber : byNumber.filter(day => new Date(day).getUTCDate() === first.getUTCDate())
    return byNumber.filter((day) => {
      const weekday = new Date(day).getUTCDay()
      return days.some((item) => {
        if (item.day !== weekday) return false
        if (item.nth === 0) return true
        const same = all.filter(other => new Date(other).getUTCDay() === weekday)
        return same.at(item.nth > 0 ? item.nth - 1 : item.nth) === day
      })
    })
  }

  let given = 0
  for (let step = 0; step < 100_000; step += 1) {
    const jump = step * every
    let candidates: number[]
    let base: number
    if (frequency === 'DAILY') {
      base = midnight + jump * DAY
      const date = new Date(base)
      candidates = (days.length === 0 || days.some(item => item.day === date.getUTCDay())) && (monthDays.length === 0 || monthDays.includes(date.getUTCDate())) ? [base] : []
    } else if (frequency === 'WEEKLY') {
      base = midnight - ((first.getUTCDay() - weekStart + 7) % 7) * DAY + jump * 7 * DAY
      const wanted = days.length === 0 ? [first.getUTCDay()] : days.map(item => item.day)
      candidates = [0, 1, 2, 3, 4, 5, 6].map(day => base + day * DAY).filter(day => wanted.includes(new Date(day).getUTCDay()))
    } else if (frequency === 'MONTHLY') {
      base = Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + jump, 1)
      candidates = inSpan(base, Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + jump + 1, 1))
    } else if (frequency === 'YEARLY') {
      const year = first.getUTCFullYear() + jump
      base = Date.UTC(year, 0, 1)
      candidates = months.length === 0 && days.some(item => item.nth !== 0)
        ? inSpan(base, Date.UTC(year + 1, 0, 1))
        : (months.length === 0 ? [first.getUTCMonth() + 1] : months).flatMap(month => inSpan(Date.UTC(year, month - 1, 1), Date.UTC(year, month, 1)))
    } else {
      yield start
      return
    }
    if (base > until + 7 * DAY) return
    if (months.length > 0) candidates = candidates.filter(day => months.includes(new Date(day).getUTCMonth() + 1))
    candidates.sort((a, b) => a - b)
    if (places.length > 0) candidates = candidates.filter((_day, i) => places.includes(i + 1) || places.includes(i - candidates.length))
    for (const day of candidates) {
      const wall = day + time
      if (wall < start) continue
      if (wall > until || given >= count) return
      given += 1
      yield wall
    }
  }
}

function describe(event: Component, start: number, end: number, isAllDay: boolean, repeats: boolean): CalendarEvent {
  return {
    uid: find(event, 'UID')?.value.trim() ?? '',
    title: words(event, 'SUMMARY') || '(No title)',
    start,
    end,
    isAllDay,
    location: words(event, 'LOCATION'),
    notes: words(event, 'DESCRIPTION'),
    repeats,
    isCancelled: find(event, 'STATUS')?.value.trim().toUpperCase() === 'CANCELLED',
  }
}

/** Every event between two moments, with each day of a repeating one. `zone` is for times that name none. */
export function readEvents(source: string, from: number, to: number, zone: string): CalendarEvent[] {
  const events = parse(source).children.flatMap(calendar => calendar.name === 'VCALENDAR' ? calendar.children : [calendar]).filter(item => item.name === 'VEVENT')
  const changed = new Map<string, Set<number>>()
  for (const event of events) {
    const property = find(event, 'RECURRENCE-ID')
    const moment = readMoment(property, property?.value, zone)
    if (moment === undefined) continue
    const uid = find(event, 'UID')?.value ?? ''
    changed.set(uid, (changed.get(uid) ?? new Set()).add(at(moment)))
  }
  const found: CalendarEvent[] = []
  for (const event of events) {
    const startProperty = find(event, 'DTSTART')
    const first = readMoment(startProperty, startProperty?.value, zone)
    if (first === undefined) continue
    const endProperty = find(event, 'DTEND')
    const last = readMoment(endProperty, endProperty?.value, zone)
    const duration = find(event, 'DURATION')
    const length = last !== undefined ? (first.isDay ? last.wall - first.wall : at(last) - at(first)) : duration !== undefined ? readDuration(duration.value) : first.isDay ? DAY : 0
    // A whole day is a day where the owner is.
    const zoneOf = first.isDay ? zone : first.zone
    const add = (wall: number, repeats: boolean): void => {
      const start = fromWallTime(wall, zoneOf)
      const end = first.isDay ? fromWallTime(wall + length, zoneOf) : start + length
      if (start < to && (end > from || (end === start && start >= from))) found.push(describe(event, start, end, first.isDay, repeats))
    }
    const rule = find(event, 'RRULE')?.value
    const isChange = find(event, 'RECURRENCE-ID') !== undefined
    const extra = event.properties.filter(item => item.name === 'RDATE').flatMap(item => item.value.split(',').map(value => readMoment(item, value.split('/')[0], zone))).filter(item => item !== undefined)
    if (isChange || (rule === undefined && extra.length === 0)) { add(first.wall, isChange); continue }
    const without = new Set(event.properties.filter(item => item.name === 'EXDATE').flatMap(item => item.value.split(',').map(value => readMoment(item, value, zone))).filter(item => item !== undefined).map(item => first.isDay ? item.wall : at(item)))
    const moved = changed.get(find(event, 'UID')?.value ?? '') ?? new Set()
    const untilText = /UNTIL=([^;]+)/i.exec(rule ?? '')?.[1]
    const until = readMoment(undefined, untilText, 'UTC')
    // The end of a rule is a moment in UTC, or a day.
    const stop = until === undefined ? Number.POSITIVE_INFINITY : until.isDay ? until.wall + DAY - 1 : first.isDay ? until.wall : /Z$/i.test(untilText ?? '') ? wallTime(until.wall, zoneOf) : until.wall
    const walls = new Set([...(rule === undefined ? [first.wall] : repeat(rule, first.wall, Math.min(to + DAY, stop))), ...extra.map(item => first.isDay ? item.wall : wallTime(at(item), zoneOf))])
    for (const wall of walls) {
      // Years of old days need no exact time.
      if (wall + length < from - 2 * DAY) continue
      const moment = fromWallTime(wall, zoneOf)
      if (!without.has(first.isDay ? wall : moment) && !moved.has(moment)) add(wall, true)
    }
  }
  return found.filter(event => !event.isCancelled).sort((a, b) => a.start - b.start || a.title.localeCompare(b.title))
}

export interface NewEvent {
  readonly title: string
  /** A moment, or for a whole day the midnight that starts it in `zone`. */
  readonly start: number
  readonly end: number
  readonly isAllDay: boolean
  readonly zone: string
  readonly location?: string
  readonly notes?: string
  /** Like FREQ=WEEKLY;BYDAY=MO. Anything else is refused, because it could add lines of its own. */
  readonly repeat?: string
  /** Minutes before the start. */
  readonly remindBefore?: number
}

const escape = (value: string): string => value.replace(/\r\n?/g, '\n').replace(/([\\;,])/g, '\\$1').replaceAll('\n', '\\n')
const stamp = (time: number): string => new Date(time).toISOString().replace(/[-:]|\.\d{3}/g, '')

function fold(line: string): string {
  const out: string[] = []
  let part = ''
  for (const char of line) {
    if (Buffer.byteLength(part + char) > 73) { out.push(part); part = '' }
    part += char
  }
  return [...out, part].join('\r\n ')
}

const REPEAT = /^FREQ=(?:DAILY|WEEKLY|MONTHLY|YEARLY)(?:;[A-Z]+=[A-Z0-9,+-]+)*$/

/** Write one event. Times go out in UTC, except for a repeating one, which follows the owner's clock through summer and winter. */
export function buildEvent(event: NewEvent, now: number = Date.now()): { readonly uid: string, readonly source: string } {
  if (event.repeat !== undefined && event.repeat !== '' && !REPEAT.test(event.repeat)) throw new Error('Write repeat like FREQ=WEEKLY;BYDAY=MO,WE.')
  const uid = `${randomUUID()}@nyx`
  const time = (name: string, moment: number): string => {
    if (event.isAllDay) return `${name};VALUE=DATE:${stamp(wallTime(moment, event.zone)).slice(0, 8)}`
    if (event.repeat !== undefined && event.zone !== 'UTC') return `${name};TZID=${event.zone}:${stamp(wallTime(moment, event.zone)).slice(0, 15)}`
    return `${name}:${stamp(moment)}`
  }
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Nyx//Nyx//EN', 'BEGIN:VEVENT', `UID:${uid}`, `DTSTAMP:${stamp(now)}`,
    time('DTSTART', event.start), time('DTEND', event.end), `SUMMARY:${escape(event.title)}`,
    ...(event.location ? [`LOCATION:${escape(event.location)}`] : []),
    ...(event.notes ? [`DESCRIPTION:${escape(event.notes)}`] : []),
    ...(event.repeat ? [`RRULE:${event.repeat}`] : []),
    ...(event.remindBefore === undefined ? [] : ['BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${escape(event.title)}`, `TRIGGER:-PT${Math.max(0, Math.round(event.remindBefore))}M`, 'END:VALARM']),
    'END:VEVENT', 'END:VCALENDAR', '',
  ]
  return { uid, source: lines.map(fold).join('\r\n') }
}

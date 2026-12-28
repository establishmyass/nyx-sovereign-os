/**
 * Calendars on a server (CalDAV, RFC 4791).
 * @module @nyx-os/forge/accounts/caldav
 */

import { isAtHome } from '../checks.ts'

export interface CalDavSignIn {
  readonly url: string
  readonly user: string
  readonly password: string
}

export interface ServerCalendar {
  readonly url: string
  readonly name: string
  readonly canWrite: boolean
}

/** `p12-caldav.icloud.com` and `caldav.icloud.com` belong together. `a.co.uk` and `b.co.uk` don't. */
function companyOf(host: string): string {
  const labels = host.toLowerCase().split('.')
  const isDouble = /^(?:co|com|org|net|gov|ac|edu)$/.test(labels.at(-2) ?? '') && (labels.at(-1) ?? '').length === 2
  return labels.slice(isDouble ? -3 : -2).join('.')
}

const unescape = (value: string): string => value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>|&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_whole, raw: string | undefined, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
  if (raw !== undefined) return raw
  if (name !== undefined) return { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' }[name.toLowerCase()] ?? ''
  const code = hex === undefined ? Number(dec) : Number.parseInt(hex, 16)
  return code <= 0x10ffff ? String.fromCodePoint(code) : ''
})

/** What stands inside each element of this name, whatever its prefix is. */
function inside(xml: string, name: string): string[] {
  return [...xml.matchAll(new RegExp(`<(?:[\\w-]+:)?${name}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>)`, 'gi'))].map(match => match[1] ?? '')
}

export class CalDav {
  private readonly who: CalDavSignIn
  private readonly fetchFn: typeof fetch

  constructor(who: CalDavSignIn, fetchFn: typeof fetch = fetch) {
    this.who = who
    this.fetchFn = fetchFn
  }

  private async ask(method: string, url: string, options: { readonly depth?: '0' | '1', readonly body?: string, readonly headers?: Record<string, string> } = {}): Promise<Response> {
    const home = new URL(this.who.url)
    let target = new URL(url, home)
    for (let i = 0; i < 5; i += 1) {
      // The password goes only to the owner's own server, and to servers of the same company, as iCloud needs it.
      const isOwn = target.host === home.host || companyOf(target.hostname) === companyOf(home.hostname)
      if (!isOwn || (home.protocol === 'https:' && target.protocol !== 'https:')) throw new Error(`The calendar server points to ${target.host}, which is not yours.`)
      if (target.protocol !== 'https:' && !await isAtHome(target.hostname)) throw new Error('The address of the calendar server starts with http://, so everybody on the way could read the password. Nothing was sent. Use https://.')
      const response = await this.fetchFn(target, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(25_000),
        headers: {
          authorization: `Basic ${Buffer.from(`${this.who.user}:${this.who.password}`).toString('base64')}`,
          'user-agent': 'Nyx',
          ...(options.depth === undefined ? {} : { depth: options.depth }),
          ...(options.body === undefined ? {} : { 'content-type': 'application/xml; charset=utf-8' }),
          ...options.headers,
        },
        ...(options.body === undefined ? {} : { body: options.body }),
      })
      const next = response.headers.get('location')
      if (response.status < 300 || response.status >= 400 || next === null) {
        if (response.status === 401) throw new Error('The calendar server refused the sign-in.')
        if (!response.ok) throw new Error(`The calendar server answered with ${response.status}.`)
        return response
      }
      target = new URL(next, target)
    }
    throw new Error('The calendar server redirected too many times.')
  }

  private async look(url: string, depth: '0' | '1', wanted: string): Promise<{ readonly xml: string, readonly url: string }> {
    const response = await this.ask('PROPFIND', url, { depth, body: `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>${wanted}</d:prop></d:propfind>` })
    return { xml: await response.text(), url: response.url || new URL(url, this.who.url).href }
  }

  /** Find the owner's calendars, from nothing but the address of the server. */
  async calendars(): Promise<ServerCalendar[]> {
    const hrefIn = (xml: string, name: string): string | undefined => inside(xml, name).flatMap(part => inside(part, 'href')).map(item => unescape(item).trim())[0]
    let start = await this.look(this.who.url, '0', '<d:current-user-principal/><c:calendar-home-set/><d:resourcetype/>').catch(async (error: unknown) => {
      if (error instanceof Error && error.message.includes('refused')) throw error
      return this.look('/.well-known/caldav', '0', '<d:current-user-principal/><c:calendar-home-set/>')
    })
    if (hrefIn(start.xml, 'current-user-principal') === undefined && hrefIn(start.xml, 'calendar-home-set') === undefined && !/<(?:[\w-]+:)?calendar\s*\/>/i.test(start.xml)) {
      start = await this.look('/.well-known/caldav', '0', '<d:current-user-principal/><c:calendar-home-set/>').catch(() => start)
    }
    let home = hrefIn(start.xml, 'calendar-home-set')
    const principal = hrefIn(start.xml, 'current-user-principal')
    if (home === undefined && principal !== undefined) home = hrefIn((await this.look(new URL(principal, start.url).href, '0', '<c:calendar-home-set/>')).xml, 'calendar-home-set')
    const homeUrl = home === undefined ? start.url : new URL(home, start.url).href
    const { xml } = await this.look(homeUrl, '1', '<d:resourcetype/><d:displayname/><d:current-user-privilege-set/><c:supported-calendar-component-set/>')
    return inside(xml, 'response').flatMap((part) => {
      const href = inside(part, 'href')[0]
      if (href === undefined || !/<(?:[\w-]+:)?calendar(?:\s[^>]*)?\/?>/i.test(inside(part, 'resourcetype').join(''))) return []
      const kinds = inside(part, 'supported-calendar-component-set').join('')
      if (kinds !== '' && !/name=["']VEVENT["']/i.test(kinds)) return []
      const rights = inside(part, 'current-user-privilege-set').join('')
      const url = new URL(unescape(href).trim(), homeUrl).href
      return [{ url, name: unescape(inside(part, 'displayname')[0] ?? '').trim() || decodeURIComponent(url.replace(/\/$/, '').split('/').at(-1) ?? 'Calendar'), canWrite: rights === '' || /<(?:[\w-]+:)?(?:all|write|write-content|bind)\s*\/?>/i.test(rights) }]
    })
  }

  /** The calendar files that have something between two moments. */
  async read(calendarUrl: string, from: number, to: number): Promise<{ readonly url: string, readonly etag: string, readonly source: string }[]> {
    const stamp = (time: number): string => new Date(time).toISOString().replace(/[-:]|\.\d{3}/g, '')
    const response = await this.ask('REPORT', calendarUrl, {
      depth: '1',
      body: `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${stamp(from)}" end="${stamp(to)}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`,
    })
    return inside(await response.text(), 'response').flatMap((part) => {
      const href = inside(part, 'href')[0]
      const source = inside(part, 'calendar-data')[0]
      return href === undefined || source === undefined ? [] : [{ url: new URL(unescape(href).trim(), calendarUrl).href, etag: unescape(inside(part, 'getetag')[0] ?? ''), source: unescape(source) }]
    })
  }

  async add(calendarUrl: string, uid: string, source: string): Promise<string> {
    const url = new URL(`${encodeURIComponent(uid)}.ics`, calendarUrl.endsWith('/') ? calendarUrl : `${calendarUrl}/`).href
    await this.ask('PUT', url, { body: source, headers: { 'content-type': 'text/calendar; charset=utf-8', 'if-none-match': '*' } }).catch((error: unknown) => {
      // It is there already, from a first try whose answer got lost.
      if (!(error instanceof Error && error.message.includes('answered with 412'))) throw error
    })
    return url
  }

  /** Only when it still is what she saw. */
  async remove(url: string, etag: string): Promise<void> {
    await this.ask('DELETE', url, { headers: etag === '' ? {} : { 'if-match': etag } })
  }
}

/**
 * Searching the web and reading pages.
 * @module @nyx-os/agent/weapons/web
 */

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { defineTool, type NyxTool } from '@nyx-os/kernel'
import { extractDocumentText, isBinaryDocument } from '../doc-extract.ts'

/** Names no version and no owner. A page only needs to know that it isn't a person. */
const USER_AGENT = 'Mozilla/5.0 (compatible; NyxAssistant)'
const MAX_DOWNLOAD = 8 * 1024 * 1024
const PAGE_CHARS = 20_000

/** Return true for loopback, private RFC1918, link-local (169.254.x.x), multicast, or IPv6 ULA/loopback. */
export function isBlockedPrivateIp(ip: string): boolean {
  const family = isIP(ip)
  if (family === 4) {
    const parts = ip.split('.').map(n => Number.parseInt(n, 10))
    const a = parts[0] ?? 0
    const b = parts[1] ?? 0
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a >= 224) return true
    return false
  }
  if (family === 6) {
    const norm = ip.toLowerCase()
    if (norm === '::1' || norm === '::') return true
    if (norm.startsWith('fc') || norm.startsWith('fd')) return true
    if (/^fe[89ab]/.test(norm)) return true
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(norm)
    if (mapped?.[1] !== undefined) return isBlockedPrivateIp(mapped[1])
    // The same address written in hex, as a URL shows it: [::ffff:7f00:1]
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(norm)
    if (hex !== null) {
      const [high, low] = [Number.parseInt(hex[1] ?? '0', 16), Number.parseInt(hex[2] ?? '0', 16)]
      return isBlockedPrivateIp([high >> 8, high & 255, low >> 8, low & 255].join('.'))
    }
    return false
  }
  return false
}

export async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`SSRF guard blocked protocol "${parsed.protocol}". Only http/https allowed.`)
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
    throw new Error(`SSRF guard blocked internal hostname "${host}".`)
  }
  if (isIP(host) !== 0) {
    if (isBlockedPrivateIp(host)) {
      throw new Error(`SSRF guard blocked private/loopback IP "${host}".`)
    }
    return parsed
  }
  const resolved = await lookup(host, { all: true })
  if (resolved.length === 0) {
    throw new Error(`DNS resolution failed for "${host}".`)
  }
  for (const record of resolved) {
    if (isBlockedPrivateIp(record.address)) {
      throw new Error(`SSRF guard blocked host "${host}" resolving to private IP "${record.address}".`)
    }
  }
  return parsed
}

const NAMED: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»',
  copy: '©', reg: '®', trade: '™', deg: '°', euro: '€', pound: '£', yen: '¥', cent: '¢', middot: '·', bull: '•', times: '×', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü',
  szlig: 'ß', eacute: 'é', egrave: 'è', ecirc: 'ê', agrave: 'à', aacute: 'á', acirc: 'â', ccedil: 'ç', ntilde: 'ñ', oacute: 'ó', iacute: 'í', uacute: 'ú', shy: '', zwnj: '', zwj: '',
}

function decodeEntities(input: string): string {
  return input.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));/gi, (whole, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name !== undefined) return NAMED[name] ?? whole
    const code = hex === undefined ? Number(dec) : Number.parseInt(hex, 16)
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : ''
  })
}

const plain = (html: string): string => decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()

/** The part of a page that holds what it is about, if the page says so itself and it isn't just a frame. */
function mainPart(html: string): string {
  const parts = [...html.matchAll(/<(main|article)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map(match => match[2] ?? '')
  const longest = parts.reduce((best, part) => part.length > best.length ? part : best, '')
  return plain(longest).length > 600 ? longest : html
}

/** Extract clean readable text and title from raw HTML, stripping script/style/svg noise. */
export function extractReadableHtml(html: string, baseUrl?: string): { title: string; text: string } {
  const title = plain(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '')
  const clean = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|head)\b[\s\S]*?<\/\1>/gi, ' ')
  const body = mainPart(clean)
    .replace(/<(nav|footer|aside|form)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<a\b[^>]*?href=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_whole, one: string | undefined, two: string | undefined, inner: string) => {
      const label = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      const target = resolveLink(decodeEntities(one ?? two ?? ''), baseUrl)
      if (target === undefined) return ` ${label} `
      return label.length > 0 ? ` ${label} (${target}) ` : ''
    })
    .replace(/<img\b[^>]*?alt=(?:"([^"]+)"|'([^']+)')[^>]*>/gi, (_whole, one: string | undefined, two: string | undefined) => ` [Picture: ${one ?? two ?? ''}] `)
    .replace(/<h[1-6][^>]*>/gi, '\n## ')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|section|article|header|h[1-6]|li|ul|ol|table|dd|dt|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  const text = decodeEntities(body)
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/(?:\n(?:-|##|\|)? *)+(?=\n)/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { title, text }
}

function resolveLink(href: string, baseUrl: string | undefined): string | undefined {
  if (href === '' || href.startsWith('#')) return undefined
  try {
    const url = new URL(href, baseUrl)
    return /^https?:$/.test(url.protocol) ? url.href : undefined
  } catch {
    return undefined
  }
}

/** Read at most `limit` bytes, so that an endless download can't fill the memory. */
async function readBytes(res: Response, limit: number): Promise<{ bytes: Buffer, isWhole: boolean }> {
  const chunks: Uint8Array[] = []
  let size = 0
  if (res.body === null) return { bytes: Buffer.alloc(0), isWhole: true }
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    chunks.push(chunk)
    size += chunk.length
    if (size >= limit) return { bytes: Buffer.concat(chunks).subarray(0, limit), isWhole: false }
  }
  return { bytes: Buffer.concat(chunks), isWhole: true }
}

function decodeText(bytes: Buffer, contentType: string): string {
  const named = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(bytes.subarray(0, 2048).toString('latin1'))?.[1]
  try {
    return new TextDecoder(named ?? 'utf-8').decode(bytes)
  } catch {
    return bytes.toString('utf8')
  }
}

export interface FoundPage {
  readonly title: string
  readonly url: string
  readonly extract: string
  readonly date?: string
}

type Recent = 'day' | 'week' | 'month' | 'year'

interface SearchRequest {
  readonly query: string
  readonly limit: number
  readonly recent: Recent | undefined
}

interface SearchSource {
  readonly id: string
  /** `undefined` when it isn't set up. */
  readonly search: ((request: SearchRequest, get: (url: string, init?: RequestInit) => Promise<Response>) => Promise<FoundPage[]>) | undefined
}

/** DuckDuckGo's links lead through its own address. This gives the real one. */
function realAddress(href: string): string | undefined {
  try {
    const url = new URL(decodeEntities(href), 'https://duckduckgo.com')
    const target = url.hostname.endsWith('duckduckgo.com') ? url.searchParams.get('uddg') : url.href
    return target !== null && /^https?:\/\//.test(target) && !/^https?:\/\/(?:[\w-]+\.)?duckduckgo\.com\/y\.js/.test(target) ? target : undefined
  } catch {
    return undefined
  }
}

export function readDuckDuckGo(html: string, limit: number): FoundPage[] {
  const pages: FoundPage[] = []
  for (const block of html.split(/<div[^>]*class="[^"]*\bresult\b[^"]*"/i).slice(1)) {
    if (/^[^>]*result--ad/.test(block)) continue
    const link = /<a\b(?=[^>]*class="[^"]*result__a)[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
    const url = link === null ? undefined : realAddress(link[1] ?? '')
    if (url === undefined || pages.some(page => page.url === url)) continue
    pages.push({ title: plain(link?.[2] ?? ''), url, extract: plain(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/i.exec(block)?.[1] ?? '') })
    if (pages.length >= limit) break
  }
  return pages
}

function searchSources(secret: (name: string) => string | undefined): SearchSource[] {
  const own = secret('SEARXNG_URL')?.trim()
  const brave = secret('BRAVE_API_KEY')
  const tavily = secret('TAVILY_API_KEY')
  const json = async (res: Response, name: string): Promise<unknown> => {
    if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? `${name} refused the key.` : res.status === 429 ? `${name} got too many searches for now.` : `${name} answered with ${res.status}.`)
    return res.json()
  }
  return [
    {
      id: 'your own search server',
      search: !own ? undefined : async ({ query, limit, recent }, get) => {
        const url = new URL('search', own.endsWith('/') ? own : `${own}/`)
        url.search = new URLSearchParams({ q: query, format: 'json', ...(recent === undefined ? {} : { time_range: recent }) }).toString()
        const data = await json(await get(url.href), 'Your search server') as { results?: { title?: string, url?: string, content?: string, publishedDate?: string }[] }
        return (data.results ?? []).slice(0, limit).map(item => ({ title: item.title ?? '', url: item.url ?? '', extract: item.content ?? '', ...(item.publishedDate ? { date: item.publishedDate.slice(0, 10) } : {}) }))
      },
    },
    {
      id: 'Brave',
      search: !brave ? undefined : async ({ query, limit, recent }, get) => {
        const params = new URLSearchParams({ q: query, count: String(limit), extra_snippets: 'true', ...(recent === undefined ? {} : { freshness: `p${recent.charAt(0)}` }) })
        const data = await json(await get(`https://api.search.brave.com/res/v1/web/search?${params}`, { headers: { 'X-Subscription-Token': brave, accept: 'application/json' } }), 'Brave') as {
          web?: { results?: { title?: string, url?: string, description?: string, extra_snippets?: string[], page_age?: string }[] }
        }
        return (data.web?.results ?? []).slice(0, limit).map(item => ({
          title: plain(item.title ?? ''), url: item.url ?? '', extract: plain([item.description ?? '', ...(item.extra_snippets ?? []).slice(0, 2)].join(' … ')), ...(item.page_age ? { date: item.page_age.slice(0, 10) } : {}),
        }))
      },
    },
    {
      id: 'Tavily',
      search: !tavily ? undefined : async ({ query, limit, recent }, get) => {
        const data = await json(await get('https://api.tavily.com/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tavily}` },
          body: JSON.stringify({ query, max_results: limit, ...(recent === undefined ? {} : { time_range: recent }) }),
        }), 'Tavily') as { results?: { title?: string, url?: string, content?: string, published_date?: string }[] }
        return (data.results ?? []).slice(0, limit).map(item => ({ title: item.title ?? '', url: item.url ?? '', extract: item.content ?? '', ...(item.published_date ? { date: item.published_date } : {}) }))
      },
    },
    {
      id: 'DuckDuckGo',
      search: async ({ query, limit, recent }, get) => {
        const res = await get('https://html.duckduckgo.com/html/', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': USER_AGENT },
          body: new URLSearchParams({ q: query, ...(recent === undefined ? {} : { df: recent.charAt(0) }) }).toString(),
        })
        const html = await res.text()
        const pages = readDuckDuckGo(html, limit)
        if (pages.length === 0 && !/no-results|No results/i.test(html)) throw new Error('DuckDuckGo doesn\'t answer programs from this server right now.')
        return pages
      },
    },
  ]
}

export function createWebTools(options: { readonly secret: (name: string) => string | undefined, readonly fetchFn: typeof fetch }): NyxTool[] {
  const { fetchFn } = options
  return [
    defineTool({
      name: 'web_fetch',
      description: 'Read a web page or a PDF on the web as text, with its links. A long one comes in parts: ask for the next with `from`. For a page that needs a click, a sign-in or scripts, use browser_cdp.',
      parameters: {
        url: { type: 'string', required: true },
        from: { type: 'integer', description: 'The character at which to go on reading.' },
        rawHtml: { type: 'boolean' },
      },
      execute: async (args, callCtx) => {
        const from = Math.max(0, Math.floor(Number(args.from ?? 0)) || 0)
        const signal = AbortSignal.any([AbortSignal.timeout(25_000), ...(callCtx.signal === undefined ? [] : [callCtx.signal])])
        let currentUrl = await assertSafeExternalUrl(String(args.url ?? ''))
        let hops = 0
        let res: Response
        for (;;) {
          res = await fetchFn(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,application/json,text/plain,application/pdf,*/*;q=0.5', 'accept-language': 'en,*;q=0.5' },
            signal,
          })
          if (res.status < 300 || res.status >= 400 || res.status === 304) break
          const location = res.headers.get('location')
          await res.body?.cancel()
          if (location === null || location.trim().length === 0) {
            return { ok: false, status: res.status, finalUrl: currentUrl.toString(), redirects: hops, error: 'Redirect missing Location header.' }
          }
          if (hops >= 5) {
            return { ok: false, status: res.status, finalUrl: currentUrl.toString(), redirects: hops, error: 'Too many redirects (max 5).' }
          }
          currentUrl = await assertSafeExternalUrl(new URL(location, currentUrl).toString())
          hops += 1
        }
        const contentType = res.headers.get('content-type') ?? ''
        const { bytes, isWhole } = await readBytes(res, MAX_DOWNLOAD)
        const finalUrl = currentUrl.toString()
        const about = { ok: res.ok, status: res.status, finalUrl, redirects: hops, contentType, untrustedExternal: true }

        let title = ''
        let text: string
        if (/application\/pdf/i.test(contentType) || isBinaryDocument(currentUrl.pathname, bytes.subarray(0, 8))) {
          text = extractDocumentText(bytes, /pdf/i.test(contentType) ? 'page.pdf' : currentUrl.pathname).text
        } else if (/^(?:image|audio|video|font)\/|octet-stream|zip/i.test(contentType)) {
          return { ...about, ok: false, error: `This is no text but ${contentType}.` }
        } else {
          text = decodeText(bytes, contentType)
          if (args.rawHtml !== true && (/html/i.test(contentType) || /^\s*<(?:!doctype html|html)/i.test(text))) ({ title, text } = extractReadableHtml(text, finalUrl))
        }
        const body = text.slice(from, from + PAGE_CHARS)
        const end = from + body.length
        const isShell = from === 0 && res.ok && text.length < 200 && /html/i.test(contentType) && bytes.length > 3000
        return {
          ...about,
          ...(title === '' ? {} : { title }),
          body,
          ...(end < text.length ? { more: `This is up to character ${end} of ${text.length}. Go on with from: ${end}.` } : isWhole ? {} : { more: 'The file is larger than 8 MB, so its end is missing.' }),
          ...(isShell ? { hint: 'The page builds itself with scripts, so there is little to read here. Open it with browser_cdp.' } : {}),
        }
      },
    }),

    defineTool({
      name: 'web_search',
      description: 'Search the web. You get titles, addresses, short extracts and, where known, dates. Read a page with web_fetch before you rely on it, and check a claim that matters on a second page.',
      parameters: {
        query: { type: 'string', required: true },
        limit: { type: 'integer', description: '6 without it, 15 at most.' },
        recent: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: 'Only pages from the last day, week, month or year. For news and prices.' },
      },
      execute: async (args, callCtx) => {
        const query = String(args.query ?? '').trim()
        if (query.length === 0) throw new Error('web_search requires a non-empty query.')
        const limit = Math.max(1, Math.min(15, Math.floor(Number(args.limit ?? 6)) || 6))
        const recent = (['day', 'week', 'month', 'year'] as const).find(item => item === args.recent)
        const get = (url: string, init: RequestInit = {}): Promise<Response> =>
          fetchFn(url, { ...init, signal: AbortSignal.any([AbortSignal.timeout(12_000), ...(callCtx.signal === undefined ? [] : [callCtx.signal])]) })
        const problems: string[] = []
        for (const { id, search } of searchSources(options.secret)) {
          if (search === undefined) continue
          try {
            const results = (await search({ query, limit, recent }, get)).filter(page => /^https?:\/\//.test(page.url))
            if (results.length > 0) return { searchedWith: id, results, ...(problems.length === 0 ? {} : { problems }) }
            problems.push(`${id} found nothing.`)
          } catch (error) {
            if (callCtx.signal?.aborted === true) throw error
            problems.push(error instanceof Error ? error.message : String(error))
          }
        }
        return {
          results: [],
          problems,
          hint: problems.every(item => item.endsWith('found nothing.'))
            ? 'Try fewer or other words.'
            : 'The search itself didn\'t work. If it stays that way, tell the owner that they can add a key for Brave or Tavily, or the address of their own SearXNG server, on the Nyx screen under Web search.',
        }
      },
    }),
  ]
}

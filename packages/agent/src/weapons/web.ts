/**
 * Searching the web and reading pages.
 * @module @nyx-os/agent/weapons/web
 */

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { defineTool, extractReadableHtml, guardedFetch, isBlockedPrivateIp, readWayOut, type NyxTool, type Slot } from '@nyx-os/kernel'
import { mergeFound, searchWith, type PageReader, type Reach, type SearchMaker, reachBy } from '@nyx-os/slots'
import { extractDocumentText, isBinaryDocument } from '@nyx-os/workspace'
import type { SourceBook } from '../sources.ts'

/** Names no version and no owner. A page only needs to know that it isn't a person. */
const USER_AGENT = 'Mozilla/5.0 (compatible; NyxAssistant)'
const MAX_DOWNLOAD = 8 * 1024 * 1024
const PAGE_CHARS = 20_000
const MOST_PHRASES = 4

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
  // There the router looks the name up and checks where it leads, when it connects.
  if (readWayOut() !== undefined) return parsed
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

/**
 * The address that a service may get to read the page in her place. None, when the address itself works as a key, such as
 * a private link from a mail. What stands behind "#" stays here: it never went to the site either, but a service that
 * opens the page in a browser would hand it to the scripts there.
 */
export function forReader(address: URL): string | undefined {
  const url = new URL(address)
  url.hash = ''
  if (url.username !== '' || url.password !== '') return undefined
  const isKeyName = (name: string): boolean => /(?:^|[_-])(?:token|key|sig|signature|code|auth|session|sid|secret|pass|password|invite|ticket|otp|pin|access|hash|share)(?:$|[_-])|token$|key$/i.test(name)
  // Long and mixed is how a made-up part looks. The words of a headline are short, or have no numbers in them.
  const isMadeUp = (part: string): boolean => /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i.test(part) || part.split(/[-_.~+=,;:!]/).some(piece => piece.length >= 16 && /\d/.test(piece) && /[a-z]/i.test(piece)) || part.length > 200
  if ([...url.searchParams].some(([name, value]) => value !== '' && (isKeyName(name) || isMadeUp(value)))) return undefined
  const parts = url.pathname.split('/').map((part) => { try { return decodeURIComponent(part) } catch { return part } })
  return parts.some(isMadeUp) ? undefined : url.href
}

/** Answers with which a site turns programs away, or has no time. */
const TURNED_AWAY = new Set([403, 406, 429, 503])

export interface WebToolsContext {
  readonly search: Slot<SearchMaker>
  readonly reader: Slot<PageReader>
  /** Gives each page the id that she puts behind a claim. */
  readonly sources: Pick<SourceBook, 'idOf'>
  readonly fetchFn?: typeof fetch
}

/** What the owner can do for a better search. */
const moreSearch = ({ search }: WebToolsContext): string => {
  const names = search.makers.flatMap(({ needs }) => needs === undefined ? [] : [needs.label])
  return names.length === 0 ? '' : `The owner can set up a better one in the app under Connections, Web search: ${names.join(', ')}.`
}

export function createWebTools(options: WebToolsContext): NyxTool[] {
  const fetchFn: typeof fetch = options.fetchFn ?? ((...args) => fetch(...args))
  const reachWith = (signal: AbortSignal | undefined, ms: number): Reach => reachBy(fetchFn, ms, signal)
  return [
    defineTool({
      name: 'web_fetch',
      description: 'Read a web page or a PDF on the web as text, with its links. A long one comes in parts: ask for the next with `from`. For a page that needs a click, a sign-in or scripts, or that turns this away, use `browser`. Neither of them reaches the owner\'s own network.',
      parameters: {
        url: { type: 'string', required: true },
        from: { type: 'integer', description: 'The character at which to go on reading.' },
        rawHtml: { type: 'boolean', description: 'True for the source of the page.' },
      },
      execute: async (args, callCtx) => {
        const from = Math.max(0, Math.floor(Number(args.from ?? 0)) || 0)
        const signal = AbortSignal.any([AbortSignal.timeout(25_000), ...(callCtx.signal === undefined ? [] : [callCtx.signal])])
        let currentUrl = await assertSafeExternalUrl(String(args.url ?? ''))
        let hops = 0
        let res: Response
        for (;;) {
          const headers = { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,application/json,text/plain,application/pdf,*/*;q=0.5', 'accept-language': 'en,*;q=0.5' }
          res = options.fetchFn === undefined ? await guardedFetch(currentUrl, { headers, signal }) : await fetchFn(currentUrl, { redirect: 'manual', headers, signal })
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
        const about = { ok: res.ok, status: res.status, source: options.sources.idOf(callCtx.sessionId, finalUrl, String(args.url)), finalUrl, redirects: hops, contentType, untrustedExternal: true }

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
        // The page builds itself with scripts, so there is little to read here.
        const isShell = res.ok && text.length < 200 && /html/i.test(contentType) && bytes.length > 3000
        let readWith: string | undefined
        let problems: readonly string[] = []
        const address = (isShell || TURNED_AWAY.has(res.status)) && args.rawHtml !== true ? forReader(currentUrl) : undefined
        if (address !== undefined) {
          const reach = reachWith(callCtx.signal, 45_000)
          const { maker, answer, problems: why } = await options.reader.firstOf((item, key) => item.read(address, { key, reach }), callCtx.signal)
          if (answer !== undefined) {
            readWith = maker?.name
            text = answer.text
            if (answer.title !== '') ({ title } = answer)
          } else {
            problems = why.map(words => words.replace(/ found nothing\.$/, ' couldn\'t read this page either.'))
          }
        }
        const body = text.slice(from, from + PAGE_CHARS)
        const end = from + body.length
        return {
          ...about,
          ...(readWith === undefined ? {} : { ok: true, readWith }),
          ...(title === '' ? {} : { title }),
          body,
          ...(end < text.length ? { more: `This is up to character ${end} of ${text.length}. Go on with from: ${end}.` } : isWhole ? {} : { more: 'The file is larger than 8 MB, so its end is missing.' }),
          ...(problems.length === 0 ? {} : { problems }),
          ...(isShell && from === 0 && readWith === undefined ? { hint: 'The page builds itself with scripts, so there is little to read here. Open it with `browser`.' } : {}),
        }
      },
    }),

    defineTool({
      name: 'web_search',
      description: 'Search the web, also for news, weather, prices and opening hours. You get titles, addresses, extracts and dates. Split a broad question with `also`, and add the year where it matters. Prefer first-hand sources. Read a page with web_fetch before you rely on it, and check a claim that matters on a second one. Stop when the pages answer the question, and search again only for what is still open. A figure that no page showed is missing: say so. Each result and page has a `source`, such as s1. In an answer, put it behind the claim that it backs, as [s1]. In a mail or a file it means nothing.',
      worksWith: () => {
        const { ready } = options.search
        return ready.some(maker => maker.isLastResort !== true) ? ready.map(({ name }) => name).join(', then ') : `only ${ready[0]?.name ?? 'nothing'}, which often turns servers away. ${moreSearch(options)}`.trim()
      },
      parameters: {
        query: { type: 'string', required: true },
        also: { type: 'array', items: { type: 'string' }, description: 'Up to three more phrases that are searched at the same time. Each is about another side of the question, and not the same in other words.' },
        limit: { type: 'integer', description: 'Results for each phrase. 6 without it, 15 at most.' },
        recent: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: 'Only pages from the last day, week, month or year. For news and prices.' },
      },
      execute: async (args, callCtx) => {
        const [query = '', ...also] = [args.query, ...(Array.isArray(args.also) ? args.also : [])].map(phrase => String(phrase ?? '').trim())
        const phrases = [query, ...also].filter((phrase, i, all) => phrase !== '' && all.findIndex(other => other.toLowerCase() === phrase.toLowerCase()) === i).slice(0, MOST_PHRASES)
        if (query.length === 0) throw new Error('web_search requires a non-empty query.')
        const limit = Math.max(1, Math.min(15, Math.floor(Number(args.limit ?? 6)) || 6))
        const recent = (['day', 'week', 'month', 'year'] as const).find(item => item === args.recent)
        const found = await Promise.all(phrases.map(phrase => searchWith(options.search, { query: phrase, limit, recent }, reachWith(callCtx.signal, 12_000), callCtx.signal)))
        const problems = [...new Set(found.flatMap(item => item.problems))]
        const results = mergeFound(found.map(item => item.answer ?? [])).map(({ url, ...page }) => ({ source: options.sources.idOf(callCtx.sessionId, url), url, ...page }))
        if (results.length > 0) return { searchedWith: [...new Set(found.flatMap(({ maker }) => maker === undefined ? [] : [maker.name]))].join(', '), results, ...(problems.length === 0 ? {} : { problems }) }
        return {
          results: [],
          problems,
          hint: problems.length > 0 && problems.every(item => item.endsWith('found nothing.'))
            ? 'Try fewer or other words.'
            : `The search itself didn't work. ${moreSearch(options)} An address that you know can still be read with web_fetch.`,
        }
      },
    }),
  ]
}

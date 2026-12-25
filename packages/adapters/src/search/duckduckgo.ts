/** DuckDuckGo's page for browsers without scripts. It needs nothing, and often turns servers away. */

import { decodeEntities, plainText } from '@nyx-os/kernel'
import type { FoundPage, SearchMaker } from '@nyx-os/slots'

/** Names no version and no owner. A page only needs to know that it isn't a person. */
const USER_AGENT = 'Mozilla/5.0 (compatible; NyxAssistant)'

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
    pages.push({ title: plainText(link?.[2] ?? ''), url, extract: plainText(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/i.exec(block)?.[1] ?? '') })
    if (pages.length >= limit) break
  }
  return pages
}

export const duckduckgo: SearchMaker = {
  id: 'duckduckgo',
  name: 'DuckDuckGo',
  isLastResort: true,
  async search({ query, limit, recent }, { reach }) {
    const response = await reach('https://html.duckduckgo.com/html/', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': USER_AGENT },
      body: new URLSearchParams({ q: query, ...(recent === undefined ? {} : { df: recent.charAt(0) }) }).toString(),
    })
    const html = await response.text()
    const pages = readDuckDuckGo(html, limit)
    if (pages.length === 0 && !/no-results|No results/i.test(html)) throw new Error('DuckDuckGo doesn\'t answer programs from this server right now.')
    return pages
  },
}

/** Firecrawl. It searches, and reads pages that need scripts or turn a server away. */

import { readAnswer, type PageReader, type SearchMaker } from '@nyx-os/slots'

const needs = { name: 'FIRECRAWL_API_KEY', label: 'Firecrawl', isFree: true, page: 'https://www.firecrawl.dev/app/api-keys', about: 'Also reads pages that restrict automated access. 1,000 credits a month are free, and it asks for no card.' }
const ask = (key: string, body: object): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) })

export const firecrawl: SearchMaker = {
  id: 'firecrawl',
  name: 'Firecrawl',
  needs,
  async search({ query, limit, recent }, { key, reach }) {
    const data = await readAnswer(await reach('https://api.firecrawl.dev/v2/search', ask(key, { query, limit, ...(recent === undefined ? {} : { tbs: `qdr:${recent.charAt(0)}` }) })), 'Firecrawl') as { data?: { web?: { title?: string, url?: string, description?: string }[] } }
    return (data.data?.web ?? []).slice(0, limit).map(item => ({ title: item.title ?? '', url: item.url ?? '', extract: item.description ?? '' }))
  },
}

export const firecrawlReader: PageReader = {
  id: 'firecrawl',
  name: 'Firecrawl',
  needs,
  async read(url, { key, reach }) {
    const { data } = await readAnswer(await reach('https://api.firecrawl.dev/v2/scrape', ask(key, { url, formats: ['markdown'] })), 'Firecrawl') as { data?: { markdown?: string, metadata?: { title?: string | string[], statusCode?: number } } }
    const text = data?.markdown ?? ''
    if (text.trim() === '' || (data?.metadata?.statusCode ?? 200) >= 400) return undefined
    const { title } = data?.metadata ?? {}
    return { title: (Array.isArray(title) ? title[0] : title) ?? '', text }
  },
}

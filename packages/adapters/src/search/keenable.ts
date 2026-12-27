/** Keenable, with an index of its own. It searches and reads pages, also without a key, and with a free one there is more of it. */

import { Refusal } from '@nyx-os/kernel'
import { readAnswer, type PageReader, type Recent, type SearchMaker } from '@nyx-os/slots'

const needs = { name: 'KEENABLE_API_KEY', label: 'Keenable', isFree: true, isOptional: true, page: 'https://app.keenable.ai', about: 'Works without a key. With a free one she gets 100,000 searches a month.' }

/** Without a key it wants to know what kind of program asks. This says nothing about the owner or the server. */
const TITLE = 'Personal assistant'
const SINCE: Readonly<Record<Recent, string>> = { day: '1d', week: '7d', month: '1mo', year: '1y' }

const ask = (what: 'search' | 'fetch', key: string, body: object): [string, RequestInit] => [
  `https://api.keenable.ai/v1/${what}${key === '' ? '/public' : ''}`,
  { method: 'POST', headers: { 'content-type': 'application/json', ...(key === '' ? { 'x-keenable-title': TITLE } : { 'x-api-key': key }) }, body: JSON.stringify(body) },
]

export const keenable: SearchMaker = {
  id: 'keenable',
  name: 'Keenable',
  needs,
  async search({ query, limit, recent }, { key, reach }) {
    // It would mix in cards that it writes itself, and those are no source.
    const body = { query, max_results: limit, snippet_max_length: 600, disable_cards: true, ...(recent === undefined ? {} : { published_after: SINCE[recent] }) }
    const response = await openly(await reach(...ask('search', key, body)))
    if (response === undefined) return []
    const data = await readAnswer(response, 'Keenable', key !== '') as { results?: { title?: string, url?: string, snippet?: string, published_at?: string }[] }
    return (data.results ?? []).slice(0, limit).map(item => ({ title: item.title ?? '', url: item.url ?? '', extract: item.snippet ?? '', ...(item.published_at ? { date: item.published_at.slice(0, 10) } : {}) }))
  },
}

/** What it says about the page, and not about the one who asks. */
const ABOUT_THE_PAGE = /^(?:target_|page_not_found|content_not_|private_url_|public_domain_requires_)/

/** Its answer, or nothing when only the page can't be read. It reads one for a search too, when the words are an address, and its refusal then looks like one of the key. */
async function openly(response: Response): Promise<Response | undefined> {
  if (response.ok) return response
  const said = await response.text()
  return ABOUT_THE_PAGE.test(codeIn(said)) ? undefined : new Response(said, { status: response.status, headers: response.headers })
}

export const keenableReader: PageReader = {
  id: 'keenable',
  name: 'Keenable',
  needs,
  async read(url, { key, reach }) {
    const response = await openly(await reach(...ask('fetch', key, { urls: [url], content: { max_chars: 400_000 } })))
    if (response === undefined) return undefined
    if (response.status === 429) throw new Refusal('Keenable read too many pages for now.', { waitMs: 1000 * (Number(response.headers.get('retry-after')) || 0) })
    const data = await readAnswer(response, 'Keenable', key !== '') as { results?: { status?: string, title?: string, content?: string }[] }
    const [page] = data.results ?? []
    return page?.status !== undefined && page.status !== 'ok' || !page?.content?.trim() ? undefined : { title: page.title ?? '', text: page.content }
  },
}

function codeIn(text: string): string {
  try { return String((JSON.parse(text) as { code?: string }).code ?? '') } catch { return '' }
}

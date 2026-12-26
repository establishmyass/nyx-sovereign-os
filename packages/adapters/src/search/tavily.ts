/** Tavily, made for AI. It searches, and reads pages that turn a server away. */

import { readAnswer, type PageReader, type SearchMaker } from '@nyx-os/slots'

const needs = { name: 'TAVILY_API_KEY', label: 'Tavily', isFree: true, page: 'https://app.tavily.com', about: '1,000 searches a month are free, and it asks for no card.' }
const ask = (key: string, body: object): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) })

export const tavily: SearchMaker = {
  id: 'tavily',
  name: 'Tavily',
  needs,
  async search({ query, limit, recent }, { key, reach }) {
    const data = await readAnswer(await reach('https://api.tavily.com/search', ask(key, { query, max_results: limit, ...(recent === undefined ? {} : { time_range: recent }) })), 'Tavily') as { results?: { title?: string, url?: string, content?: string, published_date?: string }[] }
    return (data.results ?? []).slice(0, limit).map(item => ({ title: item.title ?? '', url: item.url ?? '', extract: item.content ?? '', ...(item.published_date ? { date: item.published_date } : {}) }))
  },
}

export const tavilyReader: PageReader = {
  id: 'tavily',
  name: 'Tavily',
  needs,
  async read(url, { key, reach }) {
    const data = await readAnswer(await reach('https://api.tavily.com/extract', ask(key, { urls: [url], format: 'markdown' })), 'Tavily') as { results?: { raw_content?: string }[] }
    const text = data.results?.[0]?.raw_content ?? ''
    return text.trim() === '' ? undefined : { title: '', text }
  },
}

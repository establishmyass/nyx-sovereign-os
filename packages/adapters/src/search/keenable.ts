/**
 * Keenable AI-native web search & clean page fetch (`/v1/search`, `/v1/fetch`).
 * Works keyless by default (public tier) and unlocks 100k free/mo with `KEENABLE_API_KEY`.
 * @module @nyx-os/adapters/search/keenable
 */

import { readAnswer, type PageReader, type SearchMaker } from '@nyx-os/slots'

const needs = {
  name: 'KEENABLE_API_KEY',
  label: 'Keenable',
  isFree: true,
  page: 'https://keenable.ai/pricing',
  about: 'Keyless public default; optional free key unlocks 100,000 searches/month.',
}

const headersFor = (key: string): Record<string, string> => ({
  'content-type': 'application/json',
  ...(key.trim() !== '' ? { authorization: `Bearer ${key.trim()}` } : {}),
})

export const keenable: SearchMaker = {
  id: 'keenable',
  name: 'Keenable',
  needs,
  async search({ query, limit, recent }, { key, reach }) {
    const body = {
      query,
      max_results: limit,
      ...(recent === undefined ? {} : { recency: recent }),
    }
    const data = await readAnswer(
      await reach('https://api.keenable.ai/v1/search', {
        method: 'POST',
        headers: headersFor(key),
        body: JSON.stringify(body),
      }),
      'Keenable',
    ) as { results?: { title?: string, url?: string, snippet?: string, content?: string, published_at?: string }[] }
    return (data.results ?? []).slice(0, limit).map(item => ({
      title: item.title ?? '',
      url: item.url ?? '',
      extract: item.content ?? item.snippet ?? '',
      ...(item.published_at ? { date: item.published_at } : {}),
    }))
  },
}

export const keenableReader: PageReader = {
  id: 'keenable',
  name: 'Keenable',
  needs,
  async read(url, { key, reach }) {
    const data = await readAnswer(
      await reach('https://api.keenable.ai/v1/fetch', {
        method: 'POST',
        headers: headersFor(key),
        body: JSON.stringify({ url, format: 'markdown' }),
      }),
      'Keenable',
    ) as { title?: string, markdown?: string, content?: string }
    const text = (data.markdown ?? data.content ?? '').trim()
    return text === '' ? undefined : { title: data.title ?? '', text }
  },
}

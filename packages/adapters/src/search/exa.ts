/** Exa, which finds pages by what they are about and not only by their words. */

import { readAnswer, type Recent, type SearchMaker } from '@nyx-os/slots'

const DAYS: Readonly<Record<Recent, number>> = { day: 1, week: 7, month: 31, year: 366 }

export const exa: SearchMaker = {
  id: 'exa',
  name: 'Exa',
  needs: { name: 'EXA_API_KEY', label: 'Exa', page: 'https://dashboard.exa.ai/api-keys', about: 'Finds pages by what they are about. Good for people, companies and papers.' },
  async search({ query, limit, recent }, { key, reach }) {
    const data = await readAnswer(await reach('https://api.exa.ai/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify({ query, numResults: limit, contents: { highlights: true }, ...(recent === undefined ? {} : { startPublishedDate: new Date(Date.now() - DAYS[recent] * 86_400_000).toISOString() }) }),
    }), 'Exa') as { results?: { title?: string | null, url?: string, highlights?: string[], publishedDate?: string | null }[] }
    return (data.results ?? []).slice(0, limit).map(item => ({ title: item.title ?? '', url: item.url ?? '', extract: (item.highlights ?? []).slice(0, 3).join(' … '), ...(item.publishedDate ? { date: item.publishedDate.slice(0, 10) } : {}) }))
  },
}

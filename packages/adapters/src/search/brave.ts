/** Brave Search, with an index of its own. */

import { plainText } from '@nyx-os/kernel'
import { readAnswer, type SearchMaker } from '@nyx-os/slots'

export const brave: SearchMaker = {
  id: 'brave',
  name: 'Brave',
  needs: { name: 'BRAVE_API_KEY', label: 'Brave Search', page: 'https://api-dashboard.search.brave.com', about: 'An index of its own. About 1,000 searches a month are covered by its free credit.' },
  async search({ query, limit, recent }, { key, reach }) {
    const params = new URLSearchParams({ q: query, count: String(limit), extra_snippets: 'true', ...(recent === undefined ? {} : { freshness: `p${recent.charAt(0)}` }) })
    const data = await readAnswer(await reach(`https://api.search.brave.com/res/v1/web/search?${params}`, { headers: { 'X-Subscription-Token': key, accept: 'application/json' } }), 'Brave') as {
      web?: { results?: { title?: string, url?: string, description?: string, extra_snippets?: string[], page_age?: string }[] }
    }
    return (data.web?.results ?? []).slice(0, limit).map(item => ({
      title: plainText(item.title ?? ''), url: item.url ?? '', extract: plainText([item.description ?? '', ...(item.extra_snippets ?? []).slice(0, 2)].join(' … ')), ...(item.page_age ? { date: item.page_age.slice(0, 10) } : {}),
    }))
  },
}

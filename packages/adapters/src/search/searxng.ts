/** A search program that the owner runs on a computer of their own. */

import { readAnswer, type SearchMaker } from '@nyx-os/slots'

export const searxng: SearchMaker = {
  id: 'searxng',
  name: 'your own search server',
  needs: { name: 'SEARXNG_URL', label: 'Your own SearXNG server', about: 'The most private way, if you run one already.' },
  async search({ query, limit, recent }, { key, reach }) {
    const url = new URL('search', key.endsWith('/') ? key : `${key}/`)
    url.search = new URLSearchParams({ q: query, format: 'json', ...(recent === undefined ? {} : { time_range: recent }) }).toString()
    // A name and a password in the address go into a header, so that no message about this address holds them.
    const who = url.username === '' && url.password === '' ? undefined : `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')}`
    url.username = ''
    url.password = ''
    const response = await reach(url.href, who === undefined ? {} : { headers: { authorization: who } })
    // It refuses the form that programs read, until its settings allow it.
    if (response.status === 403) throw new Error('Your search server doesn\'t allow the format "json" yet. Add json under search, formats in its settings.yml, and restart it.')
    const data = await readAnswer(response, 'Your search server') as { results?: { title?: string, url?: string, content?: string, publishedDate?: string }[] }
    return (data.results ?? []).slice(0, limit).map(item => ({ title: item.title ?? '', url: item.url ?? '', extract: item.content ?? '', ...(item.publishedDate ? { date: item.publishedDate.slice(0, 10) } : {}) }))
  },
}

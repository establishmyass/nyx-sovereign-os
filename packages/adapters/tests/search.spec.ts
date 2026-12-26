import { describe, expect, it } from 'vitest'
import { trySearchKey, searchChoices, type Reach } from '@nyx-os/slots'
import { PAGE_READERS, SEARCH_MAKERS } from '../src/index.ts'

/** What each service answers, in the form that its own documentation shows. */
const ANSWERS: Readonly<Record<string, { url: RegExp, isSent: (init: RequestInit, url: URL) => boolean, answer: () => Response, found: object }>> = {
  keenable: {
    url: /^https:\/\/api\.keenable\.ai\/v1\/search$/, isSent: (init) => { const body = JSON.parse(String(init.body)); return (init.headers as Record<string, string>).authorization === 'Bearer a-key' && body.query === 'tea shops' && body.max_results === 3 && body.recency === 'week' },
    answer: () => Response.json({ results: [{ title: 'Tea', url: 'https://tea.example/', content: 'Green tea', published_at: '2026-12-20' }] }),
    found: { title: 'Tea', url: 'https://tea.example/', extract: 'Green tea', date: '2026-12-20' },
  },
  searxng: {
    url: /^http:\/\/search\.home\/search\?/, isSent: (_init, url) => url.searchParams.get('q') === 'tea shops' && url.searchParams.get('time_range') === 'week',
    answer: () => Response.json({ results: [{ title: 'Tea', url: 'https://tea.example/', content: 'Green tea', publishedDate: '2026-12-20T10:00:00' }] }),
    found: { title: 'Tea', url: 'https://tea.example/', extract: 'Green tea', date: '2026-12-20' },
  },
  brave: {
    url: /^https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search\?/, isSent: (init, url) => (init.headers as Record<string, string>)['X-Subscription-Token'] === 'a-key' && url.searchParams.get('freshness') === 'pw',
    answer: () => Response.json({ web: { results: [{ title: '<b>Tea</b>', url: 'https://tea.example/', description: 'Green &amp; black', page_age: '2026-12-20T00:00:00' }] } }),
    found: { title: 'Tea', url: 'https://tea.example/', extract: 'Green & black', date: '2026-12-20' },
  },
  tavily: {
    url: /^https:\/\/api\.tavily\.com\/search$/, isSent: init => (init.headers as Record<string, string>).authorization === 'Bearer a-key' && JSON.parse(String(init.body)).time_range === 'week',
    answer: () => Response.json({ results: [{ title: 'Tea', url: 'https://tea.example/', content: 'Green tea' }] }),
    found: { title: 'Tea', url: 'https://tea.example/', extract: 'Green tea' },
  },
  exa: {
    url: /^https:\/\/api\.exa\.ai\/search$/, isSent: (init) => { const body = JSON.parse(String(init.body)); return (init.headers as Record<string, string>)['x-api-key'] === 'a-key' && body.numResults === 3 && body.contents.highlights === true && Math.abs(Date.now() - 7 * 86_400_000 - Date.parse(body.startPublishedDate)) < 60_000 },
    answer: () => Response.json({ results: [{ title: null, url: 'https://tea.example/', highlights: ['Green tea', 'Black tea'], publishedDate: '2026-12-20T00:00:00.000Z' }] }),
    found: { title: '', url: 'https://tea.example/', extract: 'Green tea … Black tea', date: '2026-12-20' },
  },
  firecrawl: {
    url: /^https:\/\/api\.firecrawl\.dev\/v2\/search$/, isSent: init => (init.headers as Record<string, string>).authorization === 'Bearer a-key' && JSON.parse(String(init.body)).tbs === 'qdr:w',
    answer: () => Response.json({ success: true, data: { web: [{ title: 'Tea', url: 'https://tea.example/', description: 'Green tea' }] } }),
    found: { title: 'Tea', url: 'https://tea.example/', extract: 'Green tea' },
  },
  duckduckgo: {
    url: /^https:\/\/html\.duckduckgo\.com\/html\/$/, isSent: init => String(init.body) === 'q=tea+shops&df=w',
    answer: () => new Response('<div class="result web-result"><a class="result__a" href="https://tea.example/">Tea</a><a class="result__snippet" href="x">Green tea</a></div>'),
    found: { title: 'Tea', url: 'https://tea.example/', extract: 'Green tea' },
  },
}

describe.each(SEARCH_MAKERS.map(maker => [maker.name, maker] as const))('%s fills the slot for searching', (_name, maker) => {
  const { url, isSent, answer, found } = ANSWERS[maker.id]!
  const key = maker.needs === undefined ? '' : maker.needs.page === undefined ? 'http://search.home' : 'a-key'
  const question = { query: 'tea shops', limit: 3, recent: 'week' } as const

  it('asks in the form of its service, and brings pages in the one form that she knows', async () => {
    const calls: [string, RequestInit][] = []
    const reach: Reach = async (address, init = {}) => { calls.push([address, init]); return answer() }
    expect(await maker.search(question, { key, reach })).toEqual([found])
    expect(calls).toHaveLength(1)
    expect(calls[0]![0]).toMatch(url)
    expect(isSent(calls[0]![1], new URL(calls[0]![0])), JSON.stringify(calls[0])).toBe(true)
    // A key stands in a header, never in an address that a log could keep.
    if (key === 'a-key') expect(calls[0]![0]).not.toContain(key)
  })

  it('asks for all days without a wish', async () => {
    const bodies: string[] = []
    await maker.search({ ...question, recent: undefined }, { key, reach: async (address, init = {}) => { bodies.push(`${address} ${String(init.body)}`); return answer() } })
    expect(bodies[0]).not.toMatch(/time_range|freshness|startPublished|tbs|df=|recency/)
  })

  it.each([[401, /refused the key|format "json"|DuckDuckGo/], [403, /refused the key|format "json"|DuckDuckGo/], [429, /too many searches|DuckDuckGo/], [402, /no credit|DuckDuckGo/], [500, /answered with 500|DuckDuckGo/]])('says in plain words what a %i means', async (status, words) => {
    await expect(maker.search(question, { key, reach: async () => new Response('no', { status }) })).rejects.toThrow(words)
  })

  it('finds nothing where nothing is', async () => {
    const empty = maker.id === 'duckduckgo' ? new Response('<div class="no-results">No results.</div>') : Response.json({ data: {} })
    expect(await maker.search(question, { key, reach: async () => empty })).toEqual([])
  })
})

it('keeps the name and password of the owner\'s own search server out of its address', async () => {
  const calls: [string, RequestInit | undefined][] = []
  const searxng = SEARCH_MAKERS.find(({ id }) => id === 'searxng')!
  await searxng.search({ query: 'tea', limit: 3, recent: undefined }, { key: 'http://sam:p%40ss@search.home/', reach: async (url, init) => { calls.push([url, init]); return Response.json({ results: [] }) } })
  expect(calls).toEqual([['http://search.home/search?q=tea&format=json', { headers: { authorization: `Basic ${Buffer.from('sam:p@ss').toString('base64')}` } }]])
})

describe('the services that read a page', () => {
  it.each([
    ['keenable', { title: 'Tea shop', markdown: '# Tea\nGreen' }, { title: 'Tea shop', text: '# Tea\nGreen' }],
    ['keenable', { title: 'Tea shop', markdown: '' }, undefined],
    ['firecrawl', { data: { markdown: '# Tea\nGreen', metadata: { title: 'Tea shop', statusCode: 200 } } }, { title: 'Tea shop', text: '# Tea\nGreen' }],
    ['firecrawl', { data: { markdown: 'Not found', metadata: { statusCode: 404 } } }, undefined],
    ['firecrawl', { success: false }, undefined],
    ['tavily', { results: [{ url: 'x', raw_content: '# Tea' }], failed_results: [] }, { title: '', text: '# Tea' }],
    ['tavily', { results: [], failed_results: [{ url: 'x', error: 'no' }] }, undefined],
  ])('%s', async (id, body, page) => {
    const sent: unknown[] = []
    const reader = PAGE_READERS.find(item => item.id === id)!
    expect(await reader.read('https://tea.example/', { key: 'a-key', reach: async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return Response.json(body) } })).toEqual(page)
    expect(JSON.stringify(sent)).toContain('https://tea.example/')
  })
})

it('searches and reads with Keenable without a key too', async () => {
  const sent: RequestInit[] = []
  const reach = (answer: object): Reach => async (_url, init = {}) => { sent.push(init); return Response.json(answer) }
  const [maker, reader] = [SEARCH_MAKERS.find(({ id }) => id === 'keenable')!, PAGE_READERS.find(({ id }) => id === 'keenable')!]
  expect(await maker.search({ query: 'tea', limit: 3, recent: undefined }, { key: '', reach: reach({ results: [{ title: 'Tea', url: 'https://tea.example/', snippet: 'Green tea' }] }) })).toMatchObject([{ title: 'Tea', extract: 'Green tea' }])
  expect(await reader.read('https://tea.example/', { key: '', reach: reach({ title: 'Tea', markdown: '# Tea' }) })).toEqual({ title: 'Tea', text: '# Tea' })
  expect(sent.map(({ headers }) => Object.keys(headers ?? {}).filter(name => name.toLowerCase() === 'authorization'))).toEqual([[], []])
})

it('offers the owner first what is free, and tries a key without anything else answering for it', async () => {
  expect(searchChoices(SEARCH_MAKERS).map(({ name }) => name)).toEqual(['KEENABLE_API_KEY', 'TAVILY_API_KEY', 'FIRECRAWL_API_KEY', 'BRAVE_API_KEY', 'EXA_API_KEY', 'SEARXNG_URL'])
  expect((await trySearchKey(SEARCH_MAKERS, 'SEARXNG_URL', 'http://127.0.0.1:9/')).works).toBe(false)
})

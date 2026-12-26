import { describe, expect, it } from 'vitest'
import { mergeFound, trySearchKey, searchChoices, type FoundPage, type Reach } from '@nyx-os/slots'
import { PAGE_READERS, SEARCH_MAKERS } from '../src/index.ts'

/** What each service answers, in the form that its own documentation shows. */
const ANSWERS: Readonly<Record<string, { url: RegExp, isSent: (init: RequestInit, url: URL) => boolean, answer: () => Response, found: object }>> = {
  keenable: {
    // It refuses a field that it doesn't know, so the whole body counts.
    url: /^https:\/\/api\.keenable\.ai\/v1\/search$/, isSent: init => (init.headers as Record<string, string>)['x-api-key'] === 'a-key' && String(init.body) === JSON.stringify({ query: 'tea shops', max_results: 3, snippet_max_length: 600, disable_cards: true, published_after: '7d' }),
    answer: () => Response.json({ query: 'tea shops', mode: 'pro', results: [{ title: 'Tea', url: 'https://tea.example/', snippet: 'Green tea', published_at: '2026-12-20T00:00:00Z', acquired_at: '2026-12-21T08:57:22Z' }] }),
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
    expect(bodies[0]).not.toMatch(/time_range|freshness|startPublished|tbs|df=|published_after/)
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
    ['keenable', { status: 'ok', results: [{ status: 'ok', url: 'x', title: 'Tea shop', content: '# Tea\nGreen', truncated: false }] }, { title: 'Tea shop', text: '# Tea\nGreen' }],
    ['keenable', { status: 'failed', results: [{ status: 'no_content', url: 'x', error: { status: 404, code: 'page_not_found' } }] }, undefined],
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

describe('Keenable', () => {
  const by = (id: 'search' | 'fetch', key: string, answer: () => Response) => {
    const calls: { url: string, headers: Record<string, string>, body: any }[] = []
    const reach: Reach = async (url, init = {}) => { calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) }); return answer() }
    const work = id === 'search' ? SEARCH_MAKERS.find(item => item.id === 'keenable')!.search({ query: 'tea', limit: 3, recent: 'month' }, { key, reach }) : PAGE_READERS.find(item => item.id === 'keenable')!.read('https://tea.example/', { key, reach })
    return { calls, work }
  }

  it('works without a key, and says nothing there about the owner or the server', async () => {
    for (const id of ['search', 'fetch'] as const) {
      const { calls, work } = by(id, '', () => Response.json({ results: [{ status: 'ok', title: 'Tea', url: 'https://tea.example/', content: 'Green', snippet: 'Green' }] }))
      await work
      expect(calls).toMatchObject([{ url: `https://api.keenable.ai/v1/${id}/public`, headers: { 'x-keenable-title': 'Personal assistant' } }])
      expect(Object.keys(calls[0]!.headers).sort()).toEqual(['content-type', 'x-keenable-title'])
    }
    expect(by('fetch', 'a-key', () => Response.json({})).calls[0]).toMatchObject({ url: 'https://api.keenable.ai/v1/fetch', headers: { 'x-api-key': 'a-key' }, body: { urls: ['https://tea.example/'] } })
    await expect(by('search', '', () => new Response('{}', { status: 401 })).work).rejects.toThrow('Keenable wants a key for this.')
  })

  it('doesn\'t take a page that can\'t be read for a refused key, and passes on how long it wants to rest', async () => {
    expect(await by('fetch', 'a-key', () => Response.json({ code: 'target_blocked' }, { status: 403 })).work).toBeUndefined()
    // Also when she searches for an address, which it then tries to read.
    expect(await by('search', 'a-key', () => Response.json({ code: 'target_blocked' }, { status: 403 })).work).toEqual([])
    await expect(by('search', 'a-key', () => Response.json({ code: 'invalid_api_key' }, { status: 401 })).work).rejects.toMatchObject({ isForOwner: true })
    await expect(by('fetch', 'a-key', () => Response.json({ code: 'invalid_api_key' }, { status: 401 })).work).rejects.toMatchObject({ message: 'Keenable refused the key.', isForOwner: true })
    await expect(by('search', '', () => Response.json({ code: 'public_rate_limit_hourly' }, { status: 429, headers: { 'retry-after': '1800' } })).work).rejects.toMatchObject({ waitMs: 1_800_000, isForOwner: false })
  })
})

it('makes one list out of several searches, without doubles, and what two of them found comes first', () => {
  const page = (url: string, extract = ''): FoundPage => ({ title: url, url, extract })
  const lists = [[page('https://a.example/'), page('https://both.example/x', 'short')], [page('https://b.example/'), page('http://www.both.example/x/#part', 'a longer extract')]]
  expect(mergeFound(lists).map(({ url, extract }) => [url, extract])).toEqual([['http://www.both.example/x/#part', 'a longer extract'], ['https://a.example/', ''], ['https://b.example/', '']])
  expect(mergeFound([[page('https://a.example/'), page('https://b.example/'), page('https://c.example/')]]).map(({ url }) => url)).toEqual(['https://a.example/', 'https://b.example/', 'https://c.example/'])
})

it('offers the owner first what is free, and tries a key without anything else answering for it', async () => {
  expect(searchChoices(SEARCH_MAKERS).map(({ name }) => name)).toEqual(['KEENABLE_API_KEY', 'TAVILY_API_KEY', 'FIRECRAWL_API_KEY', 'BRAVE_API_KEY', 'EXA_API_KEY', 'SEARXNG_URL'])
  expect((await trySearchKey(SEARCH_MAKERS, 'SEARXNG_URL', 'http://127.0.0.1:9/')).works).toBe(false)
})

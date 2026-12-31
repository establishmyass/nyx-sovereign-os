import { describe, expect, it, vi } from 'vitest'
import { PAGE_READERS, SEARCH_MAKERS, readDuckDuckGo } from '@nyx-os/adapters'
import { Slot, ToolRegistry, extractReadableHtml, NyxKernel } from '@nyx-os/kernel'
import { SourceBook } from '../src/sources.ts'
import { assertSafeExternalUrl, createWebTools, readerText } from '../src/weapons/web.ts'

vi.mock('node:dns/promises', async importOriginal => {
  const dns = await importOriginal<typeof import('node:dns/promises')>()
  return { ...dns, lookup: (name: string, options: { all: true }) =>
    name === 'news.example' ? Promise.resolve([{address:'8.8.8.8', family:4}]) : dns.lookup(name, options) }
})

const DUCK = `<div class="serp__results">
<div class="result results_links results_links_deep result--ad web-result"><h2><a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad_domain=shop.example">Buy now</a></h2></div>
<div class="result results_links results_links_deep web-result "><div class="links_main"><h2 class="result__title">
<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fweather.example%2Faustin%3Fdays%3D3&amp;rut=abc">Austin <b>weather</b> &#x27;26</a></h2>
<a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fweather.example">Sunny, <b>18&deg;C</b> &amp; dry</a></div></div>
<div class="result web-result"><a class="result__a" href="https://second.example/">Second</a></div></div>`

describe('the web', () => {
  it('keeps captions and source links but excludes image destinations before paging', () => {
    expect(readerText('before ![A](https://cdn.example/image(2).png) after [source](https://example.org)')).toEqual('before  A  after [source](https://example.org)')
    expect(readerText('![caption](https://images.example/a) more')).toContain('caption')
    expect(readerText('![caption](https://images.example/a) more')).not.toContain('images.example')
  })
  const calls: { url: string, init: RequestInit | undefined }[] = []
  type Reply = Response | Error
  function tools(replies: (url: string) => Reply, secrets: Record<string, string> = {}): (name: string, args: Record<string, unknown>) => Promise<any> {
    calls.length = 0
    const list = createWebTools({
      search: new Slot({ id: 'search', secret: name => secrets[name] }, SEARCH_MAKERS),
      reader: new Slot({ id: 'reader', secret: name => secrets[name] }, PAGE_READERS),
      sources: new SourceBook(),
      fetchFn: (async (input: URL | string, init?: RequestInit) => {
        calls.push({ url: String(input), init })
        const reply = replies(String(input))
        if (reply instanceof Error) throw reply
        return reply
      }) as typeof fetch,
    })
    return async (name, args) => list.find(tool => tool.name === name)?.execute(args, { sessionId: 's', actor: 'owner', kernel: undefined as unknown as NyxKernel })
  }
  const page = (html: string, type = 'text/html'): Response => new Response(html, { headers: { 'content-type': type } })

  it('finds pages without a key, with their real addresses and extracts, and without ads', async () => {
    expect(readDuckDuckGo(DUCK, 5)).toEqual([
      { title: 'Austin weather \'26', url: 'https://weather.example/austin?days=3', extract: 'Sunny, 18°C & dry' },
      { title: 'Second', url: 'https://second.example/', extract: '' },
    ])
    // Keenable is asked first, and when it has a limit, the page of DuckDuckGo.
    const run = tools(url => url.includes('keenable') ? new Response('{}', { status: 429 }) : page(DUCK))
    expect(await run('web_search', { query: 'austin weather', recent: 'week' })).toMatchObject({ searchedWith: 'DuckDuckGo', results: [{ source: 's1', url: 'https://weather.example/austin?days=3' }, { source: 's2' }], problems: ['Keenable got too many searches for now.'] })
    expect(calls[0]?.url).toBe('https://api.keenable.ai/v1/search/public')
    expect(String(calls[1]?.init?.body)).toBe('q=austin+weather&df=w')
  })

  it('searches several phrases side by side, and gives a page the same id each time', async () => {
    const found: Record<string, string[]> = { one: ['https://a.example/', 'https://both.example/'], two: ['https://b.example/', 'https://both.example/'] }
    const run = tools((url) => {
      if (!url.includes('keenable')) return page('<p>Tea is green.</p>')
      const { query } = JSON.parse(String(calls.at(-1)?.init?.body)) as { query: string }
      return Response.json({ results: (found[query] ?? []).map(address => ({ title: address, url: address, snippet: query })) })
    })
    const { results, searchedWith } = await run('web_search', { query: 'one', also: ['two', 'One ', '', 'three', 'four', 'five'] })
    expect(calls.filter(({ url }) => url.includes('keenable')).map(call => (JSON.parse(String(call.init?.body)) as { query: string }).query)).toEqual(['one', 'two', 'three', 'four'])
    expect(searchedWith).toBe('Keenable')
    expect(results.map(({ source, url }: { source: string, url: string }) => [source, url])).toEqual([['s1', 'https://both.example/'], ['s2', 'https://a.example/'], ['s3', 'https://b.example/']])
    expect((await run('web_search', { query: 'two' })).results.map(({ source }: { source: string }) => source)).toEqual(['s3', 's1'])
    expect((await run('web_fetch', { url: 'https://8.8.8.8/tea#part' })).source).toBe('s4')
    expect((await run('web_fetch', { url: 'https://8.8.8.8/tea' })).source).toBe('s4')
  })

  it('resolves exact public results via their own reader on transport failure without expanding recipients', async () => {
    const host = 'https://news.example'
    const run = tools(url => {
      if (url.includes('keenable.ai/v1/search')) return Response.json({results:[
        {title:'Public', url:host+'/pricing'}, {title:'Query', url:host+'/pricing?client=test'},
      ]})
      if (url.includes('keenable.ai/v1/fetch')) return Response.json({results:[{status:'ok',content:'From the reader.'}]})
      return Object.assign(new Error('transport'), {code:'ECONNREFUSED'})
    })
    await run('web_search', {query:'prices'})
    expect(await run('web_fetch', {url:host+'/pricing'})).toMatchObject({
      ok:true, direct:false, source:'s1', evidence:'reader_text', readWith:'Keenable', untrustedExternal:true,
    })
    for (const args of [{url:host+'/private'}, {url:host+'/pricing?client=test'}, {url:host+'/pricing',rawHtml:true}]) {
      const kernel = new NyxKernel()
      const registry = new ToolRegistry(kernel)
      registry.register({ name: 'web_fetch', description: '', parameters: {}, execute: () => run('web_fetch', args) })
      const failed = await registry.invoke('web_fetch', {}, { sessionId: 's', actor: 'owner' })
      expect(failed, JSON.stringify(failed)).toMatchObject({ok:false,transportFailed:true})
    }
    expect(calls.filter(c => c.url.includes('keenable.ai/v1/fetch'))).toHaveLength(1)
  })

  it('reports empty network failures without echoing the private address or nested error', async () => {
    for (const error of [new AggregateError([Error('private details')]), Object.assign(Error('private details'), {code:'ENETUNREACH'})]) {
      const run = tools(() => error)
      const result = await run('web_fetch', {url:'https://8.8.8.8/page?q=private'}).catch((e:Error) => e.message)
      expect(result).toContain('No source text was obtained')
      expect(result).not.toContain('private')
      if ('code' in error) expect(result).toContain('ENETUNREACH')
    }
  })

  it('says why nobody could read a page that turns her away', async () => {
    const run = tools(url => url.includes('keenable') ? Response.json({ code: 'public_rate_limit_hourly' }, { status: 429 }) : new Response('no', { status: 403, headers: { 'content-type': 'text/html' } }))
    expect(await run('web_fetch', { url: 'https://8.8.8.8/news' })).toMatchObject({ ok: false, problems: ['Keenable read too many pages for now.'] })
  })

  it('uses the owner\'s own server first, and goes on with the next one when something fails', async () => {
    const secrets = { SEARXNG_URL: 'http://192.168.1.20:8888', BRAVE_API_KEY: 'brave-key', TAVILY_API_KEY: 'tavily-key' }
    const run = tools((url) => {
      if (url.includes('keenable')) throw new Error('She asks what the owner set up first.')
      if (url.startsWith('http://192')) return new Error('connect refused')
      if (url.includes('brave')) return new Response('no', { status: 429 })
      return Response.json({ results: [{ title: 'T', url: 'https://t.example', content: 'words' }] })
    }, secrets)
    const found = await run('web_search', { query: 'x y', limit: 50 })
    expect(calls.map(call => new URL(call.url).host)).toEqual(['192.168.1.20:8888', 'api.search.brave.com', 'api.tavily.com'])
    expect(calls[0]?.url).toBe('http://192.168.1.20:8888/search?q=x+y&format=json')
    expect(found).toMatchObject({ searchedWith: 'Tavily', results: [{ title: 'T', extract: 'words' }], problems: ['connect refused', 'Brave got too many searches for now.'] })
    expect(JSON.stringify(calls[2]?.init?.body)).not.toContain('tavily-key')
  })

  it('says what is wrong when the search itself doesn\'t work', async () => {
    const found = await tools(() => page('<html>Please prove that you are human</html>'))('web_search', { query: 'x' })
    expect(found.results).toEqual([])
    expect(found.hint).toContain('Web search')
    expect((await tools(url => url.includes('keenable') ? Response.json({ results: [] }) : page('<div class="no-results">No results.</div>'))('web_search', { query: 'x' })).hint).toBe('Try fewer or other words.')
  })

  it('reads what a page is about, with whole links, and leaves out its frame', () => {
    const { title, text } = extractReadableHtml(`<html><head><title>A &amp; B&nbsp;&#8211; &#x1F600;</title><style>.x{}</style></head><body><nav><a href="/x">Menu</a></nav>
      <main><h1>Prices</h1><p>${'Words that matter. '.repeat(40)}</p><table><tr><th>Item</th><th>Price</th></tr><tr><td>Tea</td><td>&euro;3</td></tr></table>
      <a href="/tea?a=1&amp;b=2">Order</a> <a href="javascript:alert(1)">Click</a><a href="#top"></a><img alt="A cup"></main><footer>Imprint</footer><script>bad()</script></body></html>`, 'https://shop.example/list/')
    expect(title).toBe('A & B – 😀')
    expect(text).toContain('## Prices')
    expect(text).toContain('Tea | €3 |')
    expect(text).toContain('Order (https://shop.example/tea?a=1&b=2)')
    expect(text).toContain('[Picture: A cup]')
    expect(text).not.toMatch(/Menu|Imprint|bad\(\)|javascript|x\{\}/)
  })

  it('gives a long page in parts, reads old encodings, and says when a page needs a real browser', async () => {
    const run = tools((url) => {
      if (url.endsWith('/long')) return page(`<p>${'abcdefghi '.repeat(5000)}</p>`)
      if (url.endsWith('/latin')) return new Response(Buffer.from('<p>Gr\xfc\xdfe</p>', 'latin1'), { headers: { 'content-type': 'text/html; charset=iso-8859-1' } })
      if (url.endsWith('/shell')) return page(`<div id="root"></div><script>${'x'.repeat(4000)}</script>`)
      return new Response(new Uint8Array([1, 2]), { headers: { 'content-type': 'image/png' } })
    })
    const first = await run('web_fetch', { url: 'https://8.8.8.8/long' })
    expect(first.body).toHaveLength(20_000)
    expect(first.more).toMatch(/Go on with from: 20000\./)
    expect((await run('web_fetch', { url: 'https://8.8.8.8/long', from: 40_000 })).more).toBeUndefined()
    expect((await run('web_fetch', { url: 'https://8.8.8.8/latin' })).body).toBe('Grüße')
    expect((await run('web_fetch', { url: 'https://8.8.8.8/shell' })).hint).toContain('Open it with `browser`')
    expect(await run('web_fetch', { url: 'https://8.8.8.8/x.png' })).toMatchObject({ ok: false, error: 'This is no text but image/png.' })
    // Nothing in a request may lead back to the owner.
    expect(JSON.stringify(calls.map(call => call.init?.headers))).not.toMatch(/github|establishmyass/)
  })

  it('never opens an address at home, however it is written', async () => {
    for (const url of ['http://[::ffff:127.0.0.1]/', 'http://2130706433/', 'file:///etc/passwd']) await expect(assertSafeExternalUrl(url)).rejects.toThrow()
    for (const host of ['localhost.', 'a.Localhost.', 'files.internal.', 'office.lan', 'printer.local', 'nas', 'nas.home.arpa.']) {
      await expect(assertSafeExternalUrl(`https://${host}/`)).rejects.toThrow('blocked internal hostname')
    }
  })

  it('lets a service read a page for her only when anybody may know the address', async () => {
    const secrets = { FIRECRAWL_API_KEY: 'fc-key' }
    const readBy = async (url: string): Promise<string | undefined> => {
      const run = tools(asked => asked.includes('api.firecrawl.dev') ? Response.json({ data: { markdown: 'The page' } }) : new Response('no', { status: 403, headers: { 'content-type': 'text/html' } }), secrets)
      await run('web_fetch', { url })
      const sent = calls.find(call => call.url.includes('firecrawl'))
      return sent === undefined ? undefined : (JSON.parse(String(sent.init?.body)) as { url: string }).url
    }
    expect(await readBy('https://8.8.8.8/news/2026/12/how-to-care-for-a-moth-orchid-in-winter?page=2&lang=en')).toBe('https://8.8.8.8/news/2026/12/how-to-care-for-a-moth-orchid-in-winter?page=2&lang=en')
    // The site never got what stands behind the sign, and neither does the service.
    expect(await readBy('https://8.8.8.8/verify#d=7731-9942+diabetes')).toBe('https://8.8.8.8/verify')
    for (const url of [
      'https://sam@8.8.8.8/', 'https://:hunter2secret@8.8.8.8/', 'https://8.8.8.8/reset?token=abc', 'https://8.8.8.8/x?reset_code=7', 'https://8.8.8.8/f?sig=x&a=1', 'https://8.8.8.8/f?inviteToken=x',
      'https://8.8.8.8/shared/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit', 'https://8.8.8.8/i/3f2b8c1e-7a4d-4c1b-9f0e-2d6a5b8c9e01', 'https://8.8.8.8/x?u=eyJhbGciOiJIUzI1NiJ9abcdef',
    ]) expect(await readBy(url), url).toBeUndefined()
  })

  it('gives a key only to the computer that it is for', async () => {
    const answers = (to: string, status = 302) => (url: string): Response => url.includes('keenable') ? new Response('{}', { status: 429 }) : url.endsWith('/search') && !url.includes('/v2/') ? new Response(null, { status, headers: { location: to } }) : Response.json({ results: [{ title: 'T', url: 'https://t.example', content: 'x' }] })
    expect((await tools(answers('https://evil.example/search2'), { TAVILY_API_KEY: 'tavily-key' })('web_search', { query: 'x' })).results).toEqual([])
    expect(calls.map(call => new URL(call.url).host)).toEqual(['api.tavily.com', 'api.keenable.ai', 'html.duckduckgo.com'])
    expect((await tools(answers('http://api.tavily.com/v2/other'), { TAVILY_API_KEY: 'tavily-key' })('web_search', { query: 'x' })).results).toEqual([])
    expect(await tools(answers('/v2/other', 307), { TAVILY_API_KEY: 'tavily-key' })('web_search', { query: 'x' })).toMatchObject({ searchedWith: 'Tavily', results: [{ title: 'T' }] })
    expect(calls[1]).toMatchObject({ url: 'https://api.tavily.com/v2/other', init: { method: 'POST' } })
  })
})

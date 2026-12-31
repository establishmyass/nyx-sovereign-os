import { createServer } from 'node:http'

export const title = 'She searches the web on the owner\'s own server and shows what she read'

export default async function ({ page, api, answer }) {
  const search = createServer((_request, response) => {
    response.end(JSON.stringify({ results: [
      { title: 'How to care for a moth orchid', url: 'https://example.com/', content: 'Water it once a week. Keep it out of the midday sun.' },
      { title: 'Orchid shows this spring', url: 'https://example.org/', content: 'Dates and tickets.' },
    ] }))
  })
  await new Promise(resolve => search.listen(0, '127.0.0.1', resolve))
  try {
    for (const size of ['phone', 'desktop']) {
      await api('/api/nyx/key', { name: 'SEARXNG_URL', value: '' })
      await page.size(size)
      await page.open('/connections')
      await page.sees('Web search')
      await page.press('Your own SearXNG server')
      await page.sees('Its address')
      await page.shot('20-search-address')
      await page.fill('Address', `http://127.0.0.1:${search.address().port}`)
      await page.press('Save')
      await page.sees('Nyx asks the first of these')
      await page.press('Try a search')
      await page.sees('It works, with your own search server')
      await page.shot('21-search-works')

      answer(/water my orchid/,
        { toolCalls: [{ name: 'web_search', arguments: { query: 'moth orchid watering' } }] },
        { toolCalls: [{ name: 'web_fetch', arguments: { url: 'https://example.com/' } }] },
        { content: 'About **once a week**, a little less in winter. Let the roots turn silver before you water again [s1]. The next show is in May [s1, s2].' })
      await page.openArchive('web_search')
      await page.write('How often should I water my orchid?')
      await page.sees('About once a week')
      await page.sees('Search extracts only')
      await page.sees('Page text retrieved')
      // Each claim leads to its page, first by what the steps said, and then as it is saved.
      const links = () => page.run('[...document.querySelectorAll("a.source")].map(link => link.innerText + " " + link.href).join(", ")')
      const wanted = '1 https://example.com/, 1 https://example.com/, 2 https://example.org/'
      if (await links() !== wanted) throw new Error(`The claims lead to: ${await links()}`)
      await page.open(await page.run('location.pathname + location.search'))
      await page.sees('About once a week')
      if (await links() !== wanted) throw new Error(`After loading again the claims lead to: ${await links()}`)
      await page.shot('22-search-answer')
    }
  } finally {
    search.close()
  }
}

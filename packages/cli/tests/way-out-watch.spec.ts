import { createServer, type AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { WayOutNews, getsPast } from '../src/way-out-watch.ts'

describe('news about the way out', () => {
  const listen = (): { told: string[], news: WayOutNews } => {
    const told: string[] = []
    return { told, news: new WayOutNews((title, body, urgency) => { told.push(`${urgency}: ${title}: ${body}`) }) }
  }
  const home = (works: boolean): { ready: boolean, proxies: { name: string, health: { works: boolean } }[] } => ({ ready: true, proxies: [{ name: 'home', health: { works } }] })

  it('tells once that a proxy is down, and once that it is back', () => {
    const { told, news } = listen()
    for (const works of [true, false, true, false, false, false, false, true, true]) news.look(home(works))
    expect(told).toHaveLength(2)
    expect(told[0]).toMatch(/^normal: Your proxy "home" is down: .*Nothing went out another way/)
    expect(told[1]).toContain('Your proxy "home" is back')
  })

  it('tells at once in every hour when nothing goes out at all', () => {
    const { told, news } = listen()
    for (const status of [undefined, undefined, undefined, { ready: true, proxies: [] }]) news.look(status)
    expect(told.map(line => line.split(':').slice(0, 2).join(':'))).toEqual(['high: Nothing goes out right now', 'normal: The way out works again'])
    news.look({ ready: false, problem: 'the settings can\'t be read', proxies: [] })
    news.look({ ready: false, problem: 'the settings can\'t be read', proxies: [] })
    expect(told.at(-1)).toContain('the settings can\'t be read')
  })

  it('forgets a proxy that the owner removed', () => {
    const { told, news } = listen()
    news.look(home(false))
    news.look(home(false))
    news.look({ ready: true, proxies: [] })
    news.look(home(true))
    expect(told).toHaveLength(1)
  })

  it('knows whether something can be reached without the router', async () => {
    const server = createServer(line => line.end())
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    const { port } = server.address() as AddressInfo
    expect(await getsPast({ host: '127.0.0.1', port })).toBe(true)
    await new Promise(done => server.close(done))
    expect(await getsPast({ host: '127.0.0.1', port })).toBe(false)
  })
})

import { createServer, type Server } from 'node:http'
import { connect, createServer as createPlain, type AddressInfo } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { WayOutError, askRouter, guardedFetch, lookUpThrough, openLine, readWayOut, withReasons } from '../src/index.ts'

const portOf = (server: { address(): AddressInfo | string | null }): number => (server.address() as AddressInfo).port
const listen = (server: Server | ReturnType<typeof createPlain>, at: string | number = 0): Promise<void> => new Promise((done) => { if (typeof at === 'string') server.listen(at, done); else server.listen(at, '127.0.0.1', done) })

/** Stands in for the router in sidecars/egress. It writes down who asked for what, and leads every open line to one place. */
describe('the way out', () => {
  const folder = mkdtempSync(join(tmpdir(), 'nyx-way-out-'))
  const socket = join(folder, 'router.sock')
  const asked: string[] = []
  let goal = 0
  const door = (name: string): Server => createServer((_req, res) => { res.writeHead(400); res.end() }).on('connect', (req, line) => {
    asked.push(`${name} ${req.url ?? ''}`)
    line.on('error', () => undefined)
    if (req.url?.startsWith('closed.example') === true) { line.end('HTTP/1.1 502 Bad Gateway\r\nX-Nyx-Way-Out: proxy-down\r\nContent-Length: 18\r\n\r\nThe proxy is down.'); return }
    if (req.url?.startsWith('silent.example') === true) return
    const far = connect(goal, '127.0.0.1', () => { line.write('HTTP/1.1 200 Connection established\r\n\r\n'); line.pipe(far).pipe(line) })
    far.on('error', () => { line.destroy() })
  })
  const [strict, owner] = [door('strict'), door('owner')]
  const site = createServer((req, res) => { res.end(`${req.method ?? ''} ${req.url ?? ''} at ${req.headers.host ?? ''}`) })
  const controls = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://router')
    const say = (status: number, body: object): void => { res.writeHead(status); res.end(JSON.stringify(body)) }
    if (url.pathname === '/lookup') say(200, { addresses: url.searchParams.get('name') === 'direct.example' && !url.searchParams.has('own') ? ['203.0.113.5'] : [] })
    else if (url.pathname === '/why') say(200, url.searchParams.get('host') === 'closed.example' ? { reason: 'proxy-down', words: 'The proxy is down.' } : { at: '0001-01-01T00:00:00Z' })
    else say(400, { error: 'These rules make no sense.' })
  })
  beforeAll(async () => {
    await Promise.all([listen(strict), listen(owner), listen(site), listen(controls, socket)])
    goal = portOf(site)
  })
  beforeEach(() => {
    asked.length = 0
    vi.stubEnv('NYX_EGRESS', `http://127.0.0.1:${portOf(strict)}`)
    vi.stubEnv('NYX_EGRESS_OWNER', `http://127.0.0.1:${portOf(owner)}`)
    vi.stubEnv('NYX_EGRESS_SOCKET', socket)
  })
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })
  afterAll(() => { for (const server of [strict, owner, site, controls]) { server.closeAllConnections(); server.close() } rmSync(folder, { recursive: true, force: true }) })
  const open = (address: string, isBlocked?: (ip: string) => boolean): Promise<Response> => guardedFetch(new URL(address), { headers: {}, signal: AbortSignal.timeout(3000) }, isBlocked)

  it('isn\'t there until the owner turned it on', () => {
    vi.stubEnv('NYX_EGRESS', '')
    expect(readWayOut()).toBeUndefined()
  })

  it('takes every page through the strict door, and what the owner has at home through the other one', async () => {
    expect(await (await open('http://page.example/a?b=1')).text()).toBe('GET /a?b=1 at page.example')
    expect(await (await open('http://page.example:8080/')).text()).toBe('GET / at page.example:8080')
    expect(await (await open('http://nas.local/', () => false)).text()).toBe('GET / at nas.local')
    expect(asked).toEqual(['strict page.example:80', 'strict page.example:8080', 'owner nas.local:80'])
  })

  it('says the name of the site inside an encrypted line, where the router looks for it', async () => {
    const heard: Buffer[] = []
    const listener = createPlain((line) => { line.on('error', () => undefined); line.on('data', (piece: Buffer) => { heard.push(piece); line.destroy() }) })
    await listen(listener)
    goal = portOf(listener)
    await expect(open('https://safe.example/')).rejects.toThrow()
    goal = portOf(site)
    listener.close()
    expect(asked).toEqual(['strict safe.example:443'])
    expect(Buffer.concat(heard)[0]).toBe(22)
    expect(Buffer.concat(heard).includes('safe.example')).toBe(true)
  })

  it('still refuses an inside address before it asks anybody', async () => {
    await expect(open('http://192.168.1.5/')).rejects.toThrow('private network')
    expect(asked).toEqual([])
  })

  it('gives on why something stayed closed, and goes nowhere else', async () => {
    const problem = await open('http://closed.example/').catch((error: unknown) => error)
    expect(problem).toBeInstanceOf(WayOutError)
    expect(problem).toMatchObject({ message: 'The proxy is down.', reason: 'proxy-down', code: 'WAY_OUT_CLOSED' })
    vi.stubEnv('NYX_EGRESS', 'http://127.0.0.1:9')
    await expect(open(`http://localhost:${portOf(site)}/`)).rejects.toThrow('Nothing went out another way')
  })

  it('doesn\'t wait for ever, and stops when she is told to', async () => {
    const way = readWayOut()!
    await expect(openLine(way.strict, { host: 'silent.example', port: 443 }, { timeoutMs: 100 })).rejects.toMatchObject({ reason: 'router-away' })
    const stop = new AbortController()
    const waiting = openLine(way.strict, { host: 'silent.example', port: 443 }, { signal: stop.signal })
    stop.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('puts the router\'s reason in place of Node\'s, which only says that something failed', async () => {
    const failing = withReasons(() => Promise.reject(new TypeError('fetch failed')), readWayOut()!)
    await expect(failing('https://closed.example/x')).rejects.toMatchObject({ message: 'The proxy is down.', reason: 'proxy-down' })
    await expect(failing(new Request('https://other.example/'))).rejects.toThrow('fetch failed')
    const stopped = withReasons(() => Promise.reject(new DOMException('Stopped.', 'AbortError')), readWayOut()!)
    await expect(stopped('https://closed.example/')).rejects.toThrow('Stopped.')
    await expect(withReasons(() => Promise.reject(new TypeError('fetch failed')), { ...readWayOut()!, socket: join(folder, 'gone') })('https://a.example/')).rejects.toThrow('Nothing went out another way')
  })

  it('knows the router\'s no from the answer of a site, also when it comes as one', async () => {
    // Node 26 asks the router for a plain address without a line of its own, so its no is an answer with a status.
    const no = (): Promise<Response> => Promise.resolve(new Response('The proxy is down.\n', { status: 502, headers: { 'x-nyx-way-out': 'proxy-down' } }))
    await expect(withReasons(no, readWayOut()!)('http://closed.example/v1')).rejects.toMatchObject({ message: 'The proxy is down.', reason: 'proxy-down' })
    // The router knows of no refusal there, so the site itself wrote that.
    expect((await withReasons(no, readWayOut()!)('http://other.example/')).status).toBe(502)
    const trouble = await withReasons(() => Promise.resolve(new Response('', { status: 503 })), readWayOut()!)('http://closed.example/')
    expect(trouble.status).toBe(503)
  })

  it('asks the router for the addresses of a name, and passes on its no', async () => {
    const way = readWayOut()!
    expect(await lookUpThrough(way, 'nyx.example')).toEqual([])
    expect(await lookUpThrough(way, 'direct.example')).toEqual(['203.0.113.5'])
    await expect(askRouter(socket, 'PUT', '/settings', {})).rejects.toThrow('These rules make no sense.')
    await expect(askRouter(join(folder, 'gone'), 'GET', '/status')).rejects.toThrow('nyx logs egress')
  })
})

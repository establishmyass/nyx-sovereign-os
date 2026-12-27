/**
 * All of Nyx behind the real router, which is built here from `sidecars/egress`. Her AI model is reached through a proxy
 * that asks for a password. When that proxy goes away, nothing may reach the model past it.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Outside, until, type Json } from './support/nyx.ts'

const ROOT = resolve(import.meta.dirname, '../../../..')
const PASSWORD = 'proxy-pass-7f3a'
const hasGo = (() => { try { execFileSync('go', ['version'], { stdio: 'ignore' }); return true } catch { return false } })()

/** A proxy as a provider runs one. It leads every name to this computer, and writes down who came. */
function startProxy(port = 0): { readonly server: Server, readonly asked: string[] } {
  const asked: string[] = []
  const lines = new Set<{ destroy(): void }>()
  const server = createServer()
  server.on('connect', (req, line) => {
    line.on('error', () => undefined)
    lines.add(line)
    if (req.headers['proxy-authorization'] !== `Basic ${Buffer.from(`me:${PASSWORD}`).toString('base64')}`) { line.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); return }
    asked.push(req.url ?? '')
    const far = connect(Number((req.url ?? '').split(':').at(-1)), '127.0.0.1', () => { line.write('HTTP/1.1 200 OK\r\n\r\n'); line.pipe(far).pipe(line) })
    far.on('error', () => { line.destroy() })
  })
  server.listen(port, '127.0.0.1')
  const close = server.close.bind(server)
  server.close = (done) => { for (const line of lines) line.destroy(); return close(done) }
  return { server, asked }
}

// An older version knows no router, and without Go there is none. On GitHub it has to be there.
describe.skipIf(process.env.NYX_OUTSIDE_BIN !== undefined || (!hasGo && process.env.CI === undefined))('behind the router, from outside', () => {
  const nyx = new Outside()
  const folder = join(nyx.folder, 'router')
  const socket = join(folder, 'door', 'router.sock')
  let router: ChildProcess | undefined
  let proxy: ReturnType<typeof startProxy>
  let proxyPort = 0
  let said = ''
  /** What her phone hears. */
  let alerts = ''

  beforeAll(async () => {
    for (const name of ['door', 'settings']) mkdirSync(join(folder, name), { recursive: true })
    execFileSync('go', ['build', '-o', join(folder, 'nyx-egress'), '.'], { cwd: join(ROOT, 'sidecars/egress'), stdio: 'inherit' })
    proxy = startProxy()
    await until('the proxy listens', () => proxy.server.listening)
    proxyPort = (proxy.server.address() as AddressInfo).port
    router = spawn(join(folder, 'nyx-egress'), { env: { NYX_EGRESS_SOCKET: socket, NYX_EGRESS_SETTINGS: join(folder, 'settings', 'settings.json'), NYX_EGRESS_DOORS: 'app=127.0.0.1:0,owner=127.0.0.1:0,workspace=127.0.0.1:0,browser=127.0.0.1:0' }, stdio: ['ignore', 'pipe', 'pipe'] })
    for (const stream of [router.stdout, router.stderr]) stream?.on('data', (piece: Buffer) => { said += piece.toString() })
    // Let the OS allocate the ports. A PID-derived port can already belong to a parallel test.
    await until('the router opens its doors', () => {
      if (router?.exitCode != null) throw new Error('The router exited during startup: ' + said)
      return said.includes('"browser" is open at')
    })
    const strict = /"app" is open at 127\.0\.0\.1:(\d+)/.exec(said)?.[1]
    const owner = /"owner" is open at 127\.0\.0\.1:(\d+)/.exec(said)?.[1]
    if (!strict || !owner) throw new Error('Missing router addresses: ' + said)
    // The stand-in for the AI listens here, and only the proxy knows this name.
    nyx.env = {
      NYX_EGRESS: `http://127.0.0.1:${strict}`, NYX_EGRESS_OWNER: `http://127.0.0.1:${owner}`, NYX_EGRESS_SOCKET: socket, NYX_EGRESS_LOOK_MS: '200',
      NODE_USE_ENV_PROXY: '1', HTTP_PROXY: `http://127.0.0.1:${owner}`, HTTPS_PROXY: `http://127.0.0.1:${owner}`, NO_PROXY: 'localhost,127.0.0.1',
    }
    await nyx.start()
    nyx.env.DEEPSEEK_BASE_URL = nyx.ai.baseUrl.replace('127.0.0.1', 'model.example').replace('localhost', 'model.example')
    await nyx.stop()
    await nyx.start()
    await nyx.post('/api/nyx/quiet-hours', { startHour: 0, endHour: 0, timeZone: 'UTC' })
    const phone = await nyx.call('/api/push/stream')
    void (async () => { for await (const piece of phone.body as unknown as AsyncIterable<Uint8Array>) alerts += Buffer.from(piece).toString() })().catch(() => undefined)
  }, 90_000)
  afterAll(async () => { router?.kill('SIGKILL'); proxy.server.close(); await nyx.end() })

  const save = (body: Json): Promise<Json> => nyx.post('/api/way-out', body)
  const line = (): string => `127.0.0.1:${proxyPort}:me:${PASSWORD}`

  it('goes nowhere before there is a rule', async () => {
    expect(await nyx.get('/api/way-out')).toMatchObject({ state: 'on', ready: false })
    const run = await nyx.over((await nyx.send('Hello', { sessionId: 'closed' })).runId, 30_000)
    expect(run.status).toBe('failed')
    expect(run.error).toContain('The way out has no settings yet')
    expect(nyx.requests).toHaveLength(0)
  })

  it('talks to her model through the proxy, and never shows the password again', async () => {
    const saved = await save({ proxies: [{ name: 'home', line: line() }], rules: [{ to: ['model.example'], via: 'home' }, { to: ['*'], via: 'direct' }] })
    expect(saved).toMatchObject({ ok: true, ready: true, proxies: [{ name: 'home', hasSignIn: true }] })
    expect(JSON.stringify(saved)).not.toContain(PASSWORD)
    expect(await nyx.talk('Hello')).toBe('Good.')
    expect(proxy.asked.filter(goal => goal.startsWith('model.example:')).length).toBeGreaterThan(0)
  })

  it('stands still when the proxy is gone, says why, and tells the owner once', async () => {
    const before = nyx.requests.length
    await new Promise((done) => { proxy.server.close(done); proxy.server.closeAllConnections() })
    const run = await nyx.over((await nyx.send('Still there?')).runId, 60_000)
    expect(run.status).toBe('failed')
    expect(run.error).toContain('The proxy "home" can\'t be reached')
    expect(run.error).toContain('Nothing went out another way')
    // The model listens on this very computer, so a way past the proxy would have reached it.
    expect(nyx.requests).toHaveLength(before)
    await until('the alert', () => alerts.includes('is down'), 15_000)
    const seen = await nyx.get('/api/way-out')
    expect(seen.proxies[0].health).toMatchObject({ works: false, reason: 'proxy-down' })
    expect(seen.last.at(-1)).toMatchObject({ host: 'model.example', reason: 'proxy-down' })
  }, 90_000)

  it('goes on by itself when the proxy is back', async () => {
    proxy = startProxy(proxyPort)
    await until('the proxy listens', () => proxy.server.listening)
    expect(await nyx.talk('And now?')).toBe('Good.')
    await until('the good news', () => alerts.includes('is back'), 60_000)
    expect(alerts.split('is down')).toHaveLength(2)
    expect(proxy.asked.length).toBeGreaterThan(0)
  }, 70_000)

  it('keeps the password only in the file of the router', () => {
    const all = (path: string): string[] => readdirSync(path, { withFileTypes: true }).flatMap((item) => {
      const at = join(path, item.name)
      return item.isDirectory() ? all(at) : statSync(at).isFile() ? [at] : []
    })
    const holding = all(nyx.folder).filter(path => readFileSync(path).includes(PASSWORD))
    expect(holding).toEqual([join(folder, 'settings', 'settings.json')])
    expect(statSync(holding[0]!).mode & 0o777).toBe(0o600)
    expect(said + nyx.said).not.toContain(PASSWORD)
  })

  it('stands still too when the router itself is gone', async () => {
    const before = nyx.requests.length
    router?.kill('SIGKILL')
    rmSync(socket, { force: true })
    const run = await nyx.over((await nyx.send('Hello?', { sessionId: 'gone' })).runId, 60_000)
    expect(run.status).toBe('failed')
    expect(run.error).toContain('The way out doesn\'t answer')
    expect(nyx.requests).toHaveLength(before)
    expect(await nyx.get('/api/way-out')).toMatchObject({ state: 'away' })
  }, 90_000)
})

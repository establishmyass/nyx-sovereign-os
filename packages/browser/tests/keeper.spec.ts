import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Connection } from '../src/cdp.ts'
import { startKeeper } from '../src/door/keeper.ts'
import { fileRoot } from '../src/door/start.ts'
import { openWire, stopBrowserProfile, type BrowserAddress } from '../src/wire.ts'
import { startBrowserStandin } from './support/browser-standin.ts'

const first = 'a'.repeat(64)
const second = 'b'.repeat(64)
const events = { message: () => undefined, close: () => undefined }

it('refuses untrusted profile names, missing routes and legacy keepers without ever using the main browser', async () => {
  const door = mkdtempSync(join(tmpdir(), 'nyx-legacy-'))
  const old = await startBrowserStandin(door)
  const main = new Connection(() => undefined)
  try {
    await main.open({ door }, events.close)
    for (const profile of ['', '../elsewhere', first.toUpperCase(), first.slice(1)]) {
      await expect(openWire({ door, profile }, events)).rejects.toThrow('Invalid browser profile')
    }
    await expect(openWire({ url: old.address, profile: first }, events)).rejects.toThrow('vault')
    await expect(openWire({ door, egressPort: async () => { throw new Error('No route') } }, events)).rejects.toThrow('No route')
    await expect(openWire({ door, egressPort: 18101 }, events)).rejects.toThrow('profile support')
    await expect(openWire({ door, profile: first }, events)).rejects.toThrow('profile support')
    await expect(stopBrowserProfile({ door, profile: first })).rejects.toThrow('profile support')
    expect(await main.send('Target.getTargets')).toHaveProperty('targetInfos')
  } finally { main.close(); await old.close(); rmSync(door, { recursive: true, force: true }) }
})

function exchange(door: string, path: string, body?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: join(door, 'browser.sock'), path, method: body === undefined ? 'GET' : 'PUT' }, (res) => {
      let answer = ''
      res.on('data', data => { answer += String(data) })
      res.on('end', () => { if (res.statusCode === 200) resolve(answer); else reject(new Error(String(res.statusCode))) })
    })
    req.on('error', reject)
    req.end(body)
  })
}

/** No traffic is forwarded. A separate loopback origin records any accidental direct connection. */
async function fixture(port = 0) {
  const visits: string[] = []
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://fixture').pathname
    if (path.startsWith('/check-')) visits.push(path)
    res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' }).end('fixture')
  })
  server.on('connect', (_req, line) => { line.destroy() })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  const stop = (): void => { server.close(); server.closeAllConnections() }
  return { port: (server.address() as AddressInfo).port, visits, stop }
}

/** Run with NYX_TEST_CHROMIUM=/usr/bin/chromium for a real cold-start, network and cookie persistence check. */
it('runs separate Chromium processes, persists only the right cookies and switches routes without sharing files', async () => {
  const door = mkdtempSync(join(tmpdir(), 'nyx-profiles-'))
  const executable = (name: string, text: string): void => writeFileSync(join(door, name), text, { mode: 0o700 })
  // The stand-in writes a display number, independent of Linux PIDs exceeding six
  // digits. It never binds a real display. No display or existing browser profile is touched.
  const real = process.env.NYX_TEST_CHROMIUM
  const display = real === undefined ? undefined : process.env.NYX_TEST_XVFB
  if (display === undefined) executable('Xvfb', '#!/bin/sh\nprintf "%s\\n" "$(($$ % 65536))" >&3\nexec sleep 120\n')
  else symlinkSync(display, join(door, 'Xvfb'))
  if (real !== undefined) {
    executable('chromium', `#!/bin/sh\nexec "$NYX_TEST_CHROMIUM" ${display ? '' : '--headless=new'} --disable-background-networking --no-sandbox "$@"\n`)
  } else {
    executable('chromium', `#!${process.execPath}
const fs = require('node:fs')
const path = process.env.HOME + '/cookies.json'
let rest = ''
new (require('node:net').Socket)({ fd: 3, readable: true, writable: false }).on('data', data => {
  const parts = (rest + data).split('\\0')
  rest = parts.pop()
  for (const part of parts) {
    const {id,method,params} = JSON.parse(part)
    if (method === 'Storage.setCookies') fs.writeFileSync(path, JSON.stringify(params.cookies))
    const result = { processInfo: [{ type: 'browser', id: process.pid }], cookies: fs.existsSync(path) ? JSON.parse(fs.readFileSync(path)) : [] }
    fs.writeSync(4, JSON.stringify({ id, result }) + '\\0')
  }
})`)
  }
  const servers: Awaited<ReturnType<typeof fixture>>[] = []
  const serve = async (number = 0) => { const server = await fixture(number); servers.push(server); return server }
  const env = { PATH: `${door}:${process.env.PATH}`, NYX_TEST_CHROMIUM: real, NYX_EGRESS: 'http://127.0.0.1:1', NYX_BROWSER_MAX_PROCESSES: '3' }
  const start = () => startKeeper(join(door, 'browser.sock'), door, env)
  let close = await start()
  const connections: Connection[] = []
  const open = async (address: BrowserAddress): Promise<Connection> => {
    const line = new Connection(() => undefined)
    connections.push(line)
    await line.open({ ...address, door }, events.close)
    return line
  }
  const save = async (line: Connection, value: string): Promise<void> => {
    await line.send('Storage.setCookies', { cookies: [{ name: 'check', value, domain: 'example.test', path: '/', expires: Math.floor(Date.now() / 1000) + 3600 }] })
  }
  const read = async (line: Connection): Promise<unknown> => (await line.send('Storage.getCookies')).cookies.find((item: { name: string }) => item.name === 'check')?.value
  const pid = async (line: Connection): Promise<number> => (await line.send('SystemInfo.getProcessInfo')).processInfo.find((item: { type: string }) => item.type === 'browser').id
  let port = 18101
  const routed = { profile: first, egressPort: async () => port }
  try {
    const network = real === undefined ? undefined : { origin: await serve(), general: await serve(), initial: await serve(port), changed: await serve(port + 1) }
    if (network) env.NYX_EGRESS = `http://127.0.0.1:${network.general.port}`
    const visit = async (line: Connection, name: string) => {
      const { targetId } = await line.send('Target.createTarget', { url: 'about:blank' })
      const { sessionId } = await line.send('Target.attachToTarget', { targetId, flatten: true })
      return (await line.send('Page.navigate', { url: `http://127.0.0.1:${network?.origin.port}/check-${name}` }, sessionId)).errorText
    }
    const main = await open({})
    const a = await open(routed)
    const b = await open({ profile: second })
    const ids = await Promise.all([pid(main), pid(a), pid(b)])
    expect(new Set(ids).size).toBe(3)
    await expect(open({ profile: first })).rejects.toThrow('503')
    expect(await pid(a)).toBe(ids[1])
    expect(existsSync(join(door, 'browser-profile/bots', first))).toBe(true)
    await expect(open({ profile: 'c'.repeat(64) })).rejects.toThrow('all browser slots are in use')
    await save(main, 'main')
    expect(await read(a)).toBeUndefined()
    await save(a, 'first')
    expect(await read(b)).toBeUndefined()
    await save(b, 'second')
    if (network) {
      expect(await visit(main, 'main')).toBeUndefined()
      expect(await visit(a, 'first')).toBeUndefined()
      expect(await visit(b, 'second')).toBeUndefined()
    }
    const uploaded = await exchange(door, `/bots/${first}/file?name=report.txt`, 'A')
    expect(uploaded.startsWith(join(fileRoot(first, door), 'in/'))).toBe(true)
    expect(readFileSync(uploaded, 'utf8')).toBe('A')
    writeFileSync(join(fileRoot(first, door), 'out/download1'), 'A')
    await expect(exchange(door, `/bots/${second}/file?id=download1`)).rejects.toThrow('400')
    await expect(exchange(door, '/file?id=download1')).rejects.toThrow('400')
    expect(await exchange(door, `/bots/${first}/file?id=download1`)).toBe('A')
    port = 18102
    const moved = await open(routed)
    expect(await pid(moved)).not.toBe(ids[1])
    expect(await read(moved)).toBe('first')
    expect(a.isOpen).toBe(false)
    if (network) {
      expect(await visit(moved, 'changed')).toBeUndefined()
      network.changed.stop()
      expect(await visit(moved, 'blocked')).toMatch(/PROXY_CONNECTION_FAILED/)
      expect(network.general.visits).toEqual(['/check-main', '/check-second'])
      expect(network.initial.visits).toEqual(['/check-first'])
      expect(network.changed.visits).toEqual(['/check-changed'])
      expect(network.origin.visits).toEqual([])
    }
    await stopBrowserProfile({ door, profile: first })
    expect(await read(main)).toBe('main')
    expect(await read(b)).toBe('second')
    expect(await pid(b)).toBe(ids[2])
    const bad = 'd'.repeat(64)
    symlinkSync(join(door, 'browser-profile'), join(door, 'browser-profile/bots', bad))
    await expect(open({ profile: bad })).rejects.toThrow('503')
    await close()
    close = await start()
    expect(await read(await open(routed))).toBe('first')
    expect(await read(await open({}))).toBe('main')
    expect(await read(await open({ profile: second }))).toBe('second')
  } finally {
    for (const line of connections) line.close()
    await close()
    for (const server of servers) server.stop()
    rmSync(door, { recursive: true, force: true })
  }
}, 45_000)

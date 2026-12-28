/**
 * The line to a Chromium: a socket of the container where her browser runs, or the debugging port of a browser on this computer.
 * @module @nyx-os/browser/wire
 */

import { lookup } from 'node:dns/promises'
import { lstatSync } from 'node:fs'
import { request } from 'node:http'
import { connect, isIP } from 'node:net'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { checkedPort, profileId } from './door/start.ts'

/** Where her browser is. `door` is a folder with the socket of the container, `url` the debugging port of another browser. */
export interface BrowserAddress {
  readonly door?: string
  readonly url?: string
  /** Omitted for the original main profile. Only accepted by the isolated Unix socket keeper. */
  readonly profile?: string
  /** Consult the private router on each new connection, never reuse a port cached across restarts. */
  readonly egressPort?: number | (() => Promise<number>)
}

export interface Wire {
  send(message: string): void
  close(): void
}
export interface WireEvents {
  readonly message: (text: string) => void
  readonly close: () => void
}

/** One answer with everything on a page stays far below this. Only something broken sends more. */
const MOST = 80_000_000

const IN_A_CONTAINER = 'Use nyx browser on to start it. A 4 GB server is recommended. Check nyx logs browser-vault if startup fails.'
const ON_THIS_COMPUTER = 'Without the container it is a Chrome that the owner starts on the same computer, with --remote-debugging-port=9222 and a --user-data-dir of its own.'

export class BrowserAwayError extends Error {
  constructor(why: string, how: string = IN_A_CONTAINER) { super(`The browser isn't there (${why}). ${how}`) }
}

export function doorSocket(door: string): string {
  const path = join(door, 'browser.sock')
  // Only the socket itself. A link could lead to another program of the server.
  if (lstatSync(path, { throwIfNoEntry: false })?.isSocket() !== true) throw new BrowserAwayError('it isn\'t running')
  return path
}

/** Look whether somebody is at home. This opens no page and says nothing. */
export async function knock(address: BrowserAddress): Promise<void> {
  checkAddress(address)
  if (address.door !== undefined && address.profile !== undefined) return control(address.door, '/wire')
  const url = new URL(address.url ?? 'http://127.0.0.1')
  const place = address.door === undefined ? { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80) } : { path: doorSocket(address.door) }
  await new Promise<void>((resolve, reject) => {
    const line = connect(place)
    line.setTimeout(1500, () => { line.destroy(new Error('it doesn\'t answer')) })
    line.once('connect', () => { line.destroy(); resolve() })
    line.once('error', () => { reject(address.door === undefined ? nobodyAt(url) : new BrowserAwayError('it doesn\'t answer')) })
  })
}

const nobodyAt = (url: URL): BrowserAwayError => new BrowserAwayError(`nothing answers at ${url.host}`, ON_THIS_COMPUTER)

function checkAddress(address: BrowserAddress): void {
  profileId(address.profile)
  if (address.door === undefined && (address.profile !== undefined || address.egressPort !== undefined)) throw new BrowserAwayError('isolated profiles need the browser vault')
}

function control(door: string, path: '/stop' | '/wire', profile?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath: doorSocket(door), path, method: path === '/wire' ? 'HEAD' : 'POST',
      headers: { host: 'browser', ...(profile === undefined ? {} : { 'x-nyx-profile': profile }) }, timeout: 10_000,
    }, (answer) => {
      answer.resume()
      if (answer.statusCode === 204 && answer.headers['x-nyx-profiles'] === '1') resolve()
      else reject(new BrowserAwayError('the browser vault did not confirm profile support'))
    })
    req.once('timeout', () => { req.destroy(new BrowserAwayError('the browser vault did not answer')) })
    req.once('error', reject)
    req.end()
  })
}

/** Await a clean stop before the app commits a different route. Never start the browser to do this. */
export async function stopBrowserProfile(address: BrowserAddress): Promise<void> {
  checkAddress(address)
  if (address.door === undefined) throw new BrowserAwayError('only the browser vault can stop a profile')
  await control(address.door, '/stop', address.profile)
}

export async function openWire(address: BrowserAddress, events: WireEvents): Promise<Wire> {
  checkAddress(address)
  if (address.door === undefined) return openPort(address.url ?? '', events)
  const port = checkedPort(typeof address.egressPort === 'function' ? await address.egressPort() : address.egressPort ?? 0)
  const headers: Record<string, string> = {}
  if (address.profile !== undefined) headers['x-nyx-profile'] = address.profile
  if (port !== 0) headers['x-nyx-egress-port'] = String(port)
  // An old keeper accepted every Upgrade and dropped the main connection. Check before touching it.
  if (address.profile !== undefined || port !== 0) await control(address.door, '/wire')
  return openDoor(address.door, events, headers)
}

/** Through the door each message ends with a zero, as Chromium's own pipe has it. */
function openDoor(door: string, events: WireEvents, headers: Record<string, string>): Promise<Wire> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: doorSocket(door), path: '/wire', headers: { host: 'browser', connection: 'Upgrade', upgrade: 'cdp', ...headers }, timeout: 15_000 })
    req.once('timeout', () => { req.destroy(new BrowserAwayError('it doesn\'t answer')) })
    req.once('error', (error) => { reject(error instanceof BrowserAwayError ? error : new BrowserAwayError(error.message)) })
    req.once('response', (answer) => {
      answer.resume()
      if (answer.statusCode === 429) reject(new BrowserAwayError('all browser slots are in use', 'Wait for an idle browser to close or increase NYX_BROWSER_MAX_PROCESSES.'))
      else reject(new BrowserAwayError(`it said ${answer.statusCode ?? 0}`))
    })
    req.once('upgrade', (answer, socket: Duplex, head: Buffer) => {
      if (answer.statusCode !== 101 || ['x-nyx-profile', 'x-nyx-egress-port'].some(name => answer.headers[name] !== headers[name])) {
        socket.destroy()
        reject(new BrowserAwayError('the browser vault did not confirm the requested profile and route'))
        return
      }
      ;(socket as Duplex & { setTimeout?: (ms: number) => void }).setTimeout?.(0)
      let parts: Buffer[] = head.length > 0 ? [head] : []
      let size = head.length
      const read = (chunk: Buffer): void => {
        let from = 0
        for (let end = chunk.indexOf(0); end >= 0; end = chunk.indexOf(0, from)) {
          parts.push(chunk.subarray(from, end))
          const text = Buffer.concat(parts).toString('utf8')
          parts = []
          size = 0
          from = end + 1
          events.message(text)
        }
        parts.push(chunk.subarray(from))
        size += chunk.length - from
        if (size > MOST) socket.destroy()
      }
      if (head.length > 0) { parts = []; size = 0; read(head) }
      socket.on('data', read)
      socket.on('error', () => undefined)
      socket.once('close', () => { events.close() })
      resolve({ send: (message) => { socket.write(`${message}\0`) }, close: () => { socket.destroy() } })
    })
    req.end()
  })
}

/** Chromium answers only to an IP address or localhost, never to a name. That keeps websites out. */
async function openPort(address: string, events: WireEvents): Promise<Wire> {
  const url = new URL(address)
  if (isIP(url.hostname.replace(/^\[|\]$/g, '')) === 0 && url.hostname !== 'localhost') {
    const found = await lookup(url.hostname)
    url.hostname = found.family === 6 ? `[${found.address}]` : found.address
  }
  let line: string
  try {
    const about = await (await fetch(new URL('/json/version', url), { signal: AbortSignal.timeout(8000) })).json() as { webSocketDebuggerUrl?: string }
    line = new URL(about.webSocketDebuggerUrl ?? '').href
  } catch {
    throw nobodyAt(url)
  }
  const socket = new WebSocket(line)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new BrowserAwayError('it doesn\'t answer', ON_THIS_COMPUTER)) }, 10_000)
    socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new BrowserAwayError('the line broke', ON_THIS_COMPUTER)) }, { once: true })
  })
  socket.addEventListener('message', (event) => { events.message(String(event.data)) })
  socket.addEventListener('close', () => { events.close() })
  return { send: (message) => { socket.send(message) }, close: () => { socket.close() } }
}

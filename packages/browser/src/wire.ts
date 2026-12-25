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

/** Where her browser is. `door` is a folder with the socket of the container, `url` the debugging port of another browser. */
export interface BrowserAddress { readonly door?: string, readonly url?: string }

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

const IN_A_CONTAINER = 'It needs a server with 4 GB of memory. The owner turns it on there, with COMPOSE_PROFILES=browser in deploy/vps/.env and then: nyx build && nyx start. If it is on already, this shows what is wrong: nyx logs browser-vault'
const ON_THIS_COMPUTER = 'Without the container it is a Chrome that the owner starts on the same computer, with --remote-debugging-port=9222 and a --user-data-dir of its own.'

export class BrowserAwayError extends Error {
  constructor(why: string, how: string = IN_A_CONTAINER) { super(`Her browser isn't there (${why}). ${how}`) }
}

export function doorSocket(door: string): string {
  const path = join(door, 'browser.sock')
  // Only the socket itself. A link could lead to another program of the server.
  if (lstatSync(path, { throwIfNoEntry: false })?.isSocket() !== true) throw new BrowserAwayError('it isn\'t running')
  return path
}

/** Look whether somebody is at home. This opens no page and says nothing. */
export async function knock(address: BrowserAddress): Promise<void> {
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

export async function openWire(address: BrowserAddress, events: WireEvents): Promise<Wire> {
  return address.door !== undefined ? openDoor(address.door, events) : openPort(address.url ?? '', events)
}

/** Through the door each message ends with a zero, as Chromium's own pipe has it. */
function openDoor(door: string, events: WireEvents): Promise<Wire> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: doorSocket(door), path: '/wire', headers: { host: 'browser', connection: 'Upgrade', upgrade: 'cdp' }, timeout: 10_000 })
    req.once('timeout', () => { req.destroy(new BrowserAwayError('it doesn\'t answer')) })
    req.once('error', (error) => { reject(error instanceof BrowserAwayError ? error : new BrowserAwayError(error.message)) })
    req.once('response', (answer) => { answer.resume(); reject(new BrowserAwayError(`it said ${answer.statusCode ?? 0}`)) })
    req.once('upgrade', (_answer, socket: Duplex, head: Buffer) => {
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

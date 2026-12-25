/**
 * The line to a Chromium: a socket of the container where her browser runs, or the debugging port of a browser on this computer.
 * @module @nyx-os/browser/wire
 */

import { lookup } from 'node:dns/promises'
import { lstatSync } from 'node:fs'
import { request } from 'node:http'
import { isIP } from 'node:net'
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

export class BrowserAwayError extends Error {
  constructor(why: string) { super(`Her browser isn't there (${why}). It needs a server with 4 GB of memory, and "browser" in COMPOSE_PROFILES. If it should run, the owner sees why with: nyx logs browser-vault`) }
}

export function doorSocket(door: string): string {
  const path = join(door, 'browser.sock')
  // Only the socket itself. A link could lead to another program of the server.
  if (lstatSync(path, { throwIfNoEntry: false })?.isSocket() !== true) throw new BrowserAwayError('it isn\'t running')
  return path
}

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
    throw new BrowserAwayError(`nothing answers at ${url.host}`)
  }
  const socket = new WebSocket(line)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new BrowserAwayError('it doesn\'t answer')) }, 10_000)
    socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new BrowserAwayError('the line broke')) }, { once: true })
  })
  socket.addEventListener('message', (event) => { events.message(String(event.data)) })
  socket.addEventListener('close', () => { events.close() })
  return { send: (message) => { socket.send(message) }, close: () => { socket.close() } }
}

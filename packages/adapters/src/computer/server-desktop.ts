/**
 * The desktop beside Nyx on the server: a container with a screen and a few programs, and without any network. The only
 * way to it is a socket in a folder that the two containers share. Nyx dials, so nothing there can call her. From then on
 * it is one of the connected computers, with the same messages. The owner sees its screen in the app and can use it.
 * @module @nyx-os/adapters/computer/server-desktop
 */

import { lstatSync } from 'node:fs'
import { request, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { ServerSocket, type SocketEars } from '@nyx-os/kernel'
import type { ConnectedComputers } from './connected.ts'
import { LIMITS, PROTOCOL } from './messages.ts'

export const SERVER_DESKTOP = 'server-desktop'
const NAME = 'the server desktop'
/** The container may start after her, and starts again by itself. */
const LOOK_AGAIN_MS = 3000
const TO_ANSWER_MS = 15_000
/** More than a picture of the largest screen that it can have. */
const MOST = 40_000_000
const AWAY = 'The server desktop isn\'t running. Turn it on at the server with: nyx desktop on'

/** What the owner sees of it. Without a picture, nothing changed since the one with this mark. */
export interface DesktopFrame { readonly mark: string, readonly png?: Buffer, readonly width?: number, readonly height?: number }

export class ServerDesktop {
  private readonly path: string
  private readonly computers: ConnectedComputers
  private readonly againMs: number
  private line: ServerSocket | undefined
  private timer: NodeJS.Timeout | undefined
  private isClosed = false

  /** @param door the folder with its socket */
  constructor(door: string, computers: ConnectedComputers, againMs = LOOK_AGAIN_MS) {
    this.path = join(door, 'desktop.sock')
    this.computers = computers
    this.againMs = againMs
    this.dial()
  }

  /** Only the socket itself. A link could lead to another program of the server. */
  private get isThere(): boolean { return lstatSync(this.path, { throwIfNoEntry: false })?.isSocket() === true }

  private later(): void {
    if (this.isClosed) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => { this.dial() }, this.againMs)
    this.timer.unref()
  }

  private dial(): void {
    if (!this.isThere) { this.later(); return }
    const req = request({ socketPath: this.path, path: '/line', headers: { host: 'desktop', connection: 'Upgrade', upgrade: PROTOCOL }, timeout: TO_ANSWER_MS })
    req.once('timeout', () => { req.destroy() })
    req.once('error', () => { this.later() })
    // It is there, but from another version. An update brings both.
    req.once('response', (answer) => { answer.resume(); this.later() })
    req.once('upgrade', (_answer, socket, head) => {
      socket.setTimeout(0)
      if (this.isClosed) { socket.destroy(); return }
      const line = this.line = new ServerSocket(socket, { maxBytes: LIMITS.fromComputerBytes, perSecond: LIMITS.perSecond })
      const ears: SocketEars = this.computers.take(line, { id: SERVER_DESKTOP, name: NAME })
      line.listen({ heard: (message) => { ears.heard(message) }, closed: () => { ears.closed(); this.later() } }, head)
    })
    req.end()
  }

  private ask(method: string, path: string, body?: string): Promise<{ answer: IncomingMessage, bytes: Buffer }> {
    return new Promise((resolve, reject) => {
      if (!this.isThere) { reject(new Error(AWAY)); return }
      const req = request({ socketPath: this.path, method, path, headers: { host: 'desktop', ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }) }, signal: AbortSignal.timeout(TO_ANSWER_MS) })
      req.once('error', (error) => { reject(new Error(error.name === 'AbortError' ? 'The server desktop doesn\'t answer right now.' : AWAY)) })
      req.once('response', (answer) => {
        const parts: Buffer[] = []
        let size = 0
        answer.on('data', (part: Buffer) => { size += part.length; if (size > MOST) req.destroy(new Error('That is too large.')); else parts.push(part) })
        answer.once('error', reject)
        answer.once('end', () => {
          const bytes = Buffer.concat(parts)
          if ((answer.statusCode ?? 500) < 300) resolve({ answer, bytes })
          else reject(new Error(bytes.toString('utf8', 0, 300)))
        })
      })
      req.end(body)
    })
  }

  /** Its screen. @param mark of the picture that the app has already */
  async frame(mark: string): Promise<DesktopFrame> {
    const { answer, bytes } = await this.ask('GET', `/picture?mark=${encodeURIComponent(mark)}`)
    if (answer.statusCode === 204) return { mark }
    const [width = 0, height = 0] = String(answer.headers['x-size']).split('x').map(Number)
    if (!(width > 0 && height > 0) || bytes.toString('latin1', 1, 4) !== 'PNG') throw new Error('The server desktop sent no picture.')
    return { mark: String(answer.headers['x-mark']), png: bytes, width, height }
  }

  /** The owner's own hand there. She loses hers with it, until the owner gives it back. */
  async input(what: Readonly<Record<string, unknown>>): Promise<void> { await this.ask('POST', '/hand', JSON.stringify(what)) }

  close(): void {
    this.isClosed = true
    clearTimeout(this.timer)
    this.line?.close()
  }
}

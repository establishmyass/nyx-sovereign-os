/**
 * The server's end of a WebSocket (RFC 6455). Node brings only the other end. It takes texts and bytes up to a size and
 * at a pace that the caller sets, and closes the line for whoever keeps to neither.
 * @module @nyx-os/kernel/web-socket
 */

import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

export interface SocketLimits {
  /** The largest message that may come in. */
  readonly maxBytes: number
  /** How many messages may come in within a second. */
  readonly perSecond: number
}

/** One open line, to write on. */
export interface SocketLine {
  send(message: string | Buffer): void
  close(code?: number, reason?: string): void
}

/** What hears the line. */
export interface SocketEars {
  heard(message: string | Buffer): void
  /** Once, whoever closed it. */
  closed(): void
}

const TEXT = 1
const BYTES = 2
const CLOSE = 8
const PING = 9
const PONG = 10
/** Somebody who takes nothing off the line can't fill the memory of the server. */
const MOST_UNSENT = 16_777_216
const TO_SAY_GOODBYE_MS = 2000

/** Whether this request asks for a WebSocket in the one version that there is. */
export const asksForSocket = ({ method, headers }: IncomingMessage): boolean => method === 'GET' && headers.upgrade?.toLowerCase() === 'websocket' && headers['sec-websocket-version'] === '13' && /^[A-Za-z0-9+/]{22}==$/.test(headers['sec-websocket-key'] ?? '')

/** The answer that opens the line. */
export function socketAnswer(key: string, protocol: string): string {
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
  return `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${protocol}\r\n\r\n`
}

export class ServerSocket implements SocketLine {
  private readonly socket: Duplex
  private readonly limits: SocketLimits
  private ears: SocketEars | undefined
  /** What came and isn't read yet. */
  private waiting: Buffer[] = []
  private have = 0
  private frame: { readonly isLast: boolean, readonly kind: number, readonly length: number, readonly mask: Buffer } | undefined
  /** A message that comes in several pieces. */
  private pieces: Buffer[] = []
  private kind = 0
  private size = 0
  private count = 0
  private since = 0
  private isOver = false

  constructor(socket: Duplex, limits: SocketLimits) {
    this.socket = socket
    this.limits = limits
    socket.on('error', () => undefined)
    socket.on('close', () => { this.over() })
    socket.on('end', () => { this.over(); socket.end() })
  }

  /** Begin to read. Whoever hears it has to be there first. */
  listen(ears: SocketEars, head: Buffer): void {
    this.ears = ears
    if (this.isOver) { ears.closed(); return }
    this.read(head)
    this.socket.on('data', (part: Buffer) => { this.read(part) })
  }

  send(message: string | Buffer): void {
    if (this.isOver) return
    if (this.socket.writableLength > MOST_UNSENT) { this.socket.destroy(); this.over(); return }
    this.write(typeof message === 'string' ? TEXT : BYTES, typeof message === 'string' ? Buffer.from(message) : message)
  }

  close(code = 1000, reason = ''): void {
    if (this.isOver) return
    const words = Buffer.from(reason).subarray(0, 120)
    const body = Buffer.alloc(2 + words.length)
    body.writeUInt16BE(code)
    words.copy(body, 2)
    this.write(CLOSE, body)
    this.socket.end()
    setTimeout(() => { this.socket.destroy() }, TO_SAY_GOODBYE_MS).unref()
    this.over()
  }

  private over(): void {
    if (this.isOver) return
    this.isOver = true
    this.waiting = []
    this.pieces = []
    this.ears?.closed()
  }

  private write(kind: number, body: Buffer): void {
    const head = Buffer.alloc(body.length < 126 ? 2 : body.length < 65_536 ? 4 : 10)
    head[0] = 0x80 | kind
    if (head.length === 2) head[1] = body.length
    else if (head.length === 4) { head[1] = 126; head.writeUInt16BE(body.length, 2) }
    else { head[1] = 127; head.writeBigUInt64BE(BigInt(body.length), 2) }
    this.socket.write(Buffer.concat([head, body]))
  }

  private read(part: Buffer): void {
    if (this.isOver || part.length === 0) return
    this.waiting.push(part)
    this.have += part.length
    while (!this.isOver && this.step());
  }
  /** The next bytes, as soon as all of them are there. */
  private take(count: number, isTaken = true): Buffer {
    if ((this.waiting[0]?.length ?? 0) < count) this.waiting = [Buffer.concat(this.waiting)]
    const [first = Buffer.alloc(0)] = this.waiting
    if (isTaken) { this.waiting[0] = first.subarray(count); this.have -= count; if (this.waiting[0].length === 0) this.waiting.shift() }
    return first.subarray(0, count)
  }

  private step(): boolean {
    if (this.frame === undefined) {
      if (this.have < 2) return false
      const [first = 0, second = 0] = this.take(2, false)
      const short = second & 0x7f
      const more = short === 126 ? 2 : short === 127 ? 8 : 0
      if (this.have < 6 + more) return false
      const head = this.take(6 + more)
      const length = more === 2 ? head.readUInt16BE(2) : more === 8 ? Number(head.readBigUInt64BE(2)) : short
      const kind = first & 0x0f
      const isLast = (first & 0x80) !== 0
      // A browser or a program always hides what it sends, and nothing here agreed on more than the plain form.
      if ((second & 0x80) === 0 || (first & 0x70) !== 0) return this.refuse(1002, 'This is no WebSocket.')
      if (kind >= CLOSE ? !isLast || length > 125 || kind > PONG : kind > BYTES || (kind === 0) === (this.pieces.length === 0)) return this.refuse(1002, 'This is no WebSocket.')
      if (kind < CLOSE && this.size + length > this.limits.maxBytes) return this.refuse(1009, 'That is too large.')
      if (!this.isInPace()) return this.refuse(1008, 'That is too much at once.')
      this.frame = { isLast, kind, length, mask: Buffer.from(head.subarray(2 + more)) }
    }
    const { isLast, kind, length, mask } = this.frame
    if (this.have < length) return false
    const body = length === 0 ? Buffer.alloc(0) : Buffer.from(this.take(length))
    for (let i = 0; i < length; i += 1) body[i] = (body[i] ?? 0) ^ (mask[i & 3] ?? 0)
    this.frame = undefined
    if (kind === CLOSE) { this.close(); return false }
    if (kind === PING) this.write(PONG, body)
    if (kind >= CLOSE) return true
    if (kind !== 0) this.kind = kind
    this.pieces.push(body)
    this.size += length
    if (!isLast) return true
    const whole = this.pieces.length === 1 ? body : Buffer.concat(this.pieces)
    this.pieces = []
    this.size = 0
    if (this.kind === BYTES) { this.ears?.heard(whole); return true }
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(whole) } catch { return this.refuse(1007, 'This is no text.') }
    this.ears?.heard(text)
    return true
  }

  private isInPace(): boolean {
    const now = Date.now()
    if (now - this.since >= 1000) { this.since = now; this.count = 0 }
    this.count += 1
    return this.count <= this.limits.perSecond
  }
  private refuse(code: number, why: string): false { this.close(code, why); return false }
}

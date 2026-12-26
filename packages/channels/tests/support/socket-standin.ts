/** A small WebSocket server for tests. It stands in for the ones of Discord, Feishu and OneBot. */

import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'

export interface Line {
  readonly request: IncomingMessage
  readonly send: (data: string | Buffer) => void
  /** End it as the real one does, with a code that says why. */
  readonly close: (code: number) => void
}

export interface SocketStandin {
  readonly url: string
  /** Every line that was opened, oldest first. */
  readonly lines: Line[]
  readonly close: () => Promise<void>
}

export async function startSocketStandin({ opened, hear, status }: {
  readonly opened?: (line: Line) => void
  readonly hear: (data: string | Buffer, line: Line) => void
  /** Refuse the line, and every other question, with this HTTP status. */
  readonly status?: (request: IncomingMessage) => number | undefined
}): Promise<SocketStandin> {
  const lines: Line[] = []
  const sockets = new Set<Duplex>()
  const server = createServer((request, response) => { response.writeHead(status?.(request) ?? 426).end() })
  server.on('upgrade', (request, socket: Duplex) => {
    sockets.add(socket)
    socket.on('error', () => undefined).on('close', () => sockets.delete(socket))
    const refused = status?.(request)
    if (refused !== undefined) { socket.end(`HTTP/1.1 ${refused} No\r\ncontent-length: 0\r\n\r\n`); return }
    const key = createHash('sha1').update(`${request.headers['sec-websocket-key'] ?? ''}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${key}\r\n\r\n`)
    const write = (kind: number, content: Buffer): void => {
      const long = Buffer.alloc(content.length > 65_535 ? 8 : content.length > 125 ? 2 : 0)
      if (long.length === 2) long.writeUInt16BE(content.length)
      if (long.length === 8) long.writeBigUInt64BE(BigInt(content.length))
      socket.write(Buffer.concat([Buffer.from([0x80 | kind, long.length === 8 ? 127 : long.length === 2 ? 126 : content.length]), long, content]))
    }
    const line: Line = {
      request,
      send: (data) => { write(typeof data === 'string' ? 1 : 2, Buffer.from(data as string)) },
      close: (code) => { const why = Buffer.alloc(2); why.writeUInt16BE(code); write(8, why); socket.end() },
    }
    lines.push(line)
    let rest = Buffer.alloc(0)
    socket.on('data', (part: Buffer) => {
      rest = Buffer.concat([rest, part])
      while (rest.length >= 6) {
        const short = (rest[1] ?? 0) & 0x7f
        const head = short === 126 ? 4 : short === 127 ? 10 : 2
        if (rest.length < head) return
        const length = short === 126 ? rest.readUInt16BE(2) : short === 127 ? Number(rest.readBigUInt64BE(2)) : short
        if (rest.length < head + 4 + length) return
        const mask = rest.subarray(head, head + 4)
        const content = Buffer.from(rest.subarray(head + 4, head + 4 + length)).map((byte, at) => byte ^ (mask[at % 4] ?? 0))
        const kind = (rest[0] ?? 0) & 0x0f
        rest = rest.subarray(head + 4 + length)
        if (kind === 8) { socket.end(); return }
        if (kind === 1 || kind === 2) hear(kind === 1 ? Buffer.from(content).toString('utf8') : Buffer.from(content), line)
      }
    })
    opened?.(line)
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, lines,
    close: () => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); server.closeAllConnections() }),
  }
}

/** Wait until something is so. */
export async function until<T>(look: () => T | undefined | false, ms = 5000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const found = look()
    if (found !== undefined && found !== false) return found
    if (Date.now() > end) throw new Error(`This didn't happen: ${look.toString()}`)
    await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
  }
}

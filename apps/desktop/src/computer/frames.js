/**
 * The computer's end of a WebSocket (RFC 6455) on a line that is open already, such as a socket between two containers.
 * Node's own WebSocket only dials to an address. The server's end is packages/kernel/src/web-socket.ts, and it alone is
 * on the other side: it sends every message in one piece.
 */

import { LIMITS } from './messages.js'

const [TEXT, BYTES, CLOSE, PING, PONG] = [1, 2, 8, 9, 10]

/**
 * @param {import('node:stream').Duplex} socket
 * @param {{ heard: (message: string) => void, closed: () => void }} ears
 */
export function openFrames(socket, { heard, closed }) {
  /** @type {Buffer} */
  let rest = Buffer.alloc(0)
  let isOver = false
  function over() {
    if (isOver) return
    isOver = true
    socket.destroy()
    closed()
  }
  /** @param {number} kind @param {Buffer} body */
  function write(kind, body) {
    if (isOver) return
    const long = body.length < 126 ? 0 : body.length < 65_536 ? 2 : 8
    // The last four bytes hide the message from a proxy on the way. There is none here, and zeros change nothing.
    const head = Buffer.alloc(2 + long + 4)
    head[0] = 0x80 | kind
    head[1] = 0x80 | (long === 0 ? body.length : long === 2 ? 126 : 127)
    if (long === 2) head.writeUInt16BE(body.length, 2)
    if (long === 8) head.writeBigUInt64BE(BigInt(body.length), 2)
    socket.write(Buffer.concat([head, body]))
  }
  /** Take the next message off, as soon as all of it is there. */
  function step() {
    if (rest.length < 2) return false
    const [first, short] = rest
    const long = short === 126 ? 2 : short === 127 ? 8 : 0
    if (rest.length < 2 + long) return false
    const length = long === 2 ? rest.readUInt16BE(2) : long === 8 ? Number(rest.readBigUInt64BE(2)) : short
    if (length > LIMITS.fromServerBytes) { over(); return false }
    if (rest.length < 2 + long + length) return false
    const body = rest.subarray(2 + long, 2 + long + length)
    rest = rest.subarray(2 + long + length)
    if (first === (0x80 | TEXT)) heard(body.toString())
    else if (first === (0x80 | PING)) write(PONG, body)
    else { over(); return false }
    return true
  }
  socket.on('data', (/** @type {Buffer} */ part) => { rest = rest.length === 0 ? part : Buffer.concat([rest, part]); while (!isOver && step()); })
  for (const name of ['error', 'end', 'close']) socket.on(name, over)

  return {
    /** @param {string | Buffer} message */
    send: (message) => { write(typeof message === 'string' ? TEXT : BYTES, typeof message === 'string' ? Buffer.from(message) : message) },
    close() { write(CLOSE, Buffer.alloc(0)); over() },
  }
}

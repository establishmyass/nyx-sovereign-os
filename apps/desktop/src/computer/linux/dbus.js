/** D-Bus with nothing but Node: calls and signals. File descriptors can't be sent this way, so nothing here needs any. */

import { createConnection } from 'node:net'

/** @typedef {{ sig: string, value: unknown }} Variant */
/** @typedef {{ call: (to: string, path: string, face: string, member: string, sig?: string, args?: unknown[], ms?: number) => Promise<any[]>, on: (from: { path?: string, face: string, member: string }, heard: (args: any[], path: string) => void) => Promise<() => void>, name: string, close: () => void, readonly isOpen: boolean }} Bus */

const ANSWER_MS = 5000
const DBUS = /** @type {const} */ (['org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus'])
const SIZES = /** @type {Record<string, number>} */ ({ y: 1, g: 1, v: 1, n: 2, q: 2, b: 4, i: 4, u: 4, h: 4, s: 4, o: 4, a: 4, x: 8, t: 8, d: 8, '(': 8, '{': 8 })

/** Say of which type a value is, where D-Bus leaves that open. @param {string} sig @param {unknown} value @returns {Variant} */
export const variant = (sig, value) => ({ sig, value })

/** One whole type at the start of a signature. @param {string} sig */
function firstType(sig) {
  if (sig[0] === 'a') return `a${/** @type {string} */ (firstType(sig.slice(1)))}`
  if (sig[0] !== '(' && sig[0] !== '{') return sig.slice(0, 1)
  let depth = 0
  for (let i = 0; i < sig.length; i += 1) {
    if (sig[i] === '(' || sig[i] === '{') depth += 1
    if (sig[i] === ')' || sig[i] === '}') depth -= 1
    if (depth === 0) return sig.slice(0, i + 1)
  }
  throw new Error('A broken D-Bus signature.')
}
/** @param {string} sig */
function types(sig) {
  const all = []
  for (let rest = sig; rest !== ''; rest = rest.slice(/** @type {string} */ (all.at(-1)).length)) all.push(firstType(rest))
  return all
}

class Writer {
  bytes = Buffer.alloc(256)
  at = 0
  /** @param {number} more */
  room(more) {
    if (this.at + more <= this.bytes.length) return
    const next = Buffer.alloc(Math.max(this.bytes.length * 2, this.at + more))
    this.bytes.copy(next)
    this.bytes = next
  }
  /** @param {number} size */
  align(size) { const to = Math.ceil(this.at / size) * size; this.room(to - this.at); this.at = to }
  /** @param {string} type @param {any} value */
  write(type, value) {
    const kind = type[0]
    this.align(SIZES[kind])
    this.room(16)
    if (kind === 'y') this.at = this.bytes.writeUInt8(value, this.at)
    else if (kind === 'n') this.at = this.bytes.writeInt16LE(value, this.at)
    else if (kind === 'q') this.at = this.bytes.writeUInt16LE(value, this.at)
    else if (kind === 'b') this.at = this.bytes.writeUInt32LE(value ? 1 : 0, this.at)
    else if (kind === 'i') this.at = this.bytes.writeInt32LE(value, this.at)
    else if (kind === 'u') this.at = this.bytes.writeUInt32LE(value, this.at)
    else if (kind === 'x') this.at = this.bytes.writeBigInt64LE(BigInt(value), this.at)
    else if (kind === 't') this.at = this.bytes.writeBigUInt64LE(BigInt(value), this.at)
    else if (kind === 'd') this.at = this.bytes.writeDoubleLE(value, this.at)
    else if (kind === 's' || kind === 'o' || kind === 'g') {
      const text = Buffer.from(String(value))
      this.at = kind === 'g' ? this.bytes.writeUInt8(text.length, this.at) : this.bytes.writeUInt32LE(text.length, this.at)
      this.room(text.length + 1)
      this.at += text.copy(this.bytes, this.at)
      this.at = this.bytes.writeUInt8(0, this.at)
    } else if (kind === 'v') {
      this.write('g', value.sig)
      this.write(value.sig, value.value)
    } else if (kind === 'a') {
      const size = this.at
      const inner = type.slice(1)
      this.at += 4
      this.align(SIZES[inner[0]])
      const start = this.at
      for (const item of inner[0] === '{' && !Array.isArray(value) ? Object.entries(value) : value) this.write(inner, item)
      this.bytes.writeUInt32LE(this.at - start, size)
    } else {
      for (const [i, part] of types(type.slice(1, -1)).entries()) this.write(part, value[i])
    }
  }
}

/** @param {Buffer} bytes @param {number} start */
function reader(bytes, start = 0) {
  let at = start
  const align = (/** @type {number} */ size) => { at = Math.ceil(at / size) * size }
  /** @param {string} type @returns {any} */
  function read(type) {
    const kind = type[0]
    align(SIZES[kind])
    const from = at
    switch (kind) {
      case 'y': at += 1; return bytes.readUInt8(from)
      case 'n': at += 2; return bytes.readInt16LE(from)
      case 'q': at += 2; return bytes.readUInt16LE(from)
      case 'b': at += 4; return bytes.readUInt32LE(from) !== 0
      case 'i': at += 4; return bytes.readInt32LE(from)
      case 'u': case 'h': at += 4; return bytes.readUInt32LE(from)
      case 'x': at += 8; return Number(bytes.readBigInt64LE(from))
      case 't': at += 8; return Number(bytes.readBigUInt64LE(from))
      case 'd': at += 8; return bytes.readDoubleLE(from)
      case 's': case 'o': case 'g': {
        const length = kind === 'g' ? bytes.readUInt8(from) : bytes.readUInt32LE(from)
        const text = from + (kind === 'g' ? 1 : 4)
        at = text + length + 1
        return bytes.toString('utf8', text, text + length)
      }
      case 'v': return read(read('g'))
      case 'a': {
        const length = read('u')
        const inner = type.slice(1)
        align(SIZES[inner[0]])
        const end = at + length
        const items = []
        while (at < end) items.push(read(inner))
        return inner[0] === '{' ? Object.fromEntries(items) : items
      }
      default: return types(type.slice(1, -1)).map(read)
    }
  }
  return read
}

/** @param {{ type: number, flags?: number, serial: number, fields: [number, string, unknown][], sig?: string, args?: unknown[] }} message */
export function writeMessage({ type, flags = 0, serial, fields, sig = '', args = [] }) {
  const body = new Writer()
  for (const [i, part] of types(sig).entries()) body.write(part, args[i])
  const head = new Writer()
  for (const [kind, value] of /** @type {const} */ ([['y', 0x6c], ['y', type], ['y', flags], ['y', 1], ['u', body.at], ['u', serial]])) head.write(kind, value)
  head.write('a(yv)', [...fields, ...(sig === '' ? [] : [[8, 'g', sig]])].map(([code, kind, value]) => [code, variant(String(kind), value)]))
  head.align(8)
  return Buffer.concat([head.bytes.subarray(0, head.at), body.bytes.subarray(0, body.at)])
}

/** The first whole message in what came, or nothing yet. @param {Buffer} bytes */
export function readMessage(bytes) {
  if (bytes.length < 16) return undefined
  if (bytes[0] !== 0x6c) throw new Error('D-Bus answers in a way that can\'t be read.')
  const start = Math.ceil((16 + bytes.readUInt32LE(12)) / 8) * 8
  const size = start + bytes.readUInt32LE(4)
  if (bytes.length < size) return undefined
  /** @type {Record<number, any>} */
  const fields = Object.fromEntries(reader(bytes, 12)('a(yv)'))
  const { 1: path, 2: face, 3: member, 4: error, 5: replyTo, 7: sender, 8: sig = '' } = fields
  // A copy, so that the places in it count from its start.
  const read = reader(Buffer.from(bytes.subarray(start, size)))
  return { type: bytes[1], flags: bytes[2], serial: bytes.readUInt32LE(8), path, face, member, error, replyTo, sender, size, args: () => types(sig).map(read) }
}

/** Where the bus listens. @param {string} address such as "unix:path=/run/user/1000/bus" */
export function placeOf(address) {
  for (const one of address.split(';')) {
    const parts = Object.fromEntries(one.replace(/^unix:/, '').split(',').map((part) => { const [name, ...value] = part.split('='); return [name, decodeURIComponent(value.join('='))] }))
    if (one.startsWith('unix:') && parts['path'] !== undefined) return parts['path']
    if (one.startsWith('unix:') && parts['abstract'] !== undefined) return `\0${parts['abstract']}`
  }
  throw new Error('The bus of this desktop can\'t be reached.')
}

/** @param {string} address @returns {Promise<Bus>} */
export async function openBus(address) {
  const line = createConnection({ path: placeOf(address) })
  /** @type {Map<number, { done: (args: any[]) => void, fail: (error: Error) => void }>} */
  const waiting = new Map()
  /** @type {Set<{ path?: string, face: string, member: string, heard: (args: any[], path: string) => void }>} */
  const hearing = new Set()
  let [serial, isOpen, isIn] = [0, true, false]
  /** @type {Buffer} */
  let rest = Buffer.alloc(0)
  /** @type {(problem?: Error) => void} */
  let entered = () => undefined

  function gone() {
    isOpen = false
    entered(new Error('The bus of this desktop doesn\'t answer.'))
    for (const { fail } of waiting.values()) fail(new Error('The bus of this desktop is gone.'))
    waiting.clear()
  }
  /** @param {NonNullable<ReturnType<typeof readMessage>>} message */
  function take({ type, flags, serial: theirs, path, face, member, error, replyTo, sender, args }) {
    if (type === 4) { for (const one of hearing) if (one.face === face && one.member === member && (one.path === undefined || one.path === path)) one.heard(args(), path) }
    else if (type === 1 && (flags & 1) === 0) line.write(writeMessage({ type: 3, flags: 1, serial: serial += 1, fields: [[4, 's', 'org.freedesktop.DBus.Error.UnknownMethod'], [5, 'u', theirs], [6, 's', sender]] }))
    const one = waiting.get(replyTo)
    if (one === undefined || (type !== 2 && type !== 3)) return
    waiting.delete(replyTo)
    if (type === 2) one.done(args())
    else one.fail(Object.assign(new Error(String(args()[0] ?? error)), { code: error }))
  }
  line.on('data', (data) => {
    rest = rest.length === 0 ? data : Buffer.concat([rest, data])
    if (!isIn) {
      const end = rest.indexOf('\r\n')
      if (end < 0) return
      if (!rest.toString('latin1', 0, end).startsWith('OK')) { line.destroy(); return }
      isIn = true
      rest = rest.subarray(end + 2)
      line.write('BEGIN\r\n')
      entered()
    }
    try {
      for (let message = readMessage(rest); message !== undefined; message = readMessage(rest)) { rest = rest.subarray(message.size); take(message) }
    } catch { line.destroy() }
  })
  line.on('error', gone)
  line.on('close', gone)

  /** @type {Bus['call']} */
  function call(to, path, face, member, sig = '', args = [], ms = ANSWER_MS) {
    if (!isOpen) return Promise.reject(new Error('The bus of this desktop is gone.'))
    const mine = serial += 1
    return new Promise((done, fail) => {
      const timer = setTimeout(() => { waiting.delete(mine); fail(new Error('It doesn\'t answer.')) }, ms)
      waiting.set(mine, { done: (answer) => { clearTimeout(timer); done(answer) }, fail: (error) => { clearTimeout(timer); fail(error) } })
      line.write(writeMessage({ type: 1, serial: mine, fields: [[1, 'o', path], [2, 's', face], [3, 's', member], [6, 's', to]], sig, args }))
    })
  }
  await new Promise((done, fail) => {
    entered = problem => problem === undefined ? done(undefined) : fail(problem)
    line.write(`\0AUTH EXTERNAL ${Buffer.from(String(process.getuid?.() ?? '')).toString('hex')}\r\n`)
  })
  const [name] = await call(...DBUS, 'Hello')
  return {
    call, name,
    get isOpen() { return isOpen },
    async on({ path, face, member }, heard) {
      const one = { ...(path === undefined ? {} : { path }), face, member, heard }
      const rule = `type='signal',interface='${face}',member='${member}'${path === undefined ? '' : `,path='${path}'`}`
      hearing.add(one)
      await call(...DBUS, 'AddMatch', 's', [rule])
      return () => { hearing.delete(one); void call(...DBUS, 'RemoveMatch', 's', [rule]).catch(() => undefined) }
    },
    close() { line.destroy() },
  }
}

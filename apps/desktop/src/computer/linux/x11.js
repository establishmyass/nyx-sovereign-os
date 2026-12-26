/** The X server with nothing but Node: its windows, its picture, its keys, and what comes from the owner's own hands. */

import { readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir, hostname } from 'node:os'

/** @typedef {import('../driver.js').Area} Area */
/** @typedef {{ major: number, event: number }} Extension */
/** @typedef {{ kind: 'move' | 'button' | 'buttonUp' | 'key' | 'keyUp', detail: number, source: number }} Raw what a device did, before any window gets it */

const NOTHING = Buffer.alloc(0)
const LINE_GONE = 'The screen of this computer can\'t be reached any more.'
/** @type {Record<number, Raw['kind']>} */
const RAW = { 13: 'key', 14: 'keyUp', 15: 'button', 16: 'buttonUp', 17: 'move' }

/** Where the server is and which screen. @param {string} display such as ":0" or ":1.0" */
export function readDisplay(display) {
  const [, host = '', number] = /^(.*):(\d+)(?:\.\d+)?$/.exec(display) ?? []
  if (number === undefined) throw new Error('This computer has no screen that Nyx can find.')
  return { host: host === 'unix' ? '' : host, number }
}

/** The key that the X server wants, from the file that the desktop wrote. @param {Buffer} file @param {string} number @param {string} host */
export function readAuthority(file, number, host) {
  let at = 0
  const part = () => { const length = file.readUInt16BE(at); at += 2 + length; return file.subarray(at - length, at) }
  let any
  while (at + 2 < file.length) {
    const family = file.readUInt16BE(at)
    at += 2
    const [address, display, name, data] = [part().toString(), part().toString(), part().toString(), part()]
    if (name !== 'MIT-MAGIC-COOKIE-1' || (display !== '' && display !== number)) continue
    // 256 is this computer, 65535 any.
    if (family === 65_535 || (family === 256 && address === host)) return data
    any ??= data
  }
  return any
}

/** @param {number} opcode @param {number} data @param {Buffer} [body] */
function request(opcode, data, body = NOTHING) {
  const length = 4 + Math.ceil(body.length / 4) * 4
  const out = Buffer.alloc(length)
  out.writeUInt8(opcode, 0)
  out.writeUInt8(data & 255, 1)
  out.writeUInt16LE(length / 4, 2)
  body.copy(out, 4)
  return out
}
/** @param {...number} values */
export function words32(...values) { const out = Buffer.alloc(values.length * 4); for (const [i, value] of values.entries()) out.writeInt32LE(value | 0, i * 4); return out }
/** @param {...number} values */
const words16 = (...values) => { const out = Buffer.alloc(values.length * 2); for (const [i, value] of values.entries()) out.writeInt16LE((value << 16) >> 16, i * 2); return out }

/** @param {string} display @param {NodeJS.ProcessEnv} [env] */
export async function openX(display, env = process.env) {
  const { host, number } = readDisplay(display)
  const cookie = await readFile(env['XAUTHORITY'] || `${homedir()}/.Xauthority`).then(file => readAuthority(file, number, hostname()), () => undefined)
  const dial = (/** @type {import('node:net').NetConnectOpts} */ where) => new Promise((done, fail) => {
    const line = createConnection(where)
    line.once('connect', () => { line.off('error', fail); done(line) })
    line.once('error', fail)
  })
  const place = `/tmp/.X11-unix/X${number}`
  /** @type {import('node:net').Socket} */
  const line = await (host === '' ? dial({ path: place }).catch(() => dial({ path: `\0${place}` })) : dial({ host, port: 6000 + Number(number) })).catch(() => { throw new Error('The screen of this computer can\'t be reached.') })

  let isOpen = true
  let serial = 0
  /** @type {Map<number, { done: (answer: Buffer) => void, fail: (error: Error) => void }>} */
  const waiting = new Map()
  /** @type {(raw: Raw) => void} */
  let heard = () => undefined
  let gone = () => undefined
  let xinput = 0
  /** @type {Buffer[]} */
  let parts = []
  let size = 0
  let needed = 8
  /** @type {((hello: Buffer) => void) | undefined} */
  let greeted

  /** @param {Buffer} message */
  function take(message) {
    if (greeted !== undefined) { greeted(message); greeted = undefined; return }
    const kind = message[0]
    if (kind === 0 || kind === 1) {
      // Only 16 bits of the number come back. The oldest one that fits is it.
      const low = message.readUInt16LE(2)
      for (const [one, { done, fail }] of waiting) {
        if ((one & 0xffff) !== low) continue
        waiting.delete(one)
        if (kind === 1) done(message)
        else fail(new Error(`The X server said no (${message[1]}).`))
        break
      }
    } else if ((kind & 127) === 35 && message[1] === xinput) {
      const what = RAW[message.readUInt16LE(8)]
      if (what !== undefined && !((what === 'key' || what === 'button') && (message.readUInt32LE(24) & 0x10000) !== 0)) heard({ kind: what, detail: message.readUInt32LE(16), source: message.readUInt16LE(20) })
    }
  }
  /** How long the message is that begins here. @param {Buffer} head */
  function lengthOf(head) {
    if (greeted !== undefined) return 8 + head.readUInt16LE(6) * 4
    return head[0] === 1 || (head[0] & 127) === 35 ? 32 + head.readUInt32LE(4) * 4 : 32
  }
  line.on('data', (data) => {
    parts.push(data)
    size += data.length
    // A picture comes in many parts, so they are put together only when all of it is there.
    while (size >= needed) {
      const all = parts.length === 1 ? parts[0] : Buffer.concat(parts, size)
      let at = 0
      for (;;) {
        needed = 8
        if (all.length - at < 8) break
        needed = lengthOf(all.subarray(at, at + 8))
        if (all.length - at < needed) break
        take(all.subarray(at, at + needed))
        at += needed
      }
      const rest = all.subarray(at)
      ;[parts, size] = [[rest], rest.length]
    }
  })
  function end() {
    if (!isOpen) return
    isOpen = false
    for (const { fail } of waiting.values()) fail(new Error(LINE_GONE))
    waiting.clear()
    gone()
  }
  line.on('error', end)
  line.on('close', end)

  const cookieName = cookie === undefined ? NOTHING : Buffer.from('MIT-MAGIC-COOKIE-1\0\0')
  const greeting = Buffer.alloc(12)
  greeting.set([0x6c, 0, 11], 0)
  greeting.writeUInt16LE(cookie === undefined ? 0 : 18, 6)
  greeting.writeUInt16LE(cookie?.length ?? 0, 8)
  /** @type {Promise<Buffer>} */
  const hello = new Promise((done, fail) => { greeted = done; gone = () => { fail(new Error(LINE_GONE)) } })
  line.write(Buffer.concat([greeting, cookieName, cookie ?? NOTHING]))
  const setup = await hello
  gone = () => undefined
  if (setup[0] !== 1) { line.destroy(); throw new Error('The screen of this computer didn\'t let Nyx in.') }
  const [minCode, maxCode] = [setup[34], setup[35]]
  const formats = setup[29]
  const screenAt = 40 + Math.ceil(setup.readUInt16LE(24) / 4) * 4 + formats * 8
  const root = setup.readUInt32LE(screenAt)

  /** Send what gets no answer. @param {Buffer} message */
  function send(message) {
    if (!isOpen) throw new Error(LINE_GONE)
    serial += 1
    line.write(message)
  }
  /** @param {Buffer} message @returns {Promise<Buffer>} */
  const ask = message => new Promise((done, fail) => { send(message); waiting.set(serial, { done, fail }) })

  /** @type {Map<string, Promise<number>>} */
  const atoms = new Map()
  /** @param {string} name */
  function atom(name) {
    const old = atoms.get(name)
    if (old !== undefined) return old
    const next = ask(request(16, 0, Buffer.concat([words16(name.length, 0), Buffer.from(name)]))).then(answer => answer.readUInt32LE(8))
    atoms.set(name, next)
    return next
  }
  /** @param {string} name @returns {Promise<Extension | undefined>} */
  async function extension(name) {
    const answer = await ask(request(98, 0, Buffer.concat([words16(name.length, 0), Buffer.from(name)])))
    return answer[8] === 1 ? { major: answer[9], event: answer[10] } : undefined
  }
  const [xtest, xi, xres] = await Promise.all(['XTEST', 'XInputExtension', 'X-Resource'].map(extension))
  if (xi !== undefined) {
    xinput = xi.major
    await ask(request(xi.major, 47, words16(2, 2))).catch(() => { xinput = 0 })
  }
  const canTellProcess = xres !== undefined && await ask(request(xres.major, 0, Buffer.from([1, 2, 0, 0]))).then(answer => answer.readUInt16LE(8) > 1 || answer.readUInt16LE(10) >= 2, () => false)

  /** @param {number} window @param {string} name @returns {Promise<Buffer>} */
  async function property(window, name) {
    const answer = await ask(request(20, 0, words32(window, await atom(name), 0, 0, 65_536))).catch(() => undefined)
    if (answer === undefined || answer[1] === 0) return NOTHING
    return answer.subarray(32, 32 + answer.readUInt32LE(16) * answer[1] / 8)
  }
  /** @param {number} window @param {string} name */
  const numbers = async (window, name) => { const value = await property(window, name); return Array.from({ length: Math.floor(value.length / 4) }, (_, i) => value.readUInt32LE(i * 4)) }

  return {
    root, minCode, maxCode, atom, property, numbers,
    canSend: xtest !== undefined, canHear: xinput !== 0,
    get isOpen() { return isOpen },
    /** @param {() => void} heardIt */
    onGone(heardIt) { gone = () => { heardIt(); return undefined } },
    close() { gone = () => undefined; line.destroy() },
    /** Resolves when the server has done everything up to here. */
    sync: async () => { await ask(request(43, 0)) },
    /** The windows inside, the one on top first, and which one they are in. @param {number} window */
    async inside(window) {
      const answer = await ask(request(15, 0, words32(window))).catch(() => undefined)
      if (answer === undefined) return { parent: 0, children: [] }
      return { parent: answer.readUInt32LE(12), children: Array.from({ length: answer.readUInt16LE(16) }, (_, i) => answer.readUInt32LE(32 + i * 4)).reverse() }
    },
    /** Whether it can be seen at all. @param {number} window */
    async isShown(window) { const answer = await ask(request(3, 0, words32(window))).catch(() => undefined); return answer !== undefined && answer.readUInt16LE(12) === 1 && answer[26] === 2 },
    /** @param {number} drawable @returns {Promise<{ area: Area, border: number, depth: number } | undefined>} with the border, inside of the window that it is in */
    async size(drawable) {
      const answer = await ask(request(14, 0, words32(drawable))).catch(() => undefined)
      return answer === undefined ? undefined : { area: { x: answer.readInt16LE(12), y: answer.readInt16LE(14), width: answer.readUInt16LE(16), height: answer.readUInt16LE(18) }, border: answer.readUInt16LE(20), depth: answer[1] }
    },
    /** Where its corner is on the screen. @param {number} window */
    async corner(window) { const answer = await ask(request(40, 0, words32(window, root, 0))).catch(() => undefined); return answer === undefined ? undefined : { x: answer.readInt16LE(12), y: answer.readInt16LE(14) } },
    /** Which process it belongs to. The server itself knows, and a window can't lie about it. @param {number} window */
    async process(window) {
      const answer = canTellProcess && xres !== undefined ? await ask(request(xres.major, 4, words32(1, window, 2))).catch(() => undefined) : undefined
      if (answer !== undefined && answer.readUInt32LE(8) > 0 && answer.readUInt32LE(40) >= 4) return answer.readUInt32LE(44)
      return (await numbers(window, '_NET_WM_PID'))[0] ?? 0
    },
    /** Which window gets the keys. @returns {Promise<number>} */
    focused: async () => (await ask(request(43, 0))).readUInt32LE(8),
    /** @param {string} name of a selection */
    owner: async name => (await ask(request(23, 0, words32(await atom(name))))).readUInt32LE(8),
    /** Where the mouse is, and which modifiers are on. */
    async pointer() { const answer = await ask(request(38, 0, words32(root))); return { x: answer.readInt16LE(16), y: answer.readInt16LE(18), mask: answer.readUInt16LE(24) } },
    /** Pixels as the screen has them: blue, green, red and one more. @param {number} drawable @param {Area} area */
    async pixels(drawable, { x, y, width, height }) {
      const answer = await ask(request(73, 2, Buffer.concat([words32(drawable), words16(x, y, width, height), words32(-1)])))
      const bytes = answer.subarray(32, 32 + width * height * 4)
      if (![24, 32].includes(answer[1]) || bytes.length < width * height * 4) throw new Error('This screen has too few colours for a picture.')
      return bytes
    },
    /** @param {number} window @param {string} type @param {number[]} data what a program asks of the window manager */
    async tellManager(window, type, data) {
      const event = Buffer.alloc(32)
      event.set([33, 32], 0)
      words32(window, await atom(type), ...data).copy(event, 4)
      send(request(25, 0, Buffer.concat([words32(root, 0x180000), event])))
    },
    /** The signs on each key: `wide` of them, from the first key on. */
    async keyboard() {
      const answer = await ask(request(101, 0, Buffer.from([minCode, maxCode - minCode + 1, 0, 0])))
      const wide = answer[1]
      return { wide, signs: Array.from({ length: (maxCode - minCode + 1) * wide }, (_, i) => answer.readUInt32LE(32 + i * 4)) }
    },
    /** Put a sign on a key that has none, or take it away again with 0. @param {number} code @param {number} sign */
    setKey(code, sign) { send(request(100, 1, Buffer.concat([Buffer.from([code, 2, 0, 0]), words32(sign, sign)]))) },
    /** As if a device had done it. @param {2 | 3 | 4 | 5 | 6} kind key down, key up, button down, button up, mouse moved @param {number} detail @param {{ x: number, y: number }} [point] */
    fake(kind, detail, { x, y } = { x: 0, y: 0 }) {
      if (xtest === undefined) throw new Error('This screen takes no keys from programs.')
      send(request(xtest.major, 2, Buffer.concat([Buffer.from([kind, detail, 0, 0]), words32(0, kind === 6 ? root : 0, 0, 0), words16(x, y), words32(0, 0)])))
    },
    /** The devices that stand for programs like this one, and not for a hand. */
    async pretended() {
      const answer = await ask(request(xinput, 48, words16(0, 0)))
      const found = new Set()
      for (let at = 32, left = answer.readUInt16LE(8); left > 0; left -= 1) {
        const [classes, letters] = [answer.readUInt16LE(at + 6), answer.readUInt16LE(at + 8)]
        if (/XTEST (?:pointer|keyboard)$/.test(answer.toString('utf8', at + 12, at + 12 + letters))) found.add(answer.readUInt16LE(at))
        at += 12 + Math.ceil(letters / 4) * 4
        for (let i = 0; i < classes; i += 1) at += answer.readUInt16LE(at + 2) * 4
      }
      return found
    },
    /** Hear every device, whichever window gets it. @param {(raw: Raw) => void} listener */
    async hear(listener) {
      heard = listener
      // Bits 13 to 17, for all the main devices.
      send(request(xinput, 46, Buffer.concat([words32(root), words16(1, 0), words16(1, 1), words32(0x3e000)])))
      await ask(request(43, 0))
      return () => { heard = () => undefined; if (isOpen) send(request(xinput, 46, Buffer.concat([words32(root), words16(1, 0), words16(1, 1), words32(0)]))) }
    },
  }
}
/** @typedef {Awaited<ReturnType<typeof openX>>} X */

/**
 * The owner's own mouse and keyboard on Wayland, straight from the devices. No desktop tells a program about keys that
 * go to another one. What Nyx sends herself goes to the desktop and never comes past here, so all of this is the owner.
 */

import { closeSync, constants, openSync, readSync } from 'node:fs'
import { access, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Nobody can wait for a device without a thread of its own, so look often. */
const EACH_MS = 12
const NEW_DEVICES_MS = 2000
/** `struct input_event`: the time, then what, which and how much. */
const TIME = ['ia32', 'arm'].includes(process.arch) ? 8 : 16
const SIZE = TIME + 8
const [KEY, MOVED, PLACED] = [1, 2, 3]
const ESCAPE = 1
const TOUCH = 0x14a
const FIRST_BUTTON = 0x100
/** Keyboard, mouse, touch and pen. A lid, a power button or a game controller is no hand on this computer. */
const WANTED = [ESCAPE, 0x110, TOUCH, 0x140]
const WHEELS = [6, 8]
/** A pad or a touch screen counts in finer steps than the screen. */
const FINE = 10
const TAP_MS = 250

/** @param {string} words the keys that a device has, as the kernel writes them */
export function isHand(words) {
  const parts = words.trim().split(/\s+/).reverse().map(part => BigInt(`0x${part || '0'}`))
  const bits = BigInt(TIME * 4)
  return WANTED.some((key) => { const part = parts[Math.floor(key / Number(bits))]; return part !== undefined && ((part >> (BigInt(key) % bits)) & 1n) === 1n })
}

/** Turn what one device says into what the owner did. @param {import('../driver.js').Ears['hand']} hand @param {() => number} [now] */
export function readHand(hand, now = Date.now) {
  /** @type {Map<number, number>} */
  const places = new Map()
  let touched = 0
  return (/** @type {Buffer} */ bytes) => {
    for (let at = 0; at + SIZE <= bytes.length; at += SIZE) {
      const [type, code, value] = [bytes.readUInt16LE(at + TIME), bytes.readUInt16LE(at + TIME + 2), bytes.readInt32LE(at + TIME + 4)]
      if (type === KEY && code === TOUCH) {
        places.clear()
        if (value === 1) touched = now()
        else if (now() - touched < TAP_MS) hand({ kind: 'press' })
      } else if (type === KEY && value === 1 && (code < FIRST_BUTTON || code < 0x140 || code > 0x14f)) {
        hand(code >= FIRST_BUTTON && code < 0x160 ? { kind: 'press' } : { kind: 'key', isEscape: code === ESCAPE })
      } else if (type === MOVED) {
        hand(WHEELS.includes(code) ? { kind: 'press' } : { kind: 'move', by: Math.abs(value) })
      } else if (type === PLACED && (code === 0 || code === 1)) {
        const before = places.get(code)
        places.set(code, value)
        if (before !== undefined) hand({ kind: 'move', by: Math.abs(value - before) / FINE })
      }
    }
  }
}

export function openDevices({ devices = '/dev/input', about = '/sys/class/input' } = {}) {
  /** The devices that a hand is on. @returns {Promise<string[]>} */
  async function hands() {
    const names = (await readdir(devices).catch(() => [])).filter(name => /^event\d+$/.test(name))
    const fits = await Promise.all(names.map(async name => isHand(await readFile(join(about, name, 'device/capabilities/key'), 'utf8').catch(() => '0'))))
    return names.filter((_, i) => fits[i])
  }
  return {
    /** Whether all of them can be heard. */
    async canHear() {
      const names = await hands()
      return names.length > 0 && (await Promise.all(names.map(name => access(join(devices, name), constants.R_OK).then(() => true, () => false)))).every(Boolean)
    },
    /** @param {import('../driver.js').Ears} ears @returns {Promise<() => void>} */
    async listen({ hand, deaf }) {
      /** @type {Map<string, { file: number, take: (bytes: Buffer) => void }>} */
      const open = new Map()
      const bytes = Buffer.alloc(SIZE * 64)
      async function find() {
        for (const name of await hands()) {
          if (open.has(name)) continue
          try { open.set(name, { file: openSync(join(devices, name), constants.O_RDONLY | constants.O_NONBLOCK), take: readHand(hand) }) } catch { /* It comes with the next look, or canHear says so. */ }
        }
      }
      function look() {
        for (const [name, { file, take }] of open) {
          try {
            for (let count = readSync(file, bytes); count > 0; count = readSync(file, bytes)) { take(bytes.subarray(0, count)); if (count < bytes.length) break }
          } catch (error) {
            if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EAGAIN') continue
            // Pulled out.
            open.delete(name)
            closeSync(file)
            if (open.size === 0) { stop(); deaf('Mouse and keyboard are gone.'); return }
          }
        }
      }
      await find()
      if (open.size === 0) throw new Error('Nyx can\'t notice your mouse and keyboard here.')
      const timers = [setInterval(look, EACH_MS), setInterval(() => { void find() }, NEW_DEVICES_MS)]
      function stop() {
        for (const timer of timers) clearInterval(timer)
        for (const { file } of open.values()) closeSync(file)
        open.clear()
      }
      return stop
    },
  }
}

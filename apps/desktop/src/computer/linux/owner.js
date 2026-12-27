/**
 * The owner's eyes and hands on a desktop that nobody sits at. They have a line of their own to the X server, so the
 * driver hears them like any other hand that isn't hers: they take over at once, and Escape twice stops her.
 */

import { readKeys } from '../keys.js'
import { openHands } from './hands.js'
import { redFirst } from './windows.js'
import { openX } from './x11.js'

const [LEFT, RIGHT] = [1, 3]
const WHEEL = { up: 4, down: 5, left: 6, right: 7 }
/** What one step of the wheel moves, in most programs. */
const WHEEL_POINTS = 50
const MOST_WHEEL = 30
const MOST_LETTERS = 10_000

/** @param {string} display such as ":99" */
export async function openOwner(display) {
  const x = await openX(display)
  const hands = openHands(x)
  const area = (await x.size(x.root))?.area
  if (area === undefined || !x.canSend) { x.close(); throw new Error('This screen takes no keys from programs.') }
  const { width, height } = area
  const never = new AbortController().signal

  /** @param {any} input */
  function pointOf({ x: left, y: top }) {
    if (!Number.isInteger(left) || !Number.isInteger(top) || left < 0 || top < 0 || left >= width || top >= height) throw new Error('This point lies outside of the screen.')
    return { x: left, y: top }
  }
  /** @param {{ x: number, y: number }} point @param {unknown} by @param {number} back @param {number} on */
  async function roll(point, by, back, on) {
    const steps = Math.min(MOST_WHEEL, Math.ceil(Math.abs(Number(by) || 0) / WHEEL_POINTS))
    if (steps > 0) await hands.roll(point, Number(by) < 0 ? back : on, steps, never)
  }

  return {
    get isOpen() { return x.isOpen },
    /** All of the screen, as it is now. @returns {Promise<import('../picture.js').Picture>} */
    picture: async () => ({ width, height, pixels: redFirst(Buffer.from(await x.pixels(x.root, area))) }),
    /** @param {any} input what the owner did in the app */
    async hand(input) {
      switch (input?.kind) {
        case 'click': await hands.click(pointOf(input), input.button === 'right' ? RIGHT : LEFT, 1, never); break
        case 'down': case 'move': case 'up': await hands.steer(input.kind, pointOf(input)); break
        case 'wheel': {
          const point = pointOf(input)
          await roll(point, input.deltaY, WHEEL.up, WHEEL.down)
          await roll(point, input.deltaX, WHEEL.left, WHEEL.right)
          break
        }
        case 'text':
          if (typeof input.text !== 'string' || input.text.length > MOST_LETTERS) throw new Error('That is too long to type.')
          await hands.type(input.text, never)
          break
        case 'key': for (const press of readKeys(String(input.key))) await hands.press(press, never); break
        default: throw new Error('This desktop doesn\'t know what to do with that.')
      }
    },
    close() { x.close() },
  }
}

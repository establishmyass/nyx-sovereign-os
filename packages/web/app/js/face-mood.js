/** What her face shows by itself, and what a hand on it means. Nobody chooses a state for her. */

const HALF_LIFE = 3_600_000

/** How she feels, from -3 to 3. It fades within hours. @param {{ value: number, at: number } | undefined} mood @param {number} now */
export const feelingAt = (mood, now) => mood === undefined || !Number.isFinite(mood.value) || !Number.isFinite(mood.at) ? 0 : mood.value * 0.5 ** (Math.max(0, now - mood.at) / HALF_LIFE)

/** @param {{ value: number, at: number } | undefined} mood @param {number} change @param {number} now */
export const feel = (mood, change, now) => ({ value: Math.max(-3, Math.min(3, feelingAt(mood, now) + change)), at: now })

/** @type {Record<string, string>} */
const BUSY = { thinking: 'curious', working: 'focused', speaking: 'happy', attention: 'surprised', done: 'happy', failed: 'worried' }

/** The eyes for what she is doing. With nothing to do, the hour and her mood decide. @param {string} state @param {number} hour @param {number} feeling */
export function expressionFor(state, hour, feeling) {
  const busy = BUSY[state]
  if (busy !== undefined) return busy
  if (hour >= 23 || hour < 6) return 'sleepy'
  if (feeling <= -1) return 'worried'
  return hour >= 20 ? 'calm' : 'attentive'
}

/** A small change while nothing happens, so that she never stands still. @param {number} hour @param {number} feeling @param {number} chance from 0 to 1 */
export function idleBeat(hour, feeling, chance) {
  if (hour >= 23 || hour < 6) return chance < 0.7 ? 'sleepy' : 'calm'
  const all = feeling >= 1 ? ['happy', 'wink', 'excited', 'curious'] : feeling <= -1 ? ['shy', 'attentive'] : ['curious', 'happy', 'wink', 'calm']
  return /** @type {string} */ (all[Math.min(all.length - 1, Math.floor(chance * all.length))])
}

/** Whose face shows how a run ended: the id of a helper, or '' for hers. A part of something that goes on is no end. @param {{ sessionId: string, parentId?: string }} run */
export const whoseEnd = ({ sessionId, parentId = '' }) => parentId !== '' || sessionId.includes(':sub:') ? undefined : /^(?:app-with-(.+)--[^-]+|tm:([^:]+):.+)$/.exec(sessionId)?.slice(1).find(Boolean) ?? ''

export const LONG_PRESS = 380
const DOUBLE = 300
const COMBO = 1200
/** A finger is never quite still. */
const STILL = 8

/** Reads pokes, presses and strokes out of what a mouse or a finger does. */
export class Hands {
  isDown = false
  isHeld = false
  #isStroke = false
  #startX = 0
  #startY = 0
  /** @type {number | undefined} */
  #x
  #direction = 0
  #turns = 0
  #way = 0
  #movedAt = 0
  #pokes = 0
  #pokedAt = -Infinity

  /** @param {number} x @param {number} y */
  down(x, y) {
    this.isDown = true
    this.isHeld = false
    this.#isStroke = false
    this.#startX = x
    this.#startY = y
    this.#forget(x)
  }

  /** The press has lasted for LONG_PRESS. @returns {'hold' | undefined} */
  hold() {
    if (!this.isDown || this.#isStroke) return undefined
    this.isHeld = true
    return 'hold'
  }

  /** Rubbing to and fro is a stroke, with a finger or with a mouse that presses nothing. @param {number} x @param {number} y @param {number} width of the face @param {number} at @returns {'pat' | undefined} */
  move(x, y, width, at) {
    if (this.isHeld) return undefined
    if (this.isDown && Math.hypot(x - this.#startX, y - this.#startY) > STILL) this.#isStroke = true
    if (this.#x === undefined || at - this.#movedAt > 500) { this.#forget(x); this.#movedAt = at; return undefined }
    const step = x - this.#x
    if (Math.abs(step) < 3) return undefined
    const direction = Math.sign(step)
    if (this.#direction !== 0 && direction !== this.#direction) this.#turns += 1
    this.#direction = direction
    this.#way += Math.abs(step)
    this.#x = x
    this.#movedAt = at
    if (this.#turns < 2 || this.#way < width * 0.6) return undefined
    this.#forget(x)
    return 'pat'
  }

  /** @param {number} at @returns {'poke' | 'jump' | 'blush' | 'dizzy' | 'let-go' | undefined} */
  up(at) {
    if (!this.isDown) return undefined
    this.isDown = false
    if (this.isHeld) { this.isHeld = false; return 'let-go' }
    if (this.#isStroke) return undefined
    const since = at - this.#pokedAt
    this.#pokes = since < COMBO ? this.#pokes + 1 : 1
    this.#pokedAt = at
    if (this.#pokes >= 5) { this.#pokes = 0; return 'dizzy' }
    return this.#pokes >= 3 ? 'blush' : this.#pokes === 2 && since < DOUBLE ? 'jump' : 'poke'
  }

  /** The hand went away, or the phone took the finger for scrolling. @returns {'let-go' | undefined} */
  leave() {
    const wasHeld = this.isHeld
    this.isDown = this.isHeld = this.#isStroke = false
    this.#forget(undefined)
    return wasHeld ? 'let-go' : undefined
  }

  /** @param {number | undefined} x */
  #forget(x) {
    this.#x = x
    this.#direction = this.#turns = this.#way = 0
  }
}

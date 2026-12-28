/** Mouse and keyboard on X11: hers through XTEST, and the owner's from every device. */

import { ESCAPE, HELD_SIGNS, signOf } from './signs.js'

/** @typedef {import('../driver.js').Point} Point */
/** @typedef {{ code: number, isShifted: boolean, isThird: boolean }} Stroke */

const [KEY_DOWN, KEY_UP, BUTTON_DOWN, BUTTON_UP, MOVED] = /** @type {const} */ ([2, 3, 4, 5, 6])
const THIRD = 0xfe03
const LETTER_MS = 6
/** A program has to notice that a key got a new sign. */
const NEW_SIGN_MS = 90
/** What she sent comes back as an event right after. Later than that it is somebody else. */
const ECHO_MS = 2000
const STEPS = 12

/** @param {number} ms */
const wait = ms => new Promise((done) => { setTimeout(done, ms) })

/** The key for a sign, with the layout that is on. @param {{ wide: number, signs: number[] }} board @param {number} first the number of the first key @param {number} layout @param {number} sign @returns {Stroke | undefined} */
export function strokeFor({ wide, signs }, first, layout, sign) {
  const at = layout % 2 * 2
  for (const [column, isShifted, isThird] of /** @type {const} */ ([[at, false, false], [at + 1, true, false], [4 + at, false, true], [5 + at, true, true]])) {
    if (column >= wide) continue
    for (let row = 0; row * wide < signs.length; row += 1) if (signs[row * wide + column] === sign) return { code: first + row, isShifted, isThird }
  }
  return undefined
}

/** @param {import('./x11.js').X} x */
export function openHands(x) {
  /** @type {{ wide: number, signs: number[] }} */
  let board = { wide: 1, signs: [] }
  /** What she holds now. */
  const keys = new Set()
  const buttons = new Set()
  /** Keys that got a sign for a letter that this keyboard doesn't have. @type {Set<number>} */
  const lent = new Set()
  /** What she sent and what didn't come back yet. @type {{ kind: string, detail: number, at: number }[]} */
  let sent = []
  /** @type {Point | undefined} */
  let mouse

  /** @param {2 | 3 | 4 | 5 | 6} kind @param {number} detail @param {Point} [point] */
  function send(kind, detail, point) {
    // Without a session nothing comes back.
    if (sent.length > 500) sent = sent.slice(-100)
    sent.push({ kind: ['key', 'keyUp', 'button', 'buttonUp', 'move'][kind - 2] ?? '', detail, at: Date.now() })
    x.fake(kind, detail, point)
    if (kind === KEY_DOWN) keys.add(detail)
    if (kind === KEY_UP) keys.delete(detail)
    if (kind === BUTTON_DOWN) buttons.add(detail)
    if (kind === BUTTON_UP) buttons.delete(detail)
    if (point !== undefined) mouse = point
  }
  /** The key that carries this sign without any other. @param {number} sign */
  const codeOf = (sign) => { for (let row = 0; row * board.wide < board.signs.length; row += 1) if ([0, 2].some(column => column < board.wide && board.signs[row * board.wide + column] === sign)) return x.minCode + row; return undefined }
  const free = () => Array.from({ length: x.maxCode - x.minCode + 1 }, (_, row) => row).filter(row => board.signs.slice(row * board.wide, (row + 1) * board.wide).every(sign => sign === 0)).map(row => x.minCode + row)
  /** @param {Stroke} stroke @returns {Promise<number>} the window that has the keyboard once the server did it */
  async function strike({ code, isShifted, isThird }) {
    const held = [...(isShifted ? [codeOf(HELD_SIGNS.Shift)] : []), ...(isThird ? [codeOf(THIRD)] : [])].filter(one => one !== undefined)
    for (const one of held) send(KEY_DOWN, one)
    send(KEY_DOWN, code)
    send(KEY_UP, code)
    for (const one of held.toReversed()) send(KEY_UP, one)
    const window = await x.focused()
    await wait(LETTER_MS)
    return window
  }
  function giveBack() {
    for (const code of lent) x.setKey(code, 0)
    lent.clear()
  }

  return {
    /** @param {string} text @param {AbortSignal} signal */
    async type(text, signal) {
      board = await x.keyboard()
      const { mask } = await x.pointer()
      const layout = (mask >> 13) & 3
      const hasCaps = (mask & 2) !== 0
      const letters = [...text.replace(/\r\n?/g, '\n')].map(letter => ({ letter, sign: signOf(letter) }))
      const window = await x.focused()
      for (let from = 0; from < letters.length;) {
        const spare = free()
        /** @type {Map<number, Stroke>} */
        const strokes = new Map()
        let to = from
        for (; to < letters.length; to += 1) {
          const { sign } = letters[to]
          if (strokes.has(sign)) continue
          const stroke = strokeFor(board, x.minCode, layout, sign)
          const code = stroke === undefined ? spare.shift() : undefined
          if (stroke === undefined && code === undefined) break
          strokes.set(sign, stroke ?? { code: code ?? 0, isShifted: false, isThird: false })
          if (code !== undefined) { signal.throwIfAborted(); x.setKey(code, sign); lent.add(code) }
        }
        if (to === from) throw new Error('This keyboard has no room for that letter.')
        if (lent.size > 0) { await x.sync(); await wait(NEW_SIGN_MS) }
        for (const [i, { letter, sign }] of letters.slice(from, to).entries()) {
          signal.throwIfAborted()
          const stroke = /** @type {Stroke} */ (strokes.get(sign))
          const isTurned = hasCaps && !lent.has(stroke.code) && letter.toLowerCase() !== letter.toUpperCase()
          // A window that comes up in the middle of a text gets no more of it.
          if (await strike({ ...stroke, isShifted: stroke.isShifted !== isTurned }) !== window && from + i + 1 < letters.length) throw new Error('Another window took the keyboard, so a part of the text may be missing.')
        }
        if (lent.size > 0) { await wait(NEW_SIGN_MS); giveBack(); await x.sync() }
        from = to
      }
    },
    /** @param {import('../keys.js').Press} press @param {AbortSignal} signal */
    async press({ held, key }, signal) {
      board = await x.keyboard()
      const { mask } = await x.pointer()
      const sign = signOf(key)
      const stroke = strokeFor(board, x.minCode, (mask >> 13) & 3, held.length > 0 && key.length === 1 ? signOf(key.toLowerCase()) : sign) ?? (() => { const code = codeOf(sign); return code === undefined ? undefined : { code, isShifted: false, isThird: false } })()
      if (stroke === undefined) throw new Error(`This keyboard has no key "${key}".`)
      const others = held.map(name => codeOf(HELD_SIGNS[name]))
      if (others.includes(undefined)) throw new Error('This keyboard has no such key to hold.')
      signal.throwIfAborted()
      for (const code of others) send(KEY_DOWN, /** @type {number} */ (code))
      await strike(held.includes('Shift') ? { ...stroke, isShifted: false } : stroke)
      for (const code of others.toReversed()) send(KEY_UP, /** @type {number} */ (code))
      await x.sync()
    },
    /** @param {Point} point @param {number} button @param {number} times @param {AbortSignal} signal */
    async click(point, button, times, signal) {
      signal.throwIfAborted()
      send(MOVED, 0, point)
      await x.sync()
      await wait(30)
      for (let i = 0; i < times; i += 1) {
        signal.throwIfAborted()
        send(BUTTON_DOWN, button)
        await x.sync()
        await wait(15)
        send(BUTTON_UP, button)
        await x.sync()
        if (i + 1 < times) await wait(40)
      }
    },
    /** Turn the wheel, which counts as a button here. @param {Point} point @param {number} button @param {number} times @param {AbortSignal} signal */
    async roll(point, button, times, signal) {
      signal.throwIfAborted()
      send(MOVED, 0, point)
      for (let i = 0; i < times; i += 1) {
        await x.sync()
        await wait(8)
        signal.throwIfAborted()
        send(BUTTON_DOWN, button)
        send(BUTTON_UP, button)
      }
      await x.sync()
    },
    /** @param {Point} from @param {Point} to @param {AbortSignal} signal */
    async drag(from, to, signal) {
      signal.throwIfAborted()
      send(MOVED, 0, from)
      await x.sync()
      await wait(60)
      signal.throwIfAborted()
      send(BUTTON_DOWN, 1)
      for (let i = 1; i <= STEPS; i += 1) {
        await wait(25)
        // When the owner took over, the button is up already, and the mouse is theirs.
        signal.throwIfAborted()
        send(MOVED, 0, { x: Math.round(from.x + (to.x - from.x) * i / STEPS), y: Math.round(from.y + (to.y - from.y) * i / STEPS) })
        await x.sync()
      }
      await wait(80)
      signal.throwIfAborted()
      send(BUTTON_UP, 1)
      await x.sync()
    },
    /** A mouse that somebody moves bit by bit, with its button or without. @param {'down' | 'move' | 'up'} what @param {Point} point */
    async steer(what, point) {
      send(MOVED, 0, point)
      if (what === 'down') send(BUTTON_DOWN, 1)
      if (what === 'up') send(BUTTON_UP, 1)
      await x.sync()
    },
    async letGo() {
      for (const code of keys) send(KEY_UP, code)
      for (const button of buttons) send(BUTTON_UP, button)
      giveBack()
      await x.sync()
    },
    /** @param {import('../driver.js').Ears} ears */
    async listen({ hand, deaf }) {
      if (!x.canHear) throw new Error('Computer control is disabled because Nyx cannot detect your mouse or keyboard input in this X11 session.')
      const [pretended, signs, { x: left, y: top }] = await Promise.all([x.pretended(), x.keyboard(), x.pointer()])
      mouse = { x: left, y: top }
      let isAsking = false
      const isEscape = (/** @type {number} */ code) => signs.signs.slice((code - x.minCode) * signs.wide, (code - x.minCode + 1) * signs.wide).includes(ESCAPE)
      /** Many come in a second, and one question for the place is enough. */
      async function measure() {
        if (isAsking) return
        isAsking = true
        const before = mouse ?? { x: left, y: top }
        const now = await x.pointer().catch(() => before)
        isAsking = false
        mouse = { x: now.x, y: now.y }
        hand({ kind: 'move', by: Math.hypot(now.x - before.x, now.y - before.y) })
      }
      x.onGone(() => { deaf('The screen of this computer can\'t be reached any more.') })
      const stop = await x.hear(({ kind, detail, source }) => {
        const now = Date.now()
        sent = sent.filter(({ at }) => now - at < ECHO_MS)
        // Hers comes from the device for programs, and in the order in which she sent it. Another program there counts as the owner.
        const hers = pretended.has(source) ? sent.findIndex(one => one.kind === kind && (kind === 'move' || one.detail === detail)) : -1
        if (hers >= 0) { sent.splice(hers, 1); return }
        if (kind === 'key') hand({ kind: 'key', isEscape: isEscape(detail) })
        else if (kind === 'button') hand({ kind: 'press' })
        else if (kind === 'move') void measure()
      })
      return () => { x.onGone(() => undefined); stop() }
    },
  }
}

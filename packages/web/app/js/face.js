/** Nyx's face and those of her helpers: drawn from a look, alive by themselves, and they feel a hand. */

import { h } from './dom.js'
import { DEFAULT_LOOK, drawFace } from './face-drawing.js'
import { Hands, LONG_PRESS, expressionFor, feel, feelingAt, idleBeat, whoseEnd } from './face-mood.js'
import { t } from './i18n.js'

/** @typedef {'idle' | 'thinking' | 'working' | 'speaking' | 'attention'} State */

/** @type {any} */
let look = DEFAULT_LOOK
let name = 'Nyx'
export const herName = () => name

/** The looks of the faces that aren't hers. @type {WeakMap<HTMLElement, any>} */
const looks = new WeakMap()
/** What a face shows for a moment, such as the end of her work or a hand. @type {WeakMap<HTMLElement, { expression: string, end: ReturnType<typeof setTimeout> | undefined }>} */
const moments = new WeakMap()
const MOVES = ['fx-press', 'fx-squish', 'fx-jump', 'fx-dizzy', 'fx-pet']
const isStill = () => matchMedia('(prefers-reduced-motion: reduce)').matches

/** @param {any} avatar @param {string} [agentName] */
export function setLook(avatar, agentName) {
  look = avatar ?? look
  name = agentName || name
  for (const el of document.querySelectorAll('.face[data-hers]')) draw(/** @type {HTMLElement} */ (el))
}

/** Her mood stays on this device. @returns {{ value: number, at: number } | undefined} */
function savedMood() {
  try { return JSON.parse(localStorage.getItem('nyx.mood') ?? 'null') ?? undefined } catch { return undefined }
}
/** @param {number} change */
function cheer(change) {
  try { localStorage.setItem('nyx.mood', JSON.stringify(feel(savedMood(), change, Date.now()))) } catch { /* Then she forgets it. */ }
}

/** @param {HTMLElement} el */
function draw(el) {
  const state = el.dataset.end ?? el.dataset.state ?? 'idle'
  const expression = moments.get(el)?.expression ?? expressionFor(state, new Date().getHours(), feelingAt(savedMood(), Date.now()))
  el.dataset.expression = expression
  el.innerHTML = drawFace(looks.get(el) ?? look, 100, expression, state)
}

/** Show something for a moment, then go back to what she does. @param {HTMLElement} el @param {string} expression @param {number} [ms] without it, until the next one @param {string} [move] */
function showFor(el, expression, ms, move) {
  clearTimeout(moments.get(el)?.end)
  el.classList.remove(...MOVES)
  const end = ms === undefined ? undefined : setTimeout(() => calmDown(el), ms)
  moments.set(el, { expression, end })
  draw(el)
  if (move !== undefined) el.classList.add(move)
}

/** @param {HTMLElement} el */
function calmDown(el) {
  clearTimeout(moments.get(el)?.end)
  moments.delete(el)
  el.classList.remove(...MOVES)
  delete el.dataset.end
  draw(el)
  if (el.dataset.mood !== undefined) describe(el)
}

/** The state in words, for somebody who can't see her. @type {Record<string, (name: string) => string>} */
const WORDS = {
  idle: who => `${who} is here`, thinking: who => `${who} is thinking`, working: who => `${who} is working`, speaking: who => `${who} is speaking`,
  attention: who => `${who} waits for your answer`, done: who => `${who} is done`, failed: who => `${who} couldn't finish it`,
}

/** @param {HTMLElement} el */
function describe(el) {
  const state = el.dataset.end ?? el.dataset.state ?? 'idle'
  el.removeAttribute('aria-hidden')
  el.setAttribute('role', 'img')
  el.setAttribute('aria-label', t((WORDS[state] ?? /** @type {any} */ (WORDS.idle))(el.dataset.name || name)))
}

/** What she does now. Her face shows it, and screen readers say it. @param {HTMLElement} el @param {State} state @param {{ id: string, name: string }} [helper] whose face it is, if it isn't hers */
export function setMood(el, state, helper) {
  el.dataset.name = helper?.name ?? ''
  el.dataset.helper = helper?.id ?? ''
  const isNew = el.dataset.state !== state || el.dataset.mood === undefined
  el.dataset.mood = '1'
  el.dataset.state = state
  // How it ended stays for its moment, unless something new begins.
  if (isNew && (el.dataset.end === undefined || state !== 'idle')) {
    if (el.dataset.end !== undefined) calmDown(el)
    else if (moments.get(el) === undefined) draw(el)
  }
  describe(el)
}

/** A run is over. Whoever worked on it shows for a moment how it went. @param {{ status: string, sessionId: string, parentId?: string }} run */
export function showEnd(run) {
  const { status } = run
  const helper = whoseEnd(run)
  if (helper === undefined || (status !== 'done' && status !== 'failed')) return
  cheer(status === 'done' ? 0.5 : -0.8)
  for (const el of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.face[data-mood]'))) {
    if (el.dataset.helper !== helper || el.dataset.state === 'attention') continue
    el.dataset.end = status
    if (status === 'done') showFor(el, 'happy', 2600)
    else showFor(el, 'worried', 3600)
    describe(el)
  }
}

const SIGNS = {
  heart: '<path d="M10 17 C3 12 2 8 4 5.5 C6 3 9 4 10 7 C11 4 14 3 16 5.5 C18 8 17 12 10 17 Z" fill="#b0697a" stroke="#24151c" stroke-width="1.6"/>',
  spark: '<path d="M10 2 L12 8 L18 10 L12 12 L10 18 L8 12 L2 10 L8 8 Z" fill="#d0a068" stroke="#2b2624" stroke-width="1.4"/>',
}

/** A small drawn sign that flies off. @param {HTMLElement} el @param {keyof typeof SIGNS} sign */
function throwSign(el, sign) {
  if (isStill()) return
  const mark = h('span.face-sign')
  mark.innerHTML = `<svg viewBox="0 0 20 20">${SIGNS[sign]}</svg>`
  mark.style.left = `${38 + Math.random() * 24}%`
  mark.style.setProperty('--tx', `${(Math.random() * 28 - 14).toFixed(0)}px`)
  el.append(mark)
  setTimeout(() => mark.remove(), 820)
}

/** What a hand does to her: her eyes, how long, how she moves, what flies off, and what it does to her mood. @type {Record<string, [string, number | undefined, string, (keyof typeof SIGNS | '')?, number?]>} */
const FEELS = {
  'poke': ['wink', 680, 'fx-squish'],
  'jump': ['excited', 860, 'fx-jump', 'spark', 0.2],
  'blush': ['shy', 1000, 'fx-squish', 'heart'],
  'dizzy': ['dizzy', 1500, 'fx-dizzy', '', -0.2],
  'hold': ['surprised', undefined, 'fx-press'],
  'let-go': ['excited', 720, 'fx-squish', 'spark'],
  'pat': ['happy', 1100, 'fx-pet', 'heart', 0.4],
}

/** A large face feels the mouse and the finger, and never stands quite still. @param {HTMLElement} el */
function bringToLife(el) {
  el.classList.add('interactive')
  const hands = new Hands()
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let press
  let touchedAt = 0
  const react = (/** @type {string | undefined} */ what) => {
    const felt = what === undefined ? undefined : FEELS[what]
    if (felt === undefined) return
    const [expression, ms, move, sign = '', change = 0] = felt
    touchedAt = Date.now()
    el.dataset.felt = what
    showFor(el, expression, ms, move)
    if (sign !== '') throwSign(el, sign)
    if (change !== 0) cheer(change)
  }
  const isHere = (/** @type {PointerEvent} */ event) => { const box = el.getBoundingClientRect(); return event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom }
  const leave = () => { clearTimeout(press); react(hands.leave()) }
  el.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    hands.down(event.clientX, event.clientY)
    clearTimeout(press)
    press = setTimeout(() => react(hands.hold()), LONG_PRESS)
  })
  el.addEventListener('pointermove', (event) => {
    if (!isHere(event)) { leave(); return }
    if (hands.move(event.clientX, event.clientY, el.clientWidth, event.timeStamp) === 'pat') { clearTimeout(press); react('pat') }
  })
  el.addEventListener('pointerup', (event) => { clearTimeout(press); react(hands.up(event.timeStamp)) })
  el.addEventListener('pointerleave', leave)
  el.addEventListener('pointercancel', leave)
  // A long press on a phone would open the menu for pictures.
  el.addEventListener('contextmenu', event => event.preventDefault())

  const rest = () => setTimeout(() => {
    if (!el.isConnected) return
    if ((el.dataset.state ?? 'idle') === 'idle' && moments.get(el) === undefined && Date.now() - touchedAt > 5000 && !isStill()) {
      showFor(el, idleBeat(new Date().getHours(), feelingAt(savedMood(), Date.now()), Math.random()), 1500 + Math.random() * 1200)
    }
    rest()
  }, 8000 + Math.random() * 9000)
  rest()
}

if (typeof document !== 'undefined') {
  // Her eyes follow the pointer on the whole page. A finger that is gone is no longer looked at.
  /** @type {PointerEvent | undefined} */
  let seen
  let isPlanned = false
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let away
  const look = () => {
    isPlanned = false
    for (const el of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('.face.interactive, .face[data-mood]'))) {
      const box = el.getBoundingClientRect()
      const [x, y] = seen === undefined ? [0, 0] : [seen.clientX - box.left - box.width / 2, seen.clientY - box.top - box.height / 2]
      const far = Math.max(90, Math.hypot(x, y))
      el.style.setProperty('--look-x', `${(x / far * 5).toFixed(2)}px`)
      el.style.setProperty('--look-y', `${(y / far * 3.6).toFixed(2)}px`)
    }
  }
  const watch = (/** @type {PointerEvent | undefined} */ event) => {
    seen = isStill() ? undefined : event
    clearTimeout(away)
    if (event !== undefined && event.pointerType !== 'mouse') away = setTimeout(() => watch(undefined), 1200)
    if (!isPlanned) { isPlanned = true; requestAnimationFrame(look) }
  }
  document.addEventListener('pointermove', (event) => { if (event.pointerType !== 'touch') watch(event) }, { passive: true })
  document.addEventListener('pointerdown', watch, { passive: true })
  document.documentElement.addEventListener('pointerleave', () => watch(undefined))
}

/** A drawing that only shows a look, for choosing one. @param {any} avatar */
export function portrait(avatar) {
  const el = h('span.face', { 'aria-hidden': 'true' })
  el.innerHTML = drawFace(avatar, 100)
  return el
}

/** @param {number} size @param {any} [avatar] another look than hers */
export function face(size, avatar) {
  const el = h('span.face', { 'aria-hidden': 'true', data: { state: 'idle', ...(avatar === undefined ? { hers: '1' } : {}) } })
  el.style.setProperty('--size', `${size / 16}rem`)
  if (avatar !== undefined) looks.set(el, avatar)
  draw(el)
  if (size >= 80) bringToLife(el)
  return el
}

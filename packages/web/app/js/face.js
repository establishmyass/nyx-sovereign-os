/** Nyx's face, with the shape, colors and mood that the owner chose. */

import { h } from './dom.js'
import { DEFAULT_NYX_AVATAR, renderBotFaceSvg } from './face-drawing.js'

/** @type {any} */
let look = DEFAULT_NYX_AVATAR
let name = 'Nyx'

export const herName = () => name
export const herLook = () => look

/** @param {any} avatar @param {string} [agentName] */
export function setLook(avatar, agentName) {
  look = avatar ?? look
  name = agentName || name
  for (const el of document.querySelectorAll('.face[data-hers]')) draw(/** @type {HTMLElement} */ (el), look)
}

/** The looks of the faces that aren't hers. @type {WeakMap<HTMLElement, any>} */
const looks = new WeakMap()

/** @param {HTMLElement} el @param {any} avatar */
function draw(el, avatar) {
  // The drawing is made from a fixed set of shapes. A photo's address is escaped there.
  el.innerHTML = renderBotFaceSvg(avatar, 100, el.dataset.state ?? 'idle')
}

/** @param {number} size @param {any} [avatar] another look than hers, for the pickers */
export function face(size, avatar) {
  const el = h('span.face', { 'aria-hidden': 'true', data: { state: 'idle', ...(avatar === undefined ? { hers: '1' } : {}) } })
  el.style.setProperty('--size', `${size / 16}rem`)
  if (avatar !== undefined) looks.set(el, avatar)
  draw(el, avatar ?? look)
  return el
}

/** @param {HTMLElement} el @param {'idle' | 'thinking' | 'working' | 'attention'} state */
export function setMood(el, state) {
  if (el.dataset.state === state) return
  el.dataset.state = state
  draw(el, looks.get(el) ?? look)
}

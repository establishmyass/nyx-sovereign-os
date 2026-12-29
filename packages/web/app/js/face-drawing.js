/**
 * Draws the faces: Nyx's own and those of her helpers. Soft outlines drawn by hand, comic eyes without a mouth, and the
 * quiet colors of an old film. The icons use the same file.
 */

/**
 * The outlines. Each one can be told from the others by its shadow alone, also at the size of a chat in a list.
 * `top` and `topX` say where a hat sits, `face` moves the eyes, and `pin` moves the hairpin.
 * @type {Record<string, { name: string, path: string, top: number, topX?: number, face?: [number, number], pin?: [number, number] }>}
 */
export const SHAPES = {
  circle: { name: 'Orb', top: 20,
    path: 'M50 20 C72 19, 86 35, 86 55 C86 75, 72 86, 50 86 C28 86, 14 75, 14 55 C14 35, 28 20, 50 20 Z' },
  droplet: { name: 'Drop', top: 9, topX: 58, face: [0, 9], pin: [4, 16],
    path: 'M60 5 C60 22, 85 38, 85 61 C85 78, 70 89, 50 89 C30 89, 15 78, 15 60 C15 36, 46 30, 60 5 Z' },
  cloud: { name: 'Puff', top: 14, topX: 46, face: [0, 4],
    path: 'M29 83 A16.5 16.5 0 0 1 14 55 A17 17 0 0 1 28 29 A18.5 18.5 0 0 1 62 21 A17 17 0 0 1 86 45 A17.5 17.5 0 0 1 74 83 Z' },
  squircle: { name: 'Cube', top: 17, face: [0, 3], pin: [-1, -2],
    path: 'M14.6 35 Q15 20, 30 19.1 Q48.4 15, 67 16.9 Q82 16, 83.1 31 Q87.5 49.7, 85.9 69 Q87 84, 72 84.8 Q50 89, 28 87.2 Q13 88, 13.4 73 Q11 54.1, 14.6 35 Z' },
  starblob: { name: 'Star', top: 12, topX: 52, face: [-1, 3], pin: [8, 7],
    path: 'M43.8 18.2 Q51.9 8, 59.2 18.8 Q61.2 21.8, 63.3 24.8 Q68.3 32.2, 76.8 35.3 Q80.4 36.6, 83.9 37.9 Q96.1 42.3, 88 52.4 Q85.7 55.2, 83.4 58.1 Q77.7 65.1, 77.4 74.1 Q77.3 77.6, 77.1 81.1 Q76.6 94.1, 64.4 89.6 Q60.8 88.4, 57.3 87.1 Q48.8 84, 40.1 86.4 Q36.5 87.4, 32.8 88.4 Q20.3 91.9, 20.8 78.9 Q21 75.4, 21.1 71.8 Q21.5 62.9, 16.4 55.4 Q14.4 52.4, 12.4 49.4 Q5 38.7, 17.6 35.3 Q21.2 34.3, 24.9 33.3 Q33.6 30.9, 39.2 23.9 Q41.5 21, 43.8 18.2 Z' },
  capsule: { name: 'Clover', top: 24, face: [0, 4], pin: [-4, -3],
    path: 'M49 25 A21 21 0 0 1 81 53 A21 21 0 0 1 52 85 A21 21 0 0 1 19 56 A21 21 0 0 1 49 25 Z' },
  neko: { name: 'Ghost', top: 13, face: [0, -4], pin: [0, -3],
    path: 'M50 13 C73 13, 85 30, 85 52 L87 80 C87 90, 77 91, 72 83 C68 76, 62 77, 60 84 C57 92, 45 92, 42 84 C39 77, 33 77, 30 84 C26 92, 13 90, 14 80 L15 52 C16 30, 28 13, 50 13 Z' },
  pebble: { name: 'Mochi', top: 34, face: [0, 9], pin: [-5, 12],
    path: 'M8 65 C8 45, 28 34, 51 34 C74 34, 93 45, 93 65 C93 81, 74 86, 50 86 C26 86, 8 81, 8 65 Z' },
  arch: { name: 'Peak', top: 14, topX: 51, face: [0, 15], pin: [8, 15],
    path: 'M42.8 20.9 Q51 6, 59.1 20.9 Q77.3 44, 86.9 72.1 Q95 87, 78 87.2 Q50.6 92.5, 23 87.8 Q6 88, 14.2 73.1 Q24.2 44.4, 42.8 20.9 Z' },
  shield: { name: 'Shield', top: 17, face: [0, -6], pin: [-4, -6],
    path: 'M17 20 Q50 13 83 19 Q88 20 88 27 C89 58, 74 80, 55 90 Q50 93 45 90 C26 80, 11 58, 12 27 Q12 21 17 20 Z' },
  crystal: { name: 'Gem', top: 9, topX: 51, face: [0, 2], pin: [4, 6],
    path: 'M42.2 12.6 Q51 3, 59.6 12.8 Q75 25.8, 86.4 43.2 Q95 53, 85.7 62.1 Q74.6 77.1, 59.3 87.9 Q50 97, 40.9 87.7 Q25.9 76.6, 15.1 61.3 Q6 52, 14.8 42.4 Q26.6 25.2, 42.2 12.6 Z' },
  hexagon: { name: 'Hex', top: 16, face: [0, 2], pin: [-1, -4],
    path: 'M24.7 23.7 Q29 17, 37 16.6 Q50.5 14.5, 64 15.4 Q72 15, 76.2 21.8 Q84.3 32.2, 89.8 44.2 Q94 51, 90.1 58 Q84.8 70.2, 76.9 81 Q73 88, 65 88.2 Q50.5 90, 36 88.8 Q28 89, 23.8 82.2 Q15.7 71.7, 10.2 59.8 Q6 53, 10.3 46.3 Q16.2 34.3, 24.7 23.7 Z' },
}

/**
 * `top` and `bot` are the two ends of the body's color, `shade` lies below it. `line` is for a body that is darker than its outline.
 * @type {Record<string, { name: string, moon: string, top: string, bot: string, shade: string, ink: string, blush: string, line?: string }>}
 */
export const COLORS = {
  porcelain: { name: 'Chalk', moon: '#e2ddd1', top: '#ede9df', bot: '#d7d0c2', shade: '#b8af9e', ink: '#2b2624', blush: '#c96a6e' },
  amber: { name: 'Nixie', moon: '#c9985f', top: '#d8ac78', bot: '#b48250', shade: '#825a36', ink: '#2e1f15', blush: '#bd6a58' },
  crimson: { name: 'Crimson', moon: '#935058', top: '#a8656b', bot: '#7d434a', shade: '#562c33', ink: '#261418', blush: '#d9a0a4' },
  starlight: { name: 'Ash Violet', moon: '#a89fbe', top: '#beb7d1', bot: '#928aa8', shade: '#6a6282', ink: '#242030', blush: '#c47690' },
  arctic: { name: 'Overcast', moon: '#9cb3c2', top: '#b5c8d4', bot: '#85a0b2', shade: '#5d798c', ink: '#1e2a36', blush: '#c47a84' },
  mint: { name: 'Slate Cyan', moon: '#76a4ac', top: '#8fbac0', bot: '#608f99', shade: '#3f6973', ink: '#1a2b30', blush: '#c97d88' },
  mocha: { name: 'Cocoa', moon: '#9b745d', top: '#b08a72', bot: '#85604b', shade: '#5e3f2f', ink: '#261a15', blush: '#cf8078' },
  'obsidian-gold': { name: 'Putty', moon: '#c7bba3', top: '#d8ceba', bot: '#b5a88f', shade: '#8e8168', ink: '#2b261e', blush: '#c47370' },
  sakura: { name: 'Dusk', moon: '#965d71', top: '#ad7286', bot: '#7e495d', shade: '#542b3d', ink: '#24151c', blush: '#e0a5b2' },
  jade: { name: 'Phosphor', moon: '#739a88', top: '#8ab09e', bot: '#5e8574', shade: '#3d5e51', ink: '#1b2923', blush: '#c97c80' },
  titanium: { name: 'Silver', moon: '#b0b6c1', top: '#c6cbd4', bot: '#9aa1ae', shade: '#727987', ink: '#22252e', blush: '#c27a88' },
  ink: { name: 'Midnight', moon: '#31374a', top: '#3b4259', bot: '#262b3c', shade: '#171a26', ink: '#0e1018', blush: '#b95f72', line: '#6d7592' },
}

/** What she can wear. @type {Record<string, string>} */
export const EXTRAS = { none: 'Pure', crescent: 'Cross Pin', halo: 'Glow Ring', sprout: 'Tuft', headphones: 'Headphones', visor: 'Glasses', antenna: 'Signal', crown: 'Beret' }

export const DEFAULT_LOOK = { shape: 'circle', color: 'porcelain', accessory: 'crescent', customImage: '' }

const GLOW = '#d0a068'
const PAPER = '#f8f6f0'

const esc = (/** @type {unknown} */ value) => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)
let count = 0

/** @param {string} color @param {boolean} isStrong */
const cheeks = (color, isStrong) => `<g opacity="${isStrong ? 0.7 : 0.32}"><ellipse cx="32" cy="60" rx="6" ry="3" fill="${color}"/><ellipse cx="70" cy="57.5" rx="6" ry="3" fill="${color}"/>`
  + (isStrong ? '<path d="M29.5 61 L31.5 58 M33 61 L35 58 M67.5 58.5 L69.5 55.5 M71 58.5 L73 55.5" stroke="#a8505f" stroke-width="1.2" stroke-linecap="round"/>' : '')
  + '</g>'

/** The eyes say everything, because she has no mouth. @param {string} expression @param {typeof COLORS[string]} color */
function eyes(expression, { ink, line, blush }) {
  const edge = `fill="${PAPER}" stroke="${ink}" stroke-width="2.9" stroke-linejoin="round"`
  const stroke = `fill="none" stroke="${line === undefined ? ink : PAPER}" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"`
  const open = (/** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ rx, /** @type {number} */ ry) => `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" ${edge}/>`
  const spark = (/** @type {number} */ x) => `<path d="M${x} 44.5 l1.5 4 4 1.5 -4 1.5 -1.5 4 -1.5 -4 -4 -1.5 4 -1.5 Z" fill="${GLOW}" stroke="${ink}" stroke-width=".9"/>`
  /** @type {Record<string, [string, ('none' | 'soft' | 'strong')?]>} */
  const all = {
    attentive: [open(41, 50, 6.6, 8.4) + open(62, 50, 6.6, 8.4)],
    curious: [open(41, 51, 6, 7.2) + open(62, 49, 7.4, 9.2)],
    excited: [open(41, 50, 7.1, 8.9) + open(62, 50, 7.1, 8.9) + spark(41) + spark(62), 'strong'],
    surprised: [open(40.5, 49, 7.4, 9.8) + open(62.5, 49, 7.4, 9.8) + `<circle cx="40.5" cy="49" r="1.7" fill="${ink}"/><circle cx="62.5" cy="49" r="1.7" fill="${ink}"/>`, 'none'],
    happy: [`<path d="M34 54 Q41.5 43.5 49 54 M55 54 Q62.5 43.5 70 54" ${stroke}/>`, 'strong'],
    wink: [open(41, 50, 6.6, 8.5) + `<path d="M67 47 L56 51 L67 54.5" ${stroke}/>`],
    shy: [open(39.5, 53, 5.6, 6.4) + open(59, 53, 5.6, 6.4), 'strong'],
    worried: [open(41, 53, 5.8, 6.8) + open(62, 53, 5.8, 6.8) + `<path d="M34.5 43.5 L46 39.5 M57 39.5 L68.5 43.5" ${stroke.replace('3.6', '2.6')}/>`],
    sleepy: [`<path d="M34 50 Q41 57 48 50 M55 50 Q62 57 69 50" ${stroke}/>`],
    calm: [open(41, 51, 6.9, 6) + open(62, 51, 6.9, 6)],
    focused: [open(41, 51, 6.6, 7.8) + open(62, 51, 6.6, 7.8) + `<circle cx="42.5" cy="54" r="2.1" fill="${ink}"/><circle cx="60.5" cy="54" r="2.1" fill="${ink}"/>`],
    dizzy: [open(41, 50, 7.4, 7.4) + open(62, 50, 7.4, 7.4) + `<path d="M41 47 A2.9 2.9 0 1 1 38.6 51.4 M62 47 A2.9 2.9 0 1 1 59.6 51.4" fill="none" stroke="${ink}" stroke-width="2.1" stroke-linecap="round"/>`, 'strong'],
  }
  const [drawn, color = 'soft'] = Object.prototype.hasOwnProperty.call(all, expression) ? /** @type {typeof all[string]} */ (all[expression]) : /** @type {typeof all[string]} */ (all.attentive)
  return (color === 'none' ? '' : cheeks(blush, color === 'strong')) + `<g transform="rotate(-5 52 51)">${drawn}</g>`
}

/** @param {string} id @param {typeof SHAPES[string]} shape @param {typeof COLORS[string]} color */
function extra(id, { top, topX = 50, face = [0, 0], pin = [0, 0] }, { ink, line = ink, top: light }) {
  /** Something thin with an outline around it. */
  const wire = (/** @type {string} */ path, /** @type {string} */ color, width = 2.4) => `<g fill="none" stroke-linecap="round"><path d="${path}" stroke="${line}" stroke-width="${width + 2.8}"/><path d="${path}" stroke="${color}" stroke-width="${width}"/></g>`
  switch (id) {
    case 'crescent': return `<g transform="translate(${21 + pin[0]} ${24 + pin[1]}) rotate(-14)">${wire('M3 4 L15 16 M15 4 L3 16', '#a8565e')}</g>`
    case 'halo': return `<g class="nyx-float-acc" transform="translate(${topX - 50} ${Math.max(3, top - 9)})">${wire('M32 0 A18 4.4 0 1 0 68 0 A18 4.4 0 1 0 32 0', GLOW)}</g>`
    case 'sprout': return `<g transform="translate(${topX - 51} ${top - 19})"><g class="nyx-ahoge-wiggle">${wire('M49 21 C45 10, 56 3, 64 9 C57 10, 53 15, 53 21', light)}</g></g>`
    case 'headphones': return wire(`M15 ${52 + face[1]} C15 ${top - 10}, 85 ${top - 10}, 85 ${52 + face[1]}`, '#5b6170', 2.8)
      + [9, 80].map(x => `<rect x="${x}" y="${43 + face[1]}" width="11" height="20" rx="4.5" fill="#464b5a" stroke="${line}" stroke-width="2.6"/><rect x="${x === 9 ? 12 : 85}" y="${48 + face[1]}" width="3" height="10" rx="1.5" fill="${GLOW}"/>`).join('')
    case 'visor': return `<g transform="translate(${face.join(' ')}) rotate(-5 52 51)" fill="#eae6de" fill-opacity=".12" stroke="${line}" stroke-width="2.5"><circle cx="40.5" cy="50" r="10.6"/><circle cx="62.5" cy="50" r="10.6"/></g>`
    case 'antenna': return `<g transform="translate(${topX - 50} ${top})"><g class="nyx-float-acc">${wire('M53 3 Q55 -8 64 -8', GLOW, 2)}<circle cx="66" cy="-8" r="3.6" fill="${GLOW}" stroke="${line}" stroke-width="2"/></g></g>`
    case 'crown': return `<g transform="translate(${topX} ${top}) rotate(-9)"><path d="M1 -9 Q2 -14 6 -15" fill="none" stroke="${line}" stroke-width="3.4" stroke-linecap="round"/><path d="M-22 4 C-29 -7, -9 -12, 3 -11 C18 -10, 28 -3, 23 5 C19 10, -16 11, -22 4 Z" fill="#7d5560" stroke="${line}" stroke-width="3" stroke-linejoin="round"/><path d="M-13 -3 Q-6 -7 3 -7" fill="none" stroke="#a37d86" stroke-width="2" stroke-linecap="round"/></g>`
    default: return ''
  }
}

/** A sign beside her that can be seen from afar: something waits, or it is done. @param {string} state @param {string} ink */
function badge(state, ink) {
  if (state === 'attention') return `<circle class="nyx-attn-dot" cx="86" cy="14" r="8.5" fill="#b0595f" stroke="${ink}" stroke-width="2.6"/>`
  if (state === 'done') return `<circle cx="86" cy="14" r="8.5" fill="#739a88" stroke="${ink}" stroke-width="2.6"/><path d="M82 14.2 L85 17.2 L90 11.5" stroke="${PAPER}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`
  return ''
}

/** @template T @param {Record<string, T>} all @param {unknown} id @param {string} usual @returns {T} */
const pick = (all, id, usual) => /** @type {T} */ (all[typeof id === 'string' && Object.prototype.hasOwnProperty.call(all, id) ? id : usual])

/**
 * @param {{ shape?: string, color?: string, accessory?: string, customImage?: string } | undefined} chosen what was saved. Anything unknown gives the usual one.
 * @param {number} [size] @param {string} [expression] one of those in `eyes` @param {string} [state] `attention` and `done` have a sign
 */
export function drawFace(chosen, size = 48, expression = 'attentive', state = 'idle') {
  const look = { ...DEFAULT_LOOK, ...chosen }
  if (String(look.customImage ?? '').startsWith('data:image/')) {
    return `<img class="nyx-face-photo" src="${esc(look.customImage)}" width="${size}" height="${size}" alt="">`
  }
  const shape = pick(SHAPES, look.shape, DEFAULT_LOOK.shape)
  const color = pick(COLORS, look.color, DEFAULT_LOOK.color)
  const { path, face = [0, 0], pin = [0, 0] } = shape
  const id = `face${count += 1}`
  return `<svg class="nyx-face-svg" viewBox="0 0 100 100" width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">`
    + `<defs><clipPath id="c${id}"><path d="${path}"/></clipPath><linearGradient id="g${id}" x1="28%" y1="10%" x2="72%" y2="92%"><stop offset="0%" stop-color="${color.top}"/><stop offset="100%" stop-color="${color.bot}"/></linearGradient></defs>`
    + `<g class="nyx-head-grp"><g clip-path="url(#c${id})"><rect width="100" height="100" fill="url(#g${id})"/><path d="M2 63 Q50 96 98 55 L100 100 L0 100 Z" fill="${color.shade}" opacity=".46"/><ellipse cx="34" cy="31" rx="11.5" ry="5" transform="translate(${pin.join(' ')}) rotate(-24 34 31)" fill="#faf8f2" opacity=".34"/></g>`
    + `<path d="${path}" fill="none" stroke="${color.line ?? color.ink}" stroke-width="3.4" stroke-linejoin="round"/>`
    + `<g transform="translate(${face.join(' ')})"><g class="nyx-eyes-gaze"><g class="nyx-eyes-blink">${eyes(expression, color)}</g></g></g>`
    + `${extra(look.accessory, shape, color)}</g>${badge(state, color.ink)}</svg>`
}

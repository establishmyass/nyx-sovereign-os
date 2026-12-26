/**
 * Analog-Anime Living Non-Euclidean Avatar Renderer.
 * Soft organic silhouettes with tailored colored lineart, cel-shaded depth,
 * expressive pupil-less comic eyes, and muted filmic palettes.
 */

export const AV_SHAPES = [
  { id: 'circle', label: 'Orb' },
  { id: 'droplet', label: 'Drop' },
  { id: 'cloud', label: 'Puff' },
  { id: 'squircle', label: 'Cube' },
  { id: 'starblob', label: 'Star' },
  { id: 'capsule', label: 'Clover' },
  { id: 'neko', label: 'Cub' },
  { id: 'pebble', label: 'Mochi' },
  { id: 'arch', label: 'Prism' },
  { id: 'shield', label: 'Dome' },
  { id: 'crystal', label: 'Wave' },
  { id: 'hexagon', label: 'Hex' },
]

export const AV_EXPRS = [
  { id: 'attentive', label: 'Attentive' },
  { id: 'happy', label: 'Happy' },
  { id: 'curious', label: 'Curious' },
  { id: 'excited', label: 'Excited' },
  { id: 'wink', label: 'Wink' },
  { id: 'shy', label: 'Shy' },
  { id: 'sleepy', label: 'Sleepy' },
  { id: 'proud', label: 'Proud' },
  { id: 'surprised', label: 'Surprised' },
  { id: 'cool', label: 'Cool' },
  { id: 'focused', label: 'Focused' },
  { id: 'mischievous', label: 'Playful' },
]

/** Muted filmic analog palettes (`moon` swatch, `top`/`bot` gradient, `shade`, `ink`, `blush`, `glow`). */
export const AV_PALETTES = {
  porcelain: { name: 'Chalk', moon: '#e2ddd1', top: '#ede9df', bot: '#d7d0c2', shade: '#b8af9e', ink: '#2b2624', blush: '#c96a6e', glow: '#f2994a' },
  amber: { name: 'Nixie', moon: '#e59245', top: '#f5ad5b', bot: '#d97b34', shade: '#a64f1b', ink: '#2e1a12', blush: '#ff7b6b', glow: '#ffd08a' },
  crimson: { name: 'Crimson', moon: '#b04950', top: '#c45b61', bot: '#943740', shade: '#662028', ink: '#261418', blush: '#f2a2a8', glow: '#f2994a' },
  starlight: { name: 'Ash Violet', moon: '#a89fbe', top: '#beb7d1', bot: '#928aa8', shade: '#6a6282', ink: '#242030', blush: '#d47a92', glow: '#d6ceeb' },
  arctic: { name: 'Overcast', moon: '#9cb3c2', top: '#b5c8d4', bot: '#85a0b2', shade: '#5d798c', ink: '#1e2a36', blush: '#d47b86', glow: '#e6f0f5' },
  mint: { name: 'Slate Cyan', moon: '#76a4ac', top: '#8fbac0', bot: '#608f99', shade: '#3f6973', ink: '#1a2b30', blush: '#d67d8a', glow: '#b8e4ea' },
  mocha: { name: 'Cocoa', moon: '#9b745d', top: '#b08a72', bot: '#85604b', shade: '#5e3f2f', ink: '#261a15', blush: '#d97777', glow: '#f2c18d' },
  'obsidian-gold': { name: 'Putty', moon: '#c7bba3', top: '#d8ceba', bot: '#b5a88f', shade: '#8e8168', ink: '#2b261e', blush: '#cf7474', glow: '#f2a65a' },
  sakura: { name: 'Dusk', moon: '#965d71', top: '#ad7286', bot: '#7e495d', shade: '#542b3d', ink: '#24151c', blush: '#f0a8b8', glow: '#f2994a' },
  jade: { name: 'Phosphor', moon: '#739a88', top: '#8ab09e', bot: '#5e8574', shade: '#3d5e51', ink: '#1b2923', blush: '#d47b82', glow: '#bce3ce' },
  titanium: { name: 'Silver', moon: '#b0b6c1', top: '#c6cbd4', bot: '#9aa1ae', shade: '#727987', ink: '#22252e', blush: '#d17a8a', glow: '#e4e8f0' },
  ink: { name: 'Midnight', moon: '#31374a', top: '#31374a', bot: '#1e2230', shade: '#12151f', ink: '#0e1018', blush: '#d6657a', glow: '#f2994a' },
}

export const AV_ACCS = [
  { id: 'none', label: 'Pure' },
  { id: 'crescent', label: 'Cross Pin' },
  { id: 'halo', label: 'Glow Ring' },
  { id: 'sprout', label: 'Tuft' },
  { id: 'headphones', label: 'Headphones' },
  { id: 'visor', label: 'Glasses' },
  { id: 'antenna', label: 'Signal' },
  { id: 'crown', label: 'Ear Cap' },
]

export const DEFAULT_NYX_AVATAR = {
  botId: 'primary',
  shape: 'circle',
  color: 'porcelain',
  expression: 'attentive',
  accessory: 'crescent',
  label: '',
  customImage: '',
}

const SHAPE_PATHS = {
  circle: 'M50 20 C72 19, 86 35, 86 55 C86 75, 72 86, 50 86 C28 86, 14 75, 14 55 C14 35, 28 20, 50 20 Z',
  droplet: 'M48 15 C56 15, 76 37, 83 54 C88 69, 77 86, 52 86 C27 86, 15 71, 18 54 C21 37, 40 15, 48 15 Z',
  cloud: 'M36 28 C44 17, 61 17, 68 28 C80 29, 88 40, 85 53 C83 66, 73 75, 61 75 C55 82, 43 82, 36 75 C22 76, 13 64, 16 51 C18 39, 26 29, 36 28 Z',
  squircle: 'M25 27 C36 19, 57 18, 69 22 C79 26, 84 46, 82 60 C80 73, 64 84, 48 84 C32 84, 19 73, 17 59 C15 45, 17 34, 25 27 Z',
  starblob: 'M50 15 C58 15, 62 29, 70 35 C79 41, 88 44, 87 53 C86 62, 74 65, 67 73 C60 80, 58 87, 50 87 C42 87, 39 78, 32 71 C24 64, 14 61, 14 52 C14 43, 25 40, 32 33 C39 26, 42 15, 50 15 Z',
  capsule: 'M38 23 C49 15, 65 19, 69 31 C81 34, 86 49, 78 61 C79 74, 65 85, 52 80 C41 87, 25 82, 23 69 C13 62, 13 45, 24 38 C23 28, 30 23, 38 23 Z',
  neko: 'M24 44 C19 30, 22 19, 29 19 C36 19, 41 26, 44 28 C48 27, 52 27, 56 28 C59 26, 64 19, 71 19 C78 19, 81 30, 76 44 C84 53, 86 66, 78 76 C70 85, 30 85, 22 76 C14 66, 16 53, 24 44 Z',
  pebble: 'M30 30 C46 22, 70 23, 81 36 C90 48, 85 69, 69 78 C54 86, 30 86, 19 73 C10 61, 15 38, 30 30 Z',
  arch: 'M48 18 C58 18, 77 41, 83 56 C88 70, 78 84, 50 84 C22 84, 12 70, 17 56 C23 41, 38 18, 48 18 Z',
  shield: 'M36 22 C48 19, 62 21, 70 28 C79 36, 85 57, 81 71 C77 83, 62 85, 49 85 C35 85, 21 82, 18 70 C15 57, 22 25, 36 22 Z',
  crystal: 'M50 16 C58 16, 62 25, 70 25 C78 25, 82 32, 79 40 C86 46, 88 55, 81 61 C83 70, 76 78, 67 77 C61 84, 50 87, 43 81 C34 85, 24 80, 24 71 C16 66, 14 55, 21 48 C17 39, 23 29, 32 29 C36 20, 42 16, 50 16 Z',
  hexagon: 'M45 18 C56 16, 73 24, 80 34 C87 44, 85 62, 77 73 C69 83, 52 87, 40 84 C28 81, 18 70, 16 57 C14 44, 21 29, 32 22 C36 19, 40 18, 45 18 Z',
}

const esc = value => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)
let avCount = 0

function cheekBlush(color, strong = false) {
  const op = strong ? '0.68' : '0.32'
  const lines = strong
    ? '<path d="M29.5 60.5 L31.5 57.5 M33.5 60.5 L35.5 57.5 M66.5 58.5 L68.5 55.5 M70.5 58.5 L72.5 55.5" stroke="#c94f62" stroke-width="1.2" stroke-linecap="round" opacity="0.7"/>'
    : ''
  return `<g opacity="${op}">`
    + `<ellipse cx="32.5" cy="59.5" rx="6" ry="3" fill="${color}"/>`
    + `<ellipse cx="69.5" cy="57.5" rx="6" ry="3" fill="${color}"/>`
    + lines
    + '</g>'
}

function comicEyes(expr, pal, isDark) {
  const sw = '2.9'
  const tilt = 'transform="rotate(-5 52 51)"'
  const eyeFill = isDark ? '#eae6de' : '#f8f6f0'
  const strokeMain = isDark ? '#eae6de' : pal.ink
  const eyeStroke = isDark ? '#0d0f17' : pal.ink

  switch (expr) {
    case 'happy':
      return cheekBlush(pal.blush, true)
        + `<g ${tilt} fill="none" stroke="${strokeMain}" stroke-width="3.7" stroke-linecap="round">`
        + '<path d="M34 54 Q41.5 43.5 49 54"/>'
        + '<path d="M55 54 Q62.5 43.5 70 54"/>'
        + '</g>'
    case 'curious':
      return cheekBlush(pal.blush)
        + `<g ${tilt}>`
        + `<ellipse cx="41" cy="51" rx="6" ry="7.2" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}"/>`
        + `<ellipse cx="62" cy="49" rx="7.4" ry="9.2" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}"/>`
        + '</g>'
    case 'excited':
      return cheekBlush(pal.blush, true)
        + `<g ${tilt}>`
        + `<ellipse cx="41" cy="50" rx="7.1" ry="8.9" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}"/>`
        + `<ellipse cx="62" cy="50" rx="7.1" ry="8.9" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}"/>`
        + `<path d="M41 44.5 L42.5 48.5 L46.5 50 L42.5 51.5 L41 55.5 L39.5 51.5 L35.5 50 L39.5 48.5 Z" fill="#f2994a" stroke="${eyeStroke}" stroke-width="0.9"/>`
        + `<path d="M62 44.5 L63.5 48.5 L67.5 50 L63.5 51.5 L62 55.5 L60.5 51.5 L56.5 50 L60.5 48.5 Z" fill="#f2994a" stroke="${eyeStroke}" stroke-width="0.9"/>`
        + '</g>'
    case 'wink':
      return cheekBlush(pal.blush)
        + `<g ${tilt}>`
        + `<ellipse cx="41" cy="50" rx="6.6" ry="8.5" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}"/>`
        + `<path d="M55 47.5 L66.5 51 L55 54.5" fill="none" stroke="${strokeMain}" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>`
        + '</g>'
    case 'shy':
      return cheekBlush(pal.blush, true)
        + '<g transform="translate(0, 3) rotate(-5 52 51)">'
        + `<ellipse cx="42" cy="52" rx="5.8" ry="6.6" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}"/>`
        + `<ellipse cx="61" cy="52" rx="5.8" ry="6.6" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}"/>`
        + `<path d="M35 47 L48 49 M68 47 L55 49" stroke="${strokeMain}" stroke-width="2.4" stroke-linecap="round"/>`
        + '</g>'
    case 'sleepy':
      return `<g ${tilt}>`
        + `<path d="M34 51 A7 7 0 0 0 48 51 Z" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}" stroke-linejoin="round"/>`
        + `<path d="M55 51 A7 7 0 0 0 69 51 Z" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}" stroke-linejoin="round"/>`
        + `<text x="74" y="38" fill="#eae6de" stroke="${pal.ink}" stroke-width="2.2" paint-order="stroke" font-size="11" font-weight="700">z</text>`
        + '</g>'
    case 'proud':
      return cheekBlush(pal.blush)
        + `<g ${tilt}>`
        + `<path d="M34 54 A7.5 8 0 0 1 48.5 54 Q41 50 34 54 Z" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}" stroke-linejoin="round"/>`
        + `<path d="M55.5 54 A7.5 8 0 0 1 70 54 Q63 50 55.5 54 Z" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}" stroke-linejoin="round"/>`
        + '</g>'
    case 'surprised':
      return `<g ${tilt}>`
        + `<ellipse cx="40.5" cy="49" rx="7.4" ry="9.8" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}"/>`
        + `<ellipse cx="62.5" cy="49" rx="7.4" ry="9.8" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}"/>`
        + `<circle cx="40.5" cy="49" r="1.7" fill="${eyeStroke}"/>`
        + `<circle cx="62.5" cy="49" r="1.7" fill="${eyeStroke}"/>`
        + '</g>'
    case 'dizzy':
      return cheekBlush(pal.blush, true)
        + `<g ${tilt} fill="none" stroke="${eyeStroke}" stroke-width="2.9" stroke-linecap="round">`
        + `<circle cx="41" cy="50" r="7" fill="${eyeFill}"/>`
        + `<circle cx="62" cy="50" r="7" fill="${eyeFill}"/>`
        + '<path d="M41 47 A2.9 2.9 0 1 1 38.6 51.4 M62 47 A2.9 2.9 0 1 1 59.6 51.4" stroke-width="2.1"/>'
        + '</g>'
    case 'cool':
      return `<g ${tilt}>`
        + `<path d="M34 50 L48 50 A7 6 0 0 1 34 50 Z" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}" stroke-linejoin="round"/>`
        + `<path d="M55 50 L69 50 A7 6 0 0 1 55 50 Z" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}" stroke-linejoin="round"/>`
        + '</g>'
    case 'focused':
      return `<g ${tilt}>`
        + `<path d="M34 46 L48 51 A7.2 7.2 0 0 1 34 46 Z" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}" stroke-linejoin="round"/>`
        + `<path d="M69 46 L55 51 A7.2 7.2 0 0 0 69 46 Z" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}" stroke-linejoin="round"/>`
        + '</g>'
    case 'mischievous':
      return cheekBlush(pal.blush)
        + `<g ${tilt}>`
        + `<path d="M34 50 Q41 44 48 52 A7 6 0 0 1 34 50 Z" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}" stroke-linejoin="round"/>`
        + `<path d="M55 52 Q62 44 69 50 A7 6 0 0 1 55 52 Z" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}" stroke-linejoin="round"/>`
        + '</g>'
    case 'attentive':
    default:
      return cheekBlush(pal.blush)
        + `<g ${tilt}>`
        + `<ellipse cx="41" cy="50" rx="6.6" ry="8.4" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}"/>`
        + `<ellipse cx="62" cy="50" rx="6.6" ry="8.4" fill="${eyeFill}" stroke="${eyeStroke}" stroke-width="${sw}"/>`
        + '</g>'
  }
}

function charmAccent(acc, pal) {
  const ink = pal.ink
  switch (acc) {
    case 'crescent':
      return '<g transform="translate(21, 24) rotate(-14)">'
        + `<path d="M3 4 L15 16 M15 4 L3 16" stroke="${ink}" stroke-width="5.2" stroke-linecap="round"/>`
        + '<path d="M3 4 L15 16 M15 4 L3 16" stroke="#c45b61" stroke-width="2.4" stroke-linecap="round"/>'
        + '</g>'
    case 'halo':
      return '<g class="nyx-float-acc">'
        + `<ellipse cx="50" cy="10" rx="18" ry="4.4" fill="none" stroke="${ink}" stroke-width="5.2"/>`
        + '<ellipse cx="50" cy="10" rx="18" ry="4.4" fill="none" stroke="#f2994a" stroke-width="2.6"/>'
        + '<ellipse cx="50" cy="10" rx="18" ry="4.4" fill="none" stroke="#ffd89b" stroke-width="1" opacity="0.8"/>'
        + '</g>'
    case 'sprout':
      return '<g class="nyx-ahoge-wiggle">'
        + `<path d="M49 21 C45 10, 56 3, 64 9 C57 10, 53 15, 53 21" fill="none" stroke="${ink}" stroke-width="5.2" stroke-linecap="round"/>`
        + `<path d="M49 21 C45 10, 56 3, 64 9 C57 10, 53 15, 53 21" fill="none" stroke="${pal.top}" stroke-width="2.4" stroke-linecap="round"/>`
        + '</g>'
    case 'headphones':
      return '<g>'
        + `<path d="M16 50 A34 34 0 0 1 84 50" fill="none" stroke="${ink}" stroke-width="5.8" stroke-linecap="round"/>`
        + '<path d="M16 50 A34 34 0 0 1 84 50" fill="none" stroke="#5b6170" stroke-width="2.6" stroke-linecap="round"/>'
        + `<rect x="9" y="42" width="11" height="20" rx="4.5" fill="#3b3f4c" stroke="${ink}" stroke-width="2.6"/>`
        + `<rect x="80" y="42" width="11" height="20" rx="4.5" fill="#3b3f4c" stroke="${ink}" stroke-width="2.6"/>`
        + '<rect x="12" y="47" width="3" height="10" rx="1.5" fill="#f2994a"/>'
        + '<rect x="85" y="47" width="3" height="10" rx="1.5" fill="#f2994a"/>'
        + '</g>'
    case 'visor':
      return '<g transform="rotate(-5 52 51)">'
        + `<circle cx="41" cy="50" r="10.2" fill="rgba(234,230,222,0.12)" stroke="${ink}" stroke-width="2.5"/>`
        + `<circle cx="62" cy="50" r="10.2" fill="rgba(234,230,222,0.12)" stroke="${ink}" stroke-width="2.5"/>`
        + `<path d="M51 50 L52 50" stroke="${ink}" stroke-width="2.5"/>`
        + '<path d="M35 45 L39 45 M56 45 L60 45" stroke="#f8f6f0" stroke-width="1.8" stroke-linecap="round" opacity="0.8"/>'
        + '</g>'
    case 'antenna':
      return '<g class="nyx-float-acc">'
        + `<path d="M77 25 Q83 18 88 21" fill="none" stroke="${ink}" stroke-width="4.4" stroke-linecap="round"/>`
        + '<path d="M77 25 Q83 18 88 21" fill="none" stroke="#f2994a" stroke-width="2" stroke-linecap="round"/>'
        + `<circle cx="88" cy="21" r="3.4" fill="#f2994a" stroke="${ink}" stroke-width="2"/>`
        + '</g>'
    case 'crown':
      return '<g>'
        + `<circle cx="29" cy="23" r="8.2" fill="#9a725b" stroke="${ink}" stroke-width="2.8"/>`
        + '<circle cx="29" cy="23" r="3.8" fill="#d4b299"/>'
        + `<circle cx="71" cy="23" r="8.2" fill="#9a725b" stroke="${ink}" stroke-width="2.8"/>`
        + '<circle cx="71" cy="23" r="3.8" fill="#d4b299"/>'
        + '</g>'
    default:
      return ''
  }
}

function avState(state, pal) {
  if (state === 'attention') {
    return `<circle class="nyx-attn-dot" cx="84" cy="16" r="8.5" fill="#c45b61" stroke="${pal.ink}" stroke-width="2.6"/>`
  }
  if (state === 'done') {
    return `<circle cx="84" cy="16" r="8.5" fill="#739a88" stroke="${pal.ink}" stroke-width="2.6"/>`
      + '<path d="M80 16.2 L83 19.2 L88 13.5" stroke="#f8f6f0" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>'
  }
  return ''
}

/** @param {any} spec @param {number} [size] @param {string} [state] idle, thinking, working, speaking, attention or done */
export function renderBotFaceSvg(spec, size = 48, state = 'idle') {
  const look = { ...DEFAULT_NYX_AVATAR, ...spec }
  if (String(look.customImage ?? '').startsWith('data:image/')) {
    return `<img class="nyx-face-photo" src="${esc(look.customImage)}" width="${size}" height="${size}" alt="">`
  }
  const colorKey = Object.prototype.hasOwnProperty.call(AV_PALETTES, look.color) ? look.color : 'porcelain'
  const pal = /** @type {any} */ (AV_PALETTES)[colorKey]
  const path = /** @type {any} */ (SHAPE_PATHS)[look.shape] ?? SHAPE_PATHS.circle
  const id = `av${avCount += 1}`
  const clipId = `c${id}`
  const gradId = `g${id}`
  const isDark = colorKey === 'ink'
  const behindAcc = look.accessory === 'crown' ? charmAccent(look.accessory, pal) : ''
  const frontAcc = look.accessory !== 'crown' ? charmAccent(look.accessory, pal) : ''

  return `<svg class="nyx-face-svg" data-state="${esc(state)}" viewBox="0 0 100 100" width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">`
    + '<defs>'
    + `<clipPath id="${clipId}"><path d="${path}"/></clipPath>`
    + `<linearGradient id="${gradId}" x1="28%" y1="10%" x2="72%" y2="92%"><stop offset="0%" stop-color="${pal.top}"/><stop offset="100%" stop-color="${pal.bot}"/></linearGradient>`
    + '</defs>'
    + '<g class="nyx-head-grp">'
    + behindAcc
    + `<g clip-path="url(#${clipId})">`
    + `<rect width="100" height="100" fill="url(#${gradId})"/>`
    + `<path d="M2 63 Q50 96 98 55 L100 100 L0 100 Z" fill="${pal.shade}" opacity="0.46"/>`
    + '<ellipse cx="34" cy="31" rx="11.5" ry="5" transform="rotate(-24 34 31)" fill="#faf8f2" opacity="0.34"/>'
    + '</g>'
    + `<path d="${path}" fill="none" stroke="${pal.ink}" stroke-width="3.4" stroke-linejoin="round" stroke-linecap="round"/>`
    + '<g class="nyx-eyes-gaze">'
    + '<g class="nyx-eyes-blink">'
    + comicEyes(look.expression, pal, isDark)
    + '</g>'
    + '</g>'
    + frontAcc
    + '</g>'
    + avState(state, pal)
    + '</svg>'
}

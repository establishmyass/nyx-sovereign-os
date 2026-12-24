/**
 * Her characters: a night animal in front of its own moon. The moon has the color, the animal is a dark shape, and the
 * eyes are two small moons whose phase shows the mood. The app, the advanced view and the server's icon all use this file.
 * The names of the shapes and colors are older than the drawings. They stand in saved data, so they stay.
 */

export const AV_SHAPES = [
  { id: 'neko', label: '猫' },
  { id: 'circle', label: '猫头鹰' },
  { id: 'crystal', label: '狐狸' },
  { id: 'capsule', label: '野兔' },
  { id: 'squircle', label: '熊' },
  { id: 'shield', label: '蝙蝠' },
  { id: 'cloud', label: '绵羊' },
  { id: 'pebble', label: '海豹' },
  { id: 'arch', label: '刺猬' },
  { id: 'hexagon', label: '青蛙' },
  { id: 'starblob', label: '飞蛾' },
  { id: 'droplet', label: '水母' },
]
export const AV_EXPRS = [
  { id: 'curious', label: '好奇' },
  { id: 'attentive', label: '专注' },
  { id: 'happy', label: '开心' },
  { id: 'proud', label: '得意' },
  { id: 'wink', label: '眨眼' },
  { id: 'excited', label: '星眼' },
  { id: 'focused', label: '锐利' },
  { id: 'mischievous', label: '坏笑' },
  { id: 'shy', label: '害羞' },
  { id: 'surprised', label: '惊讶' },
  { id: 'sleepy', label: '慵懒' },
  { id: 'cool', label: '墨镜' },
]
/** `moon` and its `shade`, `glow` for the eyes, `ink` for the animal and `soft` for what is a little lighter on it. */
export const AV_PALETTES = {
  'obsidian-gold': { name: '金月', moon: '#e9bd62', shade: '#cf9a3c', glow: '#ffe2a3', ink: '#17161c', soft: '#2f2b31' },
  sakura: { name: '樱花', moon: '#f2a3b5', shade: '#da7f95', glow: '#ffd9e1', ink: '#21141b', soft: '#3d2831' },
  arctic: { name: '冰蓝', moon: '#8cc6f0', shade: '#62a4d6', glow: '#d8eeff', ink: '#101a25', soft: '#22334a' },
  jade: { name: '青玉', moon: '#6fcf9f', shade: '#46ae7d', glow: '#d2f7e2', ink: '#0f1d18', soft: '#1f3a30' },
  amber: { name: '橙月', moon: '#f39a4d', shade: '#d6762c', glow: '#ffdcb5', ink: '#20140d', soft: '#3c281b' },
  crimson: { name: '红月', moon: '#ec6a5e', shade: '#c94a42', glow: '#ffd0c8', ink: '#210f10', soft: '#3f2222' },
  porcelain: { name: '白月', moon: '#ece8df', shade: '#cdc7ba', glow: '#fffdf6', ink: '#191a20', soft: '#33343c' },
  mint: { name: '薄荷', moon: '#66cfc7', shade: '#3dada6', glow: '#d0f8f4', ink: '#0e1d1d', soft: '#1e3a3a' },
  titanium: { name: '灰月', moon: '#a3acba', shade: '#808a9a', glow: '#e8edf5', ink: '#15181e', soft: '#2c323c' },
  mocha: { name: '棕月', moon: '#b98a66', shade: '#976a48', glow: '#f3dcc8', ink: '#1c130d', soft: '#38281d' },
  starlight: { name: '柠檬', moon: '#e3dc6b', shade: '#c3ba43', glow: '#fbf8c6', ink: '#1a1a0e', soft: '#35351f' },
  ink: { name: '新月', moon: '#3a4058', shade: '#292e42', glow: '#ffe2a3', ink: '#0d0e14', soft: '#20232f' },
}
export const AV_ACCS = [
  { id: 'crescent', label: '月亮铃铛' },
  { id: 'none', label: '无' },
  { id: 'headphones', label: '耳机' },
  { id: 'halo', label: '星环' },
  { id: 'visor', label: '圆眼镜' },
  { id: 'crown', label: '小皇冠' },
  { id: 'sprout', label: '小嫩芽' },
  { id: 'antenna', label: '围巾' },
]
export const DEFAULT_NYX_AVATAR = { botId: 'primary', shape: 'neko', color: 'obsidian-gold', expression: 'curious', accessory: 'crescent', label: '', customImage: '' }

const esc = value => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)
let avCount = 0

/** Where the eyes and the top of the head are, and the drawing itself. `i` is the ink, `s` the soft tone, `g` the glow. */
const AV_ANIMALS = {
  neko: { eye: [12.5, 61, 8], top: 41, draw: (i, s) =>
    `<path fill="${i}" d="M22 110C16 96 18 88 25 82 20 75 19 67 21 57L18.500 27.500C18.200 23.300 22.300 21.700 25.300 24.300L39.500 37.200C46 35.300 54 35.300 60.500 37.200L74.700 24.300C77.700 21.700 81.800 23.300 81.500 27.500L79 57C81 67 80 75 75 82 82 88 84 96 78 110Z"/>`
    + `<path fill="${s}" d="M24.800 32.200 33.500 40.300C29.800 42.600 27 45.600 25.200 49.200ZM75.200 32.200 66.500 40.300C70.200 42.600 73 45.600 74.800 49.200Z"/><path fill="${s}" d="M47 74.500H53C54 74.500 54.300 75.600 53.600 76.300L51 78.700C50.400 79.200 49.600 79.200 49 78.700L46.400 76.300C45.700 75.600 46 74.500 47 74.500Z"/>` },
  circle: { eye: [13.5, 57, 10], top: 34, draw: (i, s, g) =>
    `<path fill="${i}" d="M15 110C11 90 12 70 18.500 55L14.500 31C14 27.800 17 26 19.700 27.800L31 35.500C36.500 31.500 43 29.500 50 29.500 57 29.500 63.500 31.500 69 35.500L80.300 27.800C83 26 86 27.800 85.500 31L81.500 55C88 70 89 90 85 110Z"/>`
    + `<circle cx="36.500" cy="57" r="15" fill="${s}"/><circle cx="63.500" cy="57" r="15" fill="${s}"/><path fill="${g}" d="M50 64.500 54.200 70 50 77.500 45.800 70Z"/>` },
  crystal: { eye: [13, 60, 7], top: 41, draw: (i, s, g) =>
    `<path fill="${i}" stroke="${i}" stroke-width="4" stroke-linejoin="round" d="M28 110 32 88 15.500 66 21 21 40.500 40.500C46.500 38.800 53.500 38.800 59.500 40.500L79 21 84.500 66 68 88 72 110Z"/>`
    + `<path fill="${s}" d="M24.500 30.500 34.500 41.500C30.500 44.500 27 48.500 24.800 53ZM75.500 30.500 65.500 41.500C69.500 44.500 73 48.500 75.200 53Z"/><path fill="${s}" d="M17.500 67.500C29 66 40 71 46 84L50 88 54 84C60 71 71 66 82.500 67.500L68 87 50 98 32 87Z"/><ellipse cx="50" cy="84.500" rx="4.200" ry="3.200" fill="${g}"/>` },
  capsule: { eye: [12, 66, 7.5], top: 49, draw: (i, s) =>
    `<path fill="${i}" d="M37 52C27 40 25.500 22 30.500 11.500 33 6.500 38.500 7.500 40.500 13 43.500 22 45.500 36 45.500 47ZM63 52C73 40 74.500 22 69.500 11.500 67 6.500 61.500 7.500 59.500 13 56.500 22 54.500 36 54.500 47Z"/><path fill="${i}" d="M24 110C20 98 22 90 27 86 21 78 21.500 64 28 55.500 33.500 48.500 41 45.500 50 45.500 59 45.500 66.500 48.500 72 55.500 78.500 64 79 78 73 86 78 90 80 98 76 110Z"/>`
    + `<path fill="${s}" d="M38 43C33 34 32 22.500 34.500 16.500 37.500 22 40.500 34 41 42.500ZM62 43C67 34 68 22.500 65.500 16.500 62.500 22 59.500 34 59 42.500Z"/><ellipse cx="50" cy="77" rx="3.400" ry="2.500" fill="${s}"/>` },
  squircle: { eye: [14, 60, 6.5], top: 37, draw: (i, s, g) =>
    `<circle cx="25.500" cy="39" r="12" fill="${i}"/><circle cx="74.500" cy="39" r="12" fill="${i}"/><circle cx="25.500" cy="39" r="5.500" fill="${s}"/><circle cx="74.500" cy="39" r="5.500" fill="${s}"/>`
    + `<path fill="${i}" d="M14 110C13 98 17 90 22 86 17 78 16 66 20 55 25 41 36 34 50 34 64 34 75 41 80 55 84 66 83 78 78 86 83 90 87 98 86 110Z"/><ellipse cx="50" cy="77.500" rx="14" ry="10.500" fill="${s}"/><ellipse cx="50" cy="72.500" rx="5" ry="3.400" fill="${g}"/>` },
  shield: { eye: [11, 57, 7], top: 40, draw: (i, s) =>
    `<path fill="${i}" d="M50 110C44 98 38 90 30 86 24 90 18 88 14 82 10 84 4 82 0 76 2 62 8 52 18 47 22 52 26 55 31 56L24.500 20C24 16.500 27.500 15.300 30 17.700L42.500 36.500C47 35 53 35 57.500 36.500L70 17.700C72.500 15.300 76 16.500 75.500 20L69 56C74 55 78 52 82 47 92 52 98 62 100 76 96 82 90 84 86 82 82 88 76 90 70 86 62 90 56 98 50 110Z"/>`
    + `<path fill="${s}" d="M29.800 27.500 38.500 40.500C35.700 42.800 33.800 45.500 32.800 48.500ZM70.200 27.500 61.500 40.500C64.300 42.800 66.200 45.500 67.200 48.500Z"/><path d="M46 69.500Q50 73 54 69.500" stroke="${s}" stroke-width="2.600" stroke-linecap="round" fill="none"/>` },
  cloud: { eye: [11, 63, 6.5], top: 34, draw: (i, s) =>
    `<path fill="${s}" d="M10 110C4 100 6 88 14 83 8 74 12 63 21 60 18 48 27 39 38 41 42 31 58 31 62 41 73 39 82 48 79 60 88 63 92 74 86 83 94 88 96 100 90 110Z"/><path fill="${i}" d="M29 58C23 53 15 54 12.500 59.500 17 66 24 67.500 30 65ZM71 58C77 53 85 54 87.500 59.500 83 66 76 67.500 70 65Z"/>`
    + `<path fill="${i}" d="M50 48C62 48 71.500 54 71.500 65 71.500 79 62 91 50 91 38 91 28.500 79 28.500 65 28.500 54 38 48 50 48Z"/><path d="M45.500 79.500Q50 83.500 54.500 79.500" stroke="${s}" stroke-width="2.600" stroke-linecap="round" fill="none"/>` },
  pebble: { eye: [14.500, 59, 7], top: 33, draw: (i, s, g) =>
    `<path fill="${i}" d="M12 110C12 96 17 88 23 82 19 74 18.500 64 21 54 25 39 36 31 50 31 64 31 75 39 79 54 81.500 64 81 74 77 82 83 88 88 96 88 110Z"/><ellipse cx="42.500" cy="74" rx="10" ry="8" fill="${s}"/><ellipse cx="57.500" cy="74" rx="10" ry="8" fill="${s}"/><ellipse cx="50" cy="68.500" rx="4.600" ry="3.300" fill="${g}"/>`
    + `<path d="M33 73 19 70.500M33 77 20 79.500M67 73 81 70.500M67 77 80 79.500" stroke="${g}" stroke-opacity=".7" stroke-width="1.500" stroke-linecap="round"/>` },
  arch: { eye: [11, 67, 6.500], top: 40, draw: (i, s, g) =>
    `<path fill="${i}" stroke="${i}" stroke-width="3" stroke-linejoin="round" d="M8 110 13 92 4 84 14 76 7 64 18.500 60 15 46 27 46 28 32 39 36.500 44 23.500 52 32 61 23.500 64 36.500 75 33 74.500 46.500 86.500 47.500 82 60.500 93.500 65 86 76.500 96 85 87 92 92 110Z"/>`
    + `<path fill="${s}" d="M50 52C63 52 73 59 73 70 73 84 62 97 50 97 38 97 27 84 27 70 27 59 37 52 50 52Z"/><circle cx="50" cy="80.500" r="4.200" fill="${i}"/><circle cx="48.600" cy="79.200" r="1.200" fill="${g}"/>` },
  hexagon: { eye: [18, 45, 9], top: 44, draw: (i, s) =>
    `<circle cx="32" cy="45" r="14.500" fill="${i}"/><circle cx="68" cy="45" r="14.500" fill="${i}"/><path fill="${i}" d="M8 110C8 96 13 89 18 85 13 78 13 66 20 58 27 50 38 47 50 47 62 47 73 50 80 58 87 66 87 78 82 85 87 89 92 96 92 110Z"/>`
    + `<path d="M31 71Q50 84 69 71" stroke="${s}" stroke-width="3.600" stroke-linecap="round" fill="none"/>` },
  starblob: { eye: [9.500, 55, 7.500], top: 42, draw: (i, s, g) =>
    `<path d="M44 42C41 30 35 22 26 18M56 42C59 30 65 22 74 18" stroke="${i}" stroke-width="3.400" stroke-linecap="round" fill="none"/><path d="M38.500 29 32 30.500M34.500 24 29 27M61.500 29 68 30.500M65.500 24 71 27" stroke="${i}" stroke-width="2.800" stroke-linecap="round"/>`
    + `<path fill="${i}" d="M50 64C36 50 14 46 2 54-2 70 8 84 24 86 16 92 16 102 24 110H76C84 102 84 92 76 86 92 84 102 70 98 54 86 46 64 50 50 64Z"/><circle cx="17" cy="67" r="6.500" fill="${s}"/><circle cx="83" cy="67" r="6.500" fill="${s}"/><circle cx="17" cy="67" r="2.600" fill="${g}"/><circle cx="83" cy="67" r="2.600" fill="${g}"/>`
    + `<path fill="${i}" stroke="${s}" stroke-width="1.600" d="M50 37.500C62 37.500 69.500 45 69.500 55.500 69.500 63 65.500 68.500 61 71.500 63.500 84 60 100 50 110 40 100 36.500 84 39 71.500 34.500 68.500 30.500 63 30.500 55.500 30.500 45 38 37.500 50 37.500Z"/>` },
  droplet: { eye: [11.500, 49, 7], top: 22, draw: (i, s) =>
    `<path d="M29 58C24 68 34 74 28 86M43 60C38 72 48 78 42 92M57 60C62 72 52 78 58 92M71 58C76 68 66 74 72 86" stroke="${i}" stroke-width="5.500" stroke-linecap="round" fill="none"/>`
    + `<path fill="${i}" d="M50 18C69 18 82 32 82 51 82 57 80 62 76 62 72 62 71 58.500 67 58.500 62.500 58.500 62 64 57.500 64 53.500 64 53 60 50 60 47 60 46.500 64 42.500 64 38 64 37.500 58.500 33 58.500 29 58.500 28 62 24 62 20 62 18 57 18 51 18 32 31 18 50 18Z"/><path d="M29 36C33 30 38 27 44 26" stroke="${s}" stroke-width="4" stroke-linecap="round" fill="none"/>` },
}

/** A moon with a part of it covered from above. `open` goes from 1, full, over 0, half, to nearly -1, a thin line. */
function avMoon(x, y, r, open, tilt, color) {
  if (open >= 0.98) return `<circle cx="${x}" cy="${y}" r="${r}" fill="${color}"/>`
  const half = Math.sqrt(1 - open * open) * r
  const lid = -open * r
  // The middle of what is left stays where the whole moon would be.
  const lift = (1 - open) * r * -0.35
  const n = value => Number(value.toFixed(2))
  return `<path fill="${color}" transform="translate(${n(x)} ${n(y + lift)}) rotate(${tilt})" stroke="${color}" stroke-width="1.200" stroke-linejoin="round" d="M${n(-half)} ${n(lid)}A${r} ${r} 0 ${open > 0 ? 1 : 0} 0 ${n(half)} ${n(lid)}Z"/>`
}

function avEyes(expression, [dx, y, r], pal, isFrog) {
  const [left, right] = [50 - dx, 50 + dx]
  const pupil = (x, py, size) => isFrog
    ? `<ellipse cx="${x}" cy="${py}" rx="${r * size * 1.25}" ry="${r * size * 0.62}" fill="${pal.ink}"/>`
    : `<ellipse cx="${x}" cy="${py}" rx="${r * size * 0.72}" ry="${r * size * 1.1}" fill="${pal.ink}"/>`
  const both = draw => draw(left, -1) + draw(right, 1)
  const curve = (x, bend) => `<path d="M${x - r} ${y - bend * r * 0.4}Q${x} ${y + bend * r} ${x + r} ${y - bend * r * 0.4}" stroke="${pal.glow}" stroke-width="${r * 0.52}" stroke-linecap="round" fill="none"/>`
  const eye = (x, open, tilt, px, py, size) => avMoon(x, y, r, open, tilt, pal.glow) + pupil(x + px * r, y + py * r, size)
    + `<circle cx="${x + px * r + r * 0.16}" cy="${y + py * r - r * 0.24}" r="${r * 0.15}" fill="#fffdf6"/>`
  const star = x => `<path fill="${pal.glow}" d="M${x} ${y - r * 1.35}Q${x + r * 0.22} ${y - r * 0.22} ${x + r * 1.35} ${y}Q${x + r * 0.22} ${y + r * 0.22} ${x} ${y + r * 1.35}Q${x - r * 0.22} ${y + r * 0.22} ${x - r * 1.35} ${y}Q${x - r * 0.22} ${y - r * 0.22} ${x} ${y - r * 1.35}Z"/>`
  switch (expression) {
    case 'happy': return both(x => curve(x, -1))
    case 'proud': return both(x => curve(x, 1))
    case 'wink': return eye(left, 0.74, 0, 0.12, 0, 0.56) + curve(right, -1)
    case 'excited': return both(star)
    case 'attentive': return both(x => eye(x, 1, 0, 0, 0, 0.52))
    case 'focused': return both((x, side) => eye(x, 0.1, side * -14, 0, 0.16, 0.4))
    case 'mischievous': return eye(left, 0.05, 12, 0.25, 0.14, 0.4) + eye(right, 0.6, 12, 0.25, 0.06, 0.44)
    case 'shy': return both((x, side) => eye(x, 0.75, 0, side * -0.3, 0.32, 0.42) + `<ellipse cx="${x + side * r * 1.05}" cy="${y + r * 1.75}" rx="${r * 0.62}" ry="${r * 0.32}" fill="${pal.moon}" fill-opacity=".6"/>`)
    case 'surprised': return both(x => `<circle cx="${x}" cy="${y}" r="${r * 1.2}" fill="${pal.glow}"/>` + pupil(x, y, 0.3))
    case 'sleepy': return both(x => avMoon(x, y + r * 0.2, r, -0.35, 0, pal.glow))
    case 'cool': return `<path fill="${pal.glow}" d="M${left - r * 1.35} ${y - r * 0.8}H${right + r * 1.35}Q${right + r * 1.5} ${y + r * 1.1} ${right} ${y + r * 1.1}Q${50 + r * 0.35} ${y + r * 1.1} 50 ${y - r * 0.05}Q${50 - r * 0.35} ${y + r * 1.1} ${left} ${y + r * 1.1}Q${left - r * 1.5} ${y + r * 1.1} ${left - r * 1.35} ${y - r * 0.8}Z"/>`
    default: return both(x => eye(x, 0.74, 0, 0.12, 0, 0.56))
  }
}

function avExtra(accessory, { eye: [dx, y, r], top }, pal) {
  const g = pal.glow
  switch (accessory) {
    case 'crescent': return `<path d="M23 86.500Q50 98 77 86.500" stroke="${pal.moon}" stroke-width="3.400" fill="none"/><circle cx="50" cy="93.500" r="5" fill="${g}" stroke="${pal.ink}" stroke-width="1.600"/>`
    case 'headphones': return `<path d="M${50 - dx - r - 8} ${y}C${50 - dx - r - 8} ${top - 14} ${50 + dx + r + 8} ${top - 14} ${50 + dx + r + 8} ${y}" stroke="${g}" stroke-width="4" fill="none"/><rect x="${50 - dx - r - 13}" y="${y - 7}" width="10" height="17" rx="5" fill="${g}"/><rect x="${50 + dx + r + 3}" y="${y - 7}" width="10" height="17" rx="5" fill="${g}"/>`
    case 'halo': return `<ellipse cx="50" cy="${top - 6}" rx="19" ry="5" stroke="#fffaf0" stroke-width="3" fill="none"/><path fill="#fffaf0" d="M67 ${top - 14}l1.300 3.700 3.700 1.300-3.700 1.300-1.300 3.700-1.300-3.700-3.700-1.300 3.700-1.300Z"/>`
    case 'visor': return `<g stroke="${pal.moon}" stroke-width="2.400" fill="none"><circle cx="${50 - dx}" cy="${y}" r="${r + 2.8}"/><circle cx="${50 + dx}" cy="${y}" r="${r + 2.8}"/><path d="M${50 - dx + r + 2.8} ${y}Q50 ${y - 3} ${50 + dx - r - 2.8} ${y}"/></g>`
    case 'crown': return `<path fill="#fff3cf" stroke="#fff3cf" stroke-width="2" stroke-linejoin="round" d="M38 ${top + 1} 35.500 ${top - 12} 43.500 ${top - 6.500} 50 ${top - 15} 56.500 ${top - 6.500} 64.500 ${top - 12} 62 ${top + 1}Z"/>`
    case 'sprout': return `<path d="M50 ${top + 3}C50 ${top - 4} 50 ${top - 7} 50 ${top - 9}" stroke="#4fae6e" stroke-width="3" stroke-linecap="round"/><path fill="#6ccf8a" d="M50 ${top - 8}C42 ${top - 7} 38 ${top - 12} 37 ${top - 17} 44 ${top - 18} 49 ${top - 15} 50 ${top - 8}Z"/><path fill="#4fae6e" d="M50 ${top - 8}C58 ${top - 8} 62 ${top - 13} 62 ${top - 19} 55 ${top - 19} 50 ${top - 15} 50 ${top - 8}Z"/>`
    case 'antenna': return `<path fill="${pal.moon}" d="M19 82C35 90 65 90 81 82L82 91C66 100 34 100 18 91Z"/><path fill="${pal.shade}" d="M62 90 73 87 77 104 65 106Z"/>`
    default: return ''
  }
}

function avState(state, pal) {
  // While she thinks, the shadow wanders over the moon, as in a month.
  if (state === 'attention') return `<circle class="nyx-attn-dot" cx="84" cy="16" r="10" fill="${pal.glow}" stroke="${pal.ink}" stroke-width="4"/>`
  if (state === 'done') return '<circle cx="84" cy="16" r="10" fill="#7fd1a5" stroke="#15161c" stroke-width="4"/><path d="M79.500 16.300l3 3 5.500-6" stroke="#15161c" stroke-width="2.600" stroke-linecap="round" stroke-linejoin="round" fill="none"/>'
  return ''
}

/** @param {any} spec @param {number} [size] @param {string} [state] idle, thinking, working, speaking, attention or done */
export function renderBotFaceSvg(spec, size = 48, state = 'idle') {
  const look = { ...DEFAULT_NYX_AVATAR, ...spec }
  if (String(look.customImage ?? '').startsWith('data:image/')) {
    return `<img class="nyx-face-photo" src="${esc(look.customImage)}" width="${size}" height="${size}" alt="">`
  }
  const pal = AV_PALETTES[look.color] ?? AV_PALETTES['obsidian-gold']
  const animal = AV_ANIMALS[look.shape] ?? AV_ANIMALS.neko
  const id = `av${avCount += 1}`
  const isBusy = state === 'thinking' || state === 'working'
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 100 100" fill="none">`
    + `<clipPath id="${id}"><circle cx="50" cy="50" r="49"/></clipPath><g clip-path="url(#${id})"><circle cx="50" cy="50" r="49" fill="${pal.moon}"/>`
    + `<g fill="${pal.shade}"><g${isBusy ? ' class="nyx-phase"' : ''}><path d="M30-8C2 12-4 62 20 100L-60 110-60-20Z"/></g><circle cx="63" cy="15" r="4.500" fill-opacity=".5"/><circle cx="79" cy="29" r="2.600" fill-opacity=".5"/><circle cx="50" cy="8.500" r="2" fill-opacity=".5"/></g>`
    + `<g class="nyx-head-grp">${animal.draw(pal.ink, pal.soft, pal.glow)}<g class="nyx-eyes"><g class="${/^(?:happy|proud|cool|sleepy)$/.test(look.expression) ? '' : 'nyx-eyes-blink'}">${avEyes(look.expression, animal.eye, pal, look.shape === 'hexagon')}</g></g>${avExtra(look.accessory, animal, pal)}</g></g>${avState(state, pal)}</svg>`
}

/**
 * Kinetic Mechanical & Classical-Physics Abstract Avatar Renderer.
 * Replaces legacy cartoon animal silhouettes with machined-metal threads,
 * deep-lacquer enamel gloss planes, vernier arcs, and unconventional
 * geometric points/lines/planes with damped-harmonic orbital motion.
 */

export const AV_SHAPES = [
  { id: 'hexagon', label: '六角游标' },
  { id: 'circle', label: '精密陀螺' },
  { id: 'crystal', label: '棱镜摆' },
  { id: 'shield', label: '相位盾' },
  { id: 'arch', label: '抛物弧' },
  { id: 'capsule', label: '谐振腔' },
  { id: 'squircle', label: '方仪盘' },
  { id: 'droplet', label: '引力滴' },
  { id: 'pebble', label: '偏心轮' },
  { id: 'cloud', label: '场线环' },
  { id: 'starblob', label: '星轨仪' },
  { id: 'neko', label: '双极振子' },
]

export const AV_EXPRS = [
  { id: 'focused', label: '锁定' },
  { id: 'cool', label: '静滞' },
  { id: 'attentive', label: '校准' },
  { id: 'curious', label: '探针' },
  { id: 'happy', label: '谐振' },
  { id: 'proud', label: '满载' },
  { id: 'excited', label: '跃迁' },
  { id: 'wink', label: '偏航' },
  { id: 'mischievous', label: '扰动' },
  { id: 'surprised', label: '脉冲' },
  { id: 'shy', label: '阻尼' },
  { id: 'sleepy', label: '休眠' },
]

/** Deep-lacquer enamel & anodized-metal palettes (`lacquer`, `depth`, `accent`, `metal`, `hairline`, `moon` swatch). */
export const AV_PALETTES = {
  titanium: { name: '拉丝钛', moon: '#94a3b8', lacquer: '#162032', depth: '#0b0e14', accent: '#22d3ee', metal: '#cbd5e1', hairline: '#475569' },
  arctic: { name: '普鲁士蓝漆', moon: '#38bdf8', lacquer: '#0f2942', depth: '#071321', accent: '#38bdf8', metal: '#e2e8f0', hairline: '#335c81' },
  ink: { name: '深空釉', moon: '#818cf8', lacquer: '#131726', depth: '#080a12', accent: '#a78bfa', metal: '#cbd5e1', hairline: '#3b4261' },
  crimson: { name: '朱红亮漆', moon: '#f43f5e', lacquer: '#4c111b', depth: '#1d060a', accent: '#f43f5e', metal: '#f1f5f9', hairline: '#88293b' },
  mint: { name: '冷翠漆', moon: '#34d399', lacquer: '#0d2e2b', depth: '#061715', accent: '#34d399', metal: '#d1fae5', hairline: '#23635c' },
  jade: { name: '孔雀石釉', moon: '#10b981', lacquer: '#0f2b22', depth: '#061410', accent: '#10b981', metal: '#d1fae5', hairline: '#265c4b' },
  porcelain: { name: '冷瓷白', moon: '#e2e8f0', lacquer: '#1e293b', depth: '#0f172a', accent: '#f8fafc', metal: '#e2e8f0', hairline: '#64748b' },
  starlight: { name: '冷银光', moon: '#67e8f9', lacquer: '#182235', depth: '#0b101b', accent: '#67e8f9', metal: '#f1f5f9', hairline: '#475569' },
  'obsidian-gold': { name: '黑金仪', moon: '#eab308', lacquer: '#191d28', depth: '#0b0e14', accent: '#f59e0b', metal: '#fde68a', hairline: '#645430' },
  sakura: { name: '暗樱漆', moon: '#fb7185', lacquer: '#341628', depth: '#140810', accent: '#fb7185', metal: '#fce7f3', hairline: '#703054' },
  amber: { name: '铜釉', moon: '#fb923c', lacquer: '#2e1d12', depth: '#140c07', accent: '#fb923c', metal: '#ffedd5', hairline: '#6b4428' },
  mocha: { name: '胡桃木纹', moon: '#a16207', lacquer: '#261b16', depth: '#110b09', accent: '#38bdf8', metal: '#e2e8f0', hairline: '#5c4338' },
}

export const AV_ACCS = [
  { id: 'none', label: '纯器物' },
  { id: 'visor', label: '游标尺' },
  { id: 'antenna', label: '极轴线' },
  { id: 'crescent', label: '偏心弧' },
  { id: 'halo', label: '进动环' },
  { id: 'headphones', label: '双极锚' },
  { id: 'crown', label: '三点阵' },
  { id: 'sprout', label: '向量矢' },
]

export const DEFAULT_NYX_AVATAR = {
  botId: 'primary',
  shape: 'hexagon',
  color: 'titanium',
  expression: 'focused',
  accessory: 'none',
  label: '',
  customImage: '',
}

const esc = value => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)
let avCount = 0

/** Machined metallic thread grooves (concentric broken arcs with crisp hairline strokes). */
function machinedThreads(pal) {
  return `<g stroke="${pal.hairline}" stroke-width="0.75" fill="none" stroke-linecap="round">`
    + '<circle cx="50" cy="50" r="44" stroke-dasharray="18 6 4 6" opacity="0.65"/>'
    + '<circle cx="50" cy="50" r="39" stroke-dasharray="2 5" opacity="0.45"/>'
    + '<circle cx="50" cy="50" r="33" stroke-dasharray="32 10 8 10" opacity="0.55"/>'
    + '</g>'
}

/** 12 distinct abstract geometric core planes (points, lines, and planes). */
function coreGeometry(shape, pal) {
  switch (shape) {
    case 'circle':
      return `<circle cx="50" cy="50" r="22" stroke="${pal.metal}" stroke-width="1.3" fill="none" opacity="0.88"/>`
        + `<ellipse cx="50" cy="50" rx="28" ry="11" transform="rotate(-28 50 50)" stroke="${pal.accent}" stroke-width="1.1" fill="none" opacity="0.85"/>`
        + `<line x1="22" y1="68" x2="78" y2="32" stroke="${pal.metal}" stroke-width="0.9" opacity="0.55"/>`
    case 'crystal':
      return `<polygon points="50,18 76,50 50,82 24,50" stroke="${pal.metal}" stroke-width="1.25" fill="${pal.lacquer}" fill-opacity="0.55"/>`
        + `<line x1="50" y1="18" x2="50" y2="82" stroke="${pal.accent}" stroke-width="1.1" opacity="0.9"/>`
        + `<line x1="24" y1="50" x2="76" y2="50" stroke="${pal.hairline}" stroke-width="0.85"/>`
    case 'arch':
      return `<path d="M22 70 Q50 14 78 70" stroke="${pal.metal}" stroke-width="1.4" fill="none"/>`
        + `<path d="M30 70 Q50 30 70 70" stroke="${pal.accent}" stroke-width="1" fill="none" opacity="0.8"/>`
        + `<line x1="18" y1="70" x2="82" y2="70" stroke="${pal.hairline}" stroke-width="0.9"/>`
    case 'shield':
      return `<path d="M50 18 L76 30 L70 64 L50 82 L30 64 L24 30 Z" stroke="${pal.metal}" stroke-width="1.25" fill="${pal.lacquer}" fill-opacity="0.5"/>`
        + `<path d="M34 42 L66 42 M50 28 L50 72" stroke="${pal.accent}" stroke-width="1" opacity="0.85"/>`
    case 'capsule':
      return `<rect x="33" y="21" width="34" height="58" rx="17" stroke="${pal.metal}" stroke-width="1.25" fill="${pal.lacquer}" fill-opacity="0.45"/>`
        + `<line x1="33" y1="50" x2="67" y2="50" stroke="${pal.accent}" stroke-width="1.1"/>`
    case 'squircle':
      return `<rect x="24" y="24" width="52" height="52" rx="12" stroke="${pal.metal}" stroke-width="1.25" fill="${pal.lacquer}" fill-opacity="0.48"/>`
        + `<rect x="34" y="34" width="32" height="32" rx="6" stroke="${pal.accent}" stroke-width="1" fill="none" opacity="0.85"/>`
        + `<line x1="24" y1="50" x2="76" y2="50" stroke="${pal.hairline}" stroke-width="0.8"/>`
    case 'droplet':
      return `<path d="M50 17 C67 39 74 52 74 62 A24 24 0 1 1 26 62 C26 52 33 39 50 17 Z" stroke="${pal.metal}" stroke-width="1.25" fill="${pal.lacquer}" fill-opacity="0.48"/>`
        + `<circle cx="50" cy="61" r="10" stroke="${pal.accent}" stroke-width="1" fill="none" opacity="0.85"/>`
    case 'pebble':
      return `<ellipse cx="48" cy="52" rx="27" ry="21" transform="rotate(-14 50 50)" stroke="${pal.metal}" stroke-width="1.25" fill="${pal.lacquer}" fill-opacity="0.45"/>`
        + `<circle cx="57" cy="46" r="9" stroke="${pal.accent}" stroke-width="1.05" fill="none" opacity="0.9"/>`
        + `<line x1="25" y1="58" x2="75" y2="42" stroke="${pal.hairline}" stroke-width="0.85"/>`
    case 'cloud':
      return `<circle cx="40" cy="52" r="16" stroke="${pal.metal}" stroke-width="1.15" fill="none" opacity="0.85"/>`
        + `<circle cx="60" cy="52" r="16" stroke="${pal.metal}" stroke-width="1.15" fill="none" opacity="0.85"/>`
        + `<circle cx="50" cy="39" r="14" stroke="${pal.accent}" stroke-width="1.05" fill="none" opacity="0.85"/>`
    case 'starblob':
      return `<polygon points="50,16 58,38 82,38 62,52 70,76 50,62 30,76 38,52 18,38 42,38" stroke="${pal.metal}" stroke-width="1.15" fill="${pal.lacquer}" fill-opacity="0.42"/>`
        + `<circle cx="50" cy="50" r="13" stroke="${pal.accent}" stroke-width="1" fill="none" opacity="0.85"/>`
    case 'neko':
      return `<polygon points="24,68 32,26 50,42 68,26 76,68" stroke="${pal.metal}" stroke-width="1.25" fill="${pal.lacquer}" fill-opacity="0.45"/>`
        + `<line x1="32" y1="26" x2="68" y2="68" stroke="${pal.accent}" stroke-width="1" opacity="0.8"/>`
        + `<line x1="68" y1="26" x2="32" y2="68" stroke="${pal.accent}" stroke-width="1" opacity="0.8"/>`
    default:
      // Default `hexagon`: asymmetric machined hexagonal vernier + floating plane + kinetic axis
      return `<polygon points="50,20 75,35 75,65 50,80 25,65 25,35" stroke="${pal.metal}" stroke-width="1.2" fill="${pal.lacquer}" fill-opacity="0.45"/>`
        + `<polygon points="50,30 67,40 50,70 33,40" fill="${pal.accent}" fill-opacity="0.16" stroke="${pal.accent}" stroke-width="0.95"/>`
        + `<line x1="19" y1="50" x2="31" y2="50" stroke="${pal.metal}" stroke-width="1.1"/>`
        + `<line x1="69" y1="50" x2="81" y2="50" stroke="${pal.metal}" stroke-width="1.1"/>`
  }
}

const EXPR_ANGLES = {
  focused: -18,
  cool: 0,
  attentive: 15,
  curious: -42,
  happy: 36,
  proud: 54,
  excited: -68,
  wink: 28,
  mischievous: -35,
  surprised: 72,
  shy: 112,
  sleepy: 90,
}

/** 12 distinct orbital focal orientations; outer group holds static angle, inner group handles CSS motion. */
function focalNodes(expression, pal, isBusy) {
  const angle = EXPR_ANGLES[expression] ?? -18
  const coreR = expression === 'surprised' ? 5.2 : expression === 'sleepy' ? 3.2 : expression === 'excited' ? 4.8 : 4.2
  const ringDash = expression === 'cool' ? '12 3' : expression === 'shy' ? '3 5' : '6 4'
  return `<g transform="rotate(${angle} 50 50)"><g${isBusy ? ' class="nyx-phase"' : ''}>`
    + `<circle cx="50" cy="50" r="${coreR}" fill="${pal.accent}"/>`
    + `<circle cx="50" cy="50" r="9.5" stroke="${pal.accent}" stroke-width="0.9" stroke-dasharray="${ringDash}" fill="none" opacity="0.75"/>`
    + `<circle cx="72" cy="34" r="2.6" fill="${pal.metal}"/>`
    + `<circle cx="29" cy="64" r="1.9" fill="${pal.accent}" opacity="0.85"/>`
    + `<line x1="50" y1="50" x2="72" y2="34" stroke="${pal.metal}" stroke-width="0.85" opacity="0.7"/>`
    + '</g></g>'
}

/** 8 distinct instrument accents. */
function instrumentAccent(accessory, pal) {
  switch (accessory) {
    case 'visor':
      return `<path d="M18 38 H28 M72 38 H82 M18 62 H28 M72 62 H82" stroke="${pal.accent}" stroke-width="1.1" stroke-linecap="round"/>`
    case 'antenna':
      return `<line x1="50" y1="6" x2="50" y2="20" stroke="${pal.accent}" stroke-width="1.2"/><circle cx="50" cy="8" r="2" fill="${pal.metal}"/>`
    case 'halo':
      return `<ellipse cx="50" cy="50" rx="41" ry="15" transform="rotate(24 50 50)" stroke="${pal.metal}" stroke-width="0.9" stroke-dasharray="14 6" fill="none" opacity="0.75"/>`
    case 'crescent':
      return `<path d="M22 24 A38 38 0 0 1 78 24" stroke="${pal.accent}" stroke-width="1.4" fill="none" stroke-linecap="round"/>`
    case 'headphones':
      return `<path d="M14 42 A38 38 0 0 0 14 58 M86 42 A38 38 0 0 1 86 58" stroke="${pal.metal}" stroke-width="1.6" fill="none" stroke-linecap="round"/>`
        + `<circle cx="14" cy="50" r="2.2" fill="${pal.accent}"/><circle cx="86" cy="50" r="2.2" fill="${pal.accent}"/>`
    case 'crown':
      return `<circle cx="38" cy="14" r="2" fill="${pal.accent}"/><circle cx="50" cy="11" r="2.4" fill="${pal.metal}"/><circle cx="62" cy="14" r="2" fill="${pal.accent}"/>`
    case 'sprout':
      return `<path d="M50 18 L66 10 M60 10 L66 10 L64 16" stroke="${pal.accent}" stroke-width="1.25" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`
    default:
      return ''
  }
}

function avState(state, pal) {
  if (state === 'attention') {
    return `<circle class="nyx-attn-dot" cx="84" cy="16" r="8.5" fill="#f43f5e" stroke="${pal.depth}" stroke-width="3"/>`
  }
  if (state === 'done') {
    return `<circle cx="84" cy="16" r="8.5" fill="#34d399" stroke="${pal.depth}" stroke-width="3"/>`
      + `<path d="M80 16.2 L83 19.2 L88 13.5" stroke="${pal.depth}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`
  }
  return ''
}

/** @param {any} spec @param {number} [size] @param {string} [state] idle, thinking, working, speaking, attention or done */
export function renderBotFaceSvg(spec, size = 48, state = 'idle') {
  const look = { ...DEFAULT_NYX_AVATAR, ...spec }
  if (String(look.customImage ?? '').startsWith('data:image/')) {
    return `<img class="nyx-face-photo" src="${esc(look.customImage)}" width="${size}" height="${size}" alt="">`
  }
  const pal = AV_PALETTES[look.color] ?? AV_PALETTES.titanium
  const id = `av${avCount += 1}`
  const gradId = `g${id}`
  const sheenId = `s${id}`
  const isBusy = state === 'thinking' || state === 'working'
  return `<svg class="nyx-face-svg" data-state="${esc(state)}" viewBox="0 0 100 100" width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">`
    + '<defs>'
    + `<radialGradient id="${gradId}" cx="35%" cy="28%" r="72%"><stop offset="0%" stop-color="${pal.lacquer}"/><stop offset="100%" stop-color="${pal.depth}"/></radialGradient>`
    + `<linearGradient id="${sheenId}" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#ffffff" stop-opacity="0.18"/><stop offset="45%" stop-color="#ffffff" stop-opacity="0"/><stop offset="100%" stop-color="${pal.accent}" stop-opacity="0.14"/></linearGradient>`
    + '</defs>'
    + `<circle cx="50" cy="50" r="47" fill="url(#${gradId})" stroke="${pal.hairline}" stroke-width="1.2"/>`
    + `<circle cx="50" cy="50" r="45.8" fill="url(#${sheenId})"/>`
    + machinedThreads(pal)
    + coreGeometry(look.shape, pal)
    + focalNodes(look.expression, pal, isBusy)
    + instrumentAccent(look.accessory, pal)
    + avState(state, pal)
    + '</svg>'
}

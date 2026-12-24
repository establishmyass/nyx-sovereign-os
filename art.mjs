// Draws the characters in Chrome and saves one picture.
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { AV_SHAPES, AV_EXPRS, AV_PALETTES, AV_ACCS, renderBotFaceSvg as f } from './packages/web/app/js/face-drawing.js'
mkdirSync('pictures', { recursive: true })
const row = (list, size) => `<div>${list.map(x => f(x, size)).join('')}</div>`
const colors = Object.keys(AV_PALETTES)
const html = bg => `<body style="margin:0;padding:16px;background:${bg}"><style>div{display:flex;gap:12px;margin-bottom:14px;align-items:center}</style>
<div>${f({}, 220)}${f({ expression: 'happy' }, 220)}${f({ color: 'ink' }, 220)}${f({ shape: 'circle', color: 'arctic', accessory: 'none' }, 220)}${f({ shape: 'crystal', color: 'amber', accessory: 'none' }, 220)}</div>
${row(AV_SHAPES.map((s, i) => ({ shape: s.id, color: colors[i], accessory: 'none' })), 96)}
${row(AV_EXPRS.map(e => ({ expression: e.id })), 96)}
${row(AV_EXPRS.map(e => ({ expression: e.id, shape: 'circle', color: 'jade', accessory: 'none' })), 96)}
${row(AV_ACCS.map(a => ({ accessory: a.id })).concat(AV_ACCS.slice(0, 4).map(a => ({ accessory: a.id, shape: 'capsule', color: 'sakura' }))), 96)}
${row(AV_SHAPES.map((s, i) => ({ shape: s.id, color: colors[i], accessory: 'none' })), 44)}
${row(AV_SHAPES.map((s, i) => ({ shape: s.id, color: colors[11 - i], accessory: 'none' })), 28)}</body>`
for (const [name, bg] of [['dark', '#131316'], ['light', '#f6f5f2']]) {
  writeFileSync(`/tmp/${name}.html`, html(bg))
  await new Promise(done => spawn('google-chrome', ['--headless=new', '--no-sandbox', '--hide-scrollbars', '--window-size=1330,900', `--screenshot=pictures/art-${name}.png`, `/tmp/${name}.html`], { stdio: 'inherit' }).on('exit', done))
}

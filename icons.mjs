import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { renderBotFaceSvg as f } from './packages/web/app/js/face-drawing.js'
mkdirSync('pictures', { recursive: true })
const face = f({}, 1024).replace(/ width="1024" height="1024"/, '')
const head = /<path fill="#17161c" d="([^"]+)"/.exec(face)[1]
const mark = color => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="14 17 72 72"><mask id="m"><rect width="110" height="120" fill="#fff"/><circle cx="37.500" cy="60" r="8.500" fill="#000"/><circle cx="62.500" cy="60" r="8.500" fill="#000"/><ellipse cx="38.500" cy="61" rx="3.200" ry="5" fill="#fff"/><ellipse cx="63.500" cy="61" rx="3.200" ry="5" fill="#fff"/></mask><path mask="url(#m)" fill="${color}" d="${head}"/></svg>`
const box = (inner, size, pad, bg, radius, margin = 0) => `<div style="position:absolute;inset:${margin}px;background:${bg};border-radius:${radius}px;display:grid;place-items:center"><div style="width:${size}px;height:${size}px">${inner}</div></div>`
const pages = {
  app: box(face, 830, 0, '#121214', 230),
  maskable: box(face, 720, 0, '#121214', 0),
  mac: box(face, 668, 0, '#121214', 185, 100),
  face: box(face, 1016, 0, 'none', 0),
  white: box(mark('#fff'), 960, 0, 'none', 0),
  black: box(mark('#000'), 960, 0, 'none', 0),
}
for (const [name, html] of Object.entries(pages)) {
  writeFileSync(`/tmp/${name}.html`, `<!doctype html><body style="margin:0;background:none"><style>svg{display:block;width:100%;height:100%}</style>${html}</body>`)
  await new Promise(done => spawn('google-chrome', ['--headless=new', '--no-sandbox', '--hide-scrollbars', '--default-background-color=00000000', '--window-size=1024,1024', `--screenshot=pictures/${name}.png`, `/tmp/${name}.html`], { stdio: 'inherit' }).on('exit', done))
}

/** Pictures of the screen, with nothing but Node: cut to what she may see, made smaller, and only the part that changed. */

import { crc32, deflateSync, inflateSync } from 'node:zlib'

/** @typedef {import('./driver.js').Area} Area */
/** @typedef {{ width: number, height: number, pixels: Buffer }} Picture as RGBA, row by row */

const START = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
/** More than any screen has. A picture that says more is broken. */
const MOST_PIXELS = 200_000_000

/** @param {string} name @param {Buffer} body */
function chunk(name, body) {
  const part = Buffer.alloc(body.length + 12)
  part.writeUInt32BE(body.length)
  part.write(name, 4, 'latin1')
  body.copy(part, 8)
  part.writeUInt32BE(crc32(part.subarray(4, 8 + body.length)), 8 + body.length)
  return part
}

/** @param {Picture} picture */
export function writePng({ width, height, pixels }) {
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width)
  head.writeUInt32BE(height, 4)
  head.set([8, 2], 8)
  const wide = width * 3 + 1
  const rows = Buffer.alloc(wide * height)
  for (let y = 0; y < height; y += 1) {
    // Each row holds only what is different from the one above it. For a screen that is mostly nothing.
    rows[y * wide] = 2
    for (let x = 0, from = y * width * 4, to = y * wide + 1; x < width; x += 1, from += 4, to += 3) {
      const above = from - width * 4
      for (let c = 0; c < 3; c += 1) rows[to + c] = pixels[from + c] - (y === 0 ? 0 : pixels[above + c])
    }
  }
  return Buffer.concat([START, chunk('IHDR', head), chunk('IDAT', deflateSync(rows, { level: 6 })), chunk('IEND', Buffer.alloc(0))])
}

/** Read what the tools of a system write: 8 or 16 bits for each colour, with a colour table or without. @param {Buffer} png @returns {Picture} */
export function readPng(png) {
  const broken = () => new Error('The picture of the screen can\'t be read.')
  if (png.length < 33 || !png.subarray(0, 8).equals(START)) throw broken()
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)]
  const [bits, kind, , , isWoven] = png.subarray(24, 29)
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[/** @type {0} */ (kind)]
  if (channels === undefined || (bits !== 8 && !(bits === 16 && kind !== 3)) || isWoven !== 0 || width === 0 || height === 0 || width * height > MOST_PIXELS) throw broken()
  const parts = []
  /** @type {Buffer} */
  let colors = Buffer.alloc(0)
  for (let at = 8; at + 12 <= png.length;) {
    const length = png.readUInt32BE(at)
    const name = png.toString('latin1', at + 4, at + 8)
    const body = png.subarray(at + 8, at + 8 + length)
    if (name === 'IDAT') parts.push(body)
    if (name === 'PLTE') colors = body
    at += length + 12
  }
  const step = channels * bits / 8
  const wide = width * step
  const rows = inflateSync(Buffer.concat(parts), { maxOutputLength: (wide + 1) * height })
  if (rows.length < (wide + 1) * height) throw broken()
  const pixels = Buffer.alloc(width * height * 4, 255)
  /** @type {Buffer} */
  let above = Buffer.alloc(wide)
  for (let y = 0; y < height; y += 1) {
    const filter = rows[y * (wide + 1)]
    const row = rows.subarray(y * (wide + 1) + 1, (y + 1) * (wide + 1))
    for (let i = 0; i < wide; i += 1) {
      const left = i < step ? 0 : row[i - step]
      const up = above[i]
      const corner = i < step ? 0 : above[i - step]
      if (filter === 1) row[i] += left
      else if (filter === 2) row[i] += up
      else if (filter === 3) row[i] += (left + up) >> 1
      else if (filter === 4) {
        const [a, b, c] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)]
        row[i] += a <= b && a <= c ? left : b <= c ? up : corner
      }
    }
    for (let x = 0; x < width; x += 1) {
      const from = x * step
      const to = (y * width + x) * 4
      if (kind === 3) colors.copy(pixels, to, row[from] * 3, row[from] * 3 + 3)
      else for (let c = 0; c < 3; c += 1) pixels[to + c] = row[from + (kind === 0 || kind === 4 ? 0 : c * bits / 8)]
    }
    above = row
  }
  return { width, height, pixels }
}

/** @param {Area} a @param {Area} b @returns {Area | undefined} what both have in common */
export function overlap(a, b) {
  const [x, y] = [Math.max(a.x, b.x), Math.max(a.y, b.y)]
  const [width, height] = [Math.min(a.x + a.width, b.x + b.width) - x, Math.min(a.y + a.height, b.y + b.height) - y]
  return width > 0 && height > 0 ? { x, y, width, height } : undefined
}

/** @param {Area} area @param {Area} whole @param {Picture} picture the area in the pixels of a picture of `whole` */
function inPixels(area, whole, { width, height }) {
  const [sx, sy] = [width / whole.width, height / whole.height]
  const [x, y] = [Math.max(0, Math.floor((area.x - whole.x) * sx)), Math.max(0, Math.floor((area.y - whole.y) * sy))]
  return { x, y, width: Math.min(width, Math.ceil((area.x + area.width - whole.x) * sx)) - x, height: Math.min(height, Math.ceil((area.y + area.height - whole.y) * sy)) - y }
}

/** @param {Picture} picture @param {Area} area in its pixels @returns {Picture} */
export function cut({ width, pixels }, area) {
  const out = Buffer.alloc(area.width * area.height * 4)
  for (let y = 0; y < area.height; y += 1) pixels.copy(out, y * area.width * 4, ((area.y + y) * width + area.x) * 4, ((area.y + y) * width + area.x + area.width) * 4)
  return { width: area.width, height: area.height, pixels: out }
}

/**
 * Keep only the windows of the apps that were allowed, where nothing else lies over them. Everything else is black.
 * @param {Picture} picture @param {Area} whole where the picture is on the screen @param {{ app: string, area: Area }[]} windows the one on top first
 * @param {readonly string[]} apps @returns {{ picture: Picture, area: Area } | undefined} cut to these windows
 */
export function onlyAllowed(picture, whole, windows, apps) {
  const { width, height, pixels } = picture
  const seen = windows.flatMap(({ app, area }) => { const part = overlap(area, whole); return part === undefined ? [] : [{ isAllowed: apps.includes(app), area: part }] })
  const allowed = seen.filter(({ isAllowed }) => isAllowed).map(({ area }) => area)
  if (allowed.length === 0) return undefined
  const out = Buffer.alloc(width * height * 4)
  for (let i = 3; i < out.length; i += 4) out[i] = 255
  for (const { isAllowed, area } of seen.toReversed()) {
    const part = inPixels(area, whole, picture)
    for (let y = part.y; y < part.y + part.height; y += 1) {
      const [from, to] = [(y * width + part.x) * 4, (y * width + part.x + part.width) * 4]
      if (isAllowed) pixels.copy(out, from, from, to)
      else for (let i = from; i < to; i += 4) out.writeUInt32BE(0x000000ff, i)
    }
  }
  const [x, y] = [Math.min(...allowed.map(area => area.x)), Math.min(...allowed.map(area => area.y))]
  const area = { x, y, width: Math.max(...allowed.map(part => part.x + part.width)) - x, height: Math.max(...allowed.map(part => part.y + part.height)) - y }
  return { picture: cut({ width, height, pixels: out }, inPixels(area, whole, picture)), area }
}

/** Make a picture smaller, so that its longer side has at most so many pixels. @param {Picture} picture @param {number} most @returns {Picture} */
export function shrink(picture, most) {
  const { width, height, pixels } = picture
  const scale = Math.max(width, height) / most
  if (scale <= 1) return picture
  const [w, h] = [Math.max(1, Math.round(width / scale)), Math.max(1, Math.round(height / scale))]
  const out = Buffer.alloc(w * h * 4, 255)
  for (let y = 0; y < h; y += 1) {
    const [top, bottom] = [Math.floor(y * height / h), Math.max(Math.floor(y * height / h) + 1, Math.floor((y + 1) * height / h))]
    for (let x = 0; x < w; x += 1) {
      const [left, right] = [Math.floor(x * width / w), Math.max(Math.floor(x * width / w) + 1, Math.floor((x + 1) * width / w))]
      const count = (bottom - top) * (right - left)
      let [r, g, b] = [0, 0, 0]
      for (let row = top; row < bottom; row += 1) for (let i = (row * width + left) * 4, end = (row * width + right) * 4; i < end; i += 4) { r += pixels[i]; g += pixels[i + 1]; b += pixels[i + 2] }
      const to = (y * w + x) * 4
      out[to] = r / count
      out[to + 1] = g / count
      out[to + 2] = b / count
    }
  }
  return { width: w, height: h, pixels: out }
}

/** The smallest part that holds everything that is different. @param {Picture} before @param {Picture} after of the same size @returns {Area | undefined} */
export function changedPart({ pixels: before }, { width, height, pixels: after }) {
  let [left, right, top, bottom] = [width, -1, height, -1]
  const wide = width * 4
  for (let y = 0; y < height; y += 1) {
    const [from, to] = [y * wide, (y + 1) * wide]
    if (before.compare(after, from, to, from, to) === 0) continue
    if (top === height) top = y
    bottom = y
    let first = 0
    while (first < left && before.readUInt32BE(from + first * 4) === after.readUInt32BE(from + first * 4)) first += 1
    left = Math.min(left, first)
    let last = width - 1
    while (last > right && before.readUInt32BE(from + last * 4) === after.readUInt32BE(from + last * 4)) last -= 1
    right = Math.max(right, last)
  }
  return bottom < 0 ? undefined : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 }
}

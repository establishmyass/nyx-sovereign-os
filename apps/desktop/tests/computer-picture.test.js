import assert from 'node:assert/strict'
import { test } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { changedPart, cut, onlyAllowed, readPng, shrink, writePng } from '../src/computer/picture.js'

/** @param {number} width @param {number} height @param {(x: number, y: number) => number[]} color */
function draw(width, height, color) {
  const pixels = Buffer.alloc(width * height * 4, 255)
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) pixels.set(color(x, y), (y * width + x) * 4)
  return { width, height, pixels }
}
const at = ({ width, pixels }, x, y) => [...pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)]

test('writes a PNG that it can read again, and reads the kinds that other programs write', () => {
  const picture = draw(37, 23, (x, y) => [x * 6, y * 10, (x * y) % 256])
  assert.deepEqual(readPng(writePng(picture)), picture)
  /** One row for each filter, by hand, with see-through and a colour table. */
  const chunk = (name, body) => { const part = Buffer.alloc(body.length + 12); part.writeUInt32BE(body.length); part.write(name, 4); body.copy(part, 8); part.writeUInt32BE(crc32(part.subarray(4, 8 + body.length)), 8 + body.length); return part }
  const png = (width, height, bits, kind, rows, ...more) => { const head = Buffer.alloc(13); head.writeUInt32BE(width); head.writeUInt32BE(height, 4); head.set([bits, kind], 8); return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), ...more, chunk('IDAT', deflateSync(Buffer.from(rows))), chunk('IEND', Buffer.alloc(0))]) }
  const same = readPng(png(2, 5, 8, 6, [0, 10, 20, 30, 255, 50, 60, 70, 9, 1, 10, 20, 30, 0, 40, 40, 40, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 3, 5, 10, 15, 0, 20, 20, 20, 0, 4, 0, 0, 0, 0, 0, 0, 0, 0]))
  for (let y = 0; y < 5; y += 1) assert.deepEqual([at(same, 0, y), at(same, 1, y)], [[10, 20, 30], [50, 60, 70]], `row ${y}`)
  const table = readPng(png(2, 1, 8, 3, [0, 1, 0], chunk('PLTE', Buffer.from([1, 2, 3, 4, 5, 6]))))
  assert.deepEqual([at(table, 0, 0), at(table, 1, 0)], [[4, 5, 6], [1, 2, 3]])
  for (const broken of [Buffer.alloc(0), Buffer.from('not a picture at all, but long enough'), png(2, 2, 8, 6, [0, 1]), png(60_000, 60_000, 8, 6, [0])]) assert.throws(() => readPng(broken))
})

test('shows the allowed windows, and nothing that lies beside, below or over them', () => {
  // Twice as many pixels as the screen counts points, as on a Mac.
  const screen = draw(400, 200, (x, y) => [x >> 1, y >> 1, 7])
  const { picture, area } = onlyAllowed(screen, { x: 100, y: 0, width: 200, height: 100 }, [
    { app: 'Bank', area: { x: 150, y: 20, width: 20, height: 10 } },
    { app: 'Notes', area: { x: 140, y: 10, width: 60, height: 40 } },
    { app: 'Bank', area: { x: 100, y: 0, width: 200, height: 100 } },
  ], ['Notes'])
  assert.deepEqual([area, picture.width, picture.height], [{ x: 140, y: 10, width: 60, height: 40 }, 120, 80])
  assert.deepEqual([at(picture, 0, 0), at(picture, 119, 79)], [[40, 10, 7], [99, 49, 7]])
  // The message of the bank that lies over it.
  assert.deepEqual([at(picture, 20, 20), at(picture, 59, 39)], [[0, 0, 0], [0, 0, 0]])
  assert.deepEqual(at(picture, 60, 39), [70, 29, 7])
  assert.equal(onlyAllowed(screen, { x: 0, y: 0, width: 200, height: 100 }, [{ app: 'Bank', area: { x: 0, y: 0, width: 9, height: 9 } }], ['Notes']), undefined)
})

test('makes it smaller and finds what changed', () => {
  const small = shrink(draw(300, 100, (x, y) => x < 150 ? [0, 0, 0] : [y < 50 ? 100 : 200, 0, 0]), 30)
  assert.deepEqual([small.width, small.height, at(small, 0, 0), at(small, 29, 0), at(small, 29, 9)], [30, 10, [0, 0, 0], [100, 0, 0], [200, 0, 0]])
  assert.equal(shrink(small, 100), small)
  const before = draw(50, 40, () => [9, 9, 9])
  const after = draw(50, 40, (x, y) => (x === 12 && y === 7) || (x === 30 && y === 20) ? [1, 1, 1] : [9, 9, 9])
  assert.equal(changedPart(before, { ...before, pixels: Buffer.from(before.pixels) }), undefined)
  const part = changedPart(before, after)
  assert.deepEqual(part, { x: 12, y: 7, width: 19, height: 14 })
  assert.deepEqual([at(cut(after, part), 0, 0), at(cut(after, part), 18, 13), at(cut(after, part), 5, 5)], [[1, 1, 1], [1, 1, 1], [9, 9, 9]])
})

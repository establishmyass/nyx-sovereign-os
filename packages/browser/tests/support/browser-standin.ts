/**
 * Stands in for her browser behind its door, for tests on a computer without one. It shows one drawn page in the size
 * that it is told, and writes down what the hand of the owner does there.
 */

import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { crc32, deflateSync } from 'node:zlib'

type Said = Record<string, unknown>

export interface BrowserStandin {
  /** Every press, move, turn of the wheel and key that arrived, oldest first. */
  readonly hand: Said[]
  /** The size of the page right now. */
  readonly size: () => { readonly width: number, readonly height: number }
  close(): Promise<void>
}

const USUAL = { width: 1280, height: 800 }

/** @param door the folder that the app knows as the door */
export async function startBrowserStandin(door: string): Promise<BrowserStandin> {
  const hand: Said[] = []
  const lines = new Set<Duplex>()
  let size = USUAL
  let url = 'about:blank'
  let letters = 0

  const answers: Record<string, (params: Said) => Said> = {
    'Target.getTargets': () => ({ targetInfos: [{ targetId: 'page', type: 'page', url, title: 'The page' }] }),
    'Target.attachToTarget': () => ({ sessionId: 'line' }),
    'Page.navigate': (params) => { url = String(params.url); return {} },
    'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'page', url } } }),
    'Page.createIsolatedWorld': () => ({ executionContextId: 1 }),
    'Runtime.evaluate': () => ({ result: { value: { title: 'The page', url, text: '# Are you a human?', marks: [], view: { ...size, top: 0, full: size.height }, showsSecret: false } } }),
    'Page.getLayoutMetrics': () => ({ cssLayoutViewport: { clientWidth: size.width, clientHeight: size.height } }),
    'Page.captureScreenshot': () => ({ data: draw(size.width, size.height, letters).toString('base64') }),
    'Emulation.setDeviceMetricsOverride': (params) => { size = { width: Number(params.width), height: Number(params.height) }; return {} },
    'Emulation.clearDeviceMetricsOverride': () => { size = USUAL; return {} },
  }
  const listen = (line: Duplex, text: string): void => {
    const { id, method, params, sessionId } = JSON.parse(text) as { id: number, method: string, params: Said, sessionId?: string }
    if (method.startsWith('Input.')) hand.push(params)
    if (params.type === 'keyDown' && params.text !== '\r') letters += 1
    line.write(`${JSON.stringify({ id, result: answers[method]?.(params) ?? {}, ...(sessionId === undefined ? {} : { sessionId }) })}\0`)
  }

  mkdirSync(door, { recursive: true })
  const server = createServer((_req, res) => { res.writeHead(404).end() })
  server.on('upgrade', (_req, line: Duplex) => {
    let rest = ''
    lines.add(line)
    line.write('HTTP/1.1 101 Go on\r\nupgrade: cdp\r\nconnection: Upgrade\r\n\r\n')
    line.on('data', (part) => { const texts = (rest + String(part)).split('\0'); rest = texts.pop() ?? ''; for (const text of texts) listen(line, text) })
    line.on('error', () => undefined)
    line.on('close', () => { lines.delete(line) })
  })
  await new Promise<void>((done) => { server.listen(join(door, 'browser.sock'), done) })
  return {
    hand,
    size: () => size,
    close: () => new Promise((done) => { for (const line of lines) line.destroy(); server.close(() => { done() }) }),
  }
}

/** A white page as a PNG, with a title, two lines, a field with what was typed as dots, and a blue button. */
function draw(width: number, height: number, letters: number): Buffer {
  const rows = Buffer.alloc((width * 3 + 1) * height, 255)
  const box = (x: number, y: number, wide: number, high: number, color: readonly number[]): void => {
    for (let row = y; row < Math.min(height, y + high); row += 1) for (let at = x; at < Math.min(width, x + wide); at += 1) rows.set(color, row * (width * 3 + 1) + 1 + at * 3)
  }
  for (let row = 0; row < height; row += 1) rows[row * (width * 3 + 1)] = 0
  const wide = Math.min(width, 520) - 48
  box(24, 32, Math.round(wide * 0.7), 24, [40, 40, 48])
  box(24, 76, wide, 10, [170, 170, 178])
  box(24, 96, Math.round(wide * 0.8), 10, [170, 170, 178])
  box(24, 132, wide, 48, [120, 120, 128])
  box(26, 134, wide - 4, 44, [255, 255, 255])
  for (let i = 0; i < letters; i += 1) box(40 + i * 14, 152, 8, 8, [40, 40, 48])
  box(24, 200, wide, 48, [26, 86, 219])
  box(24, height - 34, Math.round(wide * 0.5), 10, [170, 170, 178])
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head.set([8, 2, 0, 0, 0], 8)
  const part = (name: string, data: Buffer): Buffer => {
    const inside = Buffer.concat([Buffer.from(name, 'latin1'), data])
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)]
    length.writeUInt32BE(data.length)
    sum.writeUInt32BE(crc32(inside))
    return Buffer.concat([length, inside, sum])
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', deflateSync(rows)), part('IEND', Buffer.alloc(0))])
}

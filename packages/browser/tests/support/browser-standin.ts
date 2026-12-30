/**
 * Stands in for her browser, for tests on a computer without one: behind its door, or at the debugging port of a browser
 * on this computer. It shows one drawn page in the size that it is told, or the pages of a test, and writes down what it
 * is told.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { crc32, deflateSync } from 'node:zlib'
import { AGAIN, CLEAR, FIELD, LOGIN_FIELDS, LOGIN_READY, POINT, READ, SET, SET_LOGIN, UNDER, type Mark } from '../../src/page-scripts.ts'

type Said = Record<string, unknown>

/** What stands at one address, for a test that needs more than a drawn page. */
export interface StandinPage {
  readonly text?: string
  /** What can be pressed or filled. One stands below the other, 40 pixels apart. */
  readonly marks?: readonly Partial<Mark>[]
  /** The number of what something else lies over now. */
  readonly covered?: number
  /** The number of what has the keyboard. */
  readonly keyboard?: number
  /** A message was begun there. */
  readonly hasDraft?: boolean
  readonly sum?: string
  /** What stands where nothing has a number. */
  readonly under?: { readonly words: string, readonly isDrawn?: boolean }
  /** Where the page went right after the browser said where it is. */
  readonly movedTo?: string
  /** What a sign-in finds there. */
  readonly fields?: { readonly hasUser?: boolean, readonly passwords?: number, readonly codes?: number, readonly safe?: boolean, readonly ready?: boolean }
}

export interface BrowserStandin {
  /** Every press, move, turn of the wheel and key that arrived, oldest first. */
  readonly hand: Said[]
  /** Every other step on a page that arrived, such as `Page.reload {}`. */
  readonly told: string[]
  /** What was filled into the fields of a sign-in, by their names. */
  readonly filled: Record<string, string>
  readonly cleared: string[]
  /** The debugging port, when it has no door. */
  readonly address: string
  /** The size of the page right now. */
  readonly size: () => { readonly width: number, readonly height: number }
  /** What the browser says by itself, such as that a page asks something. */
  readonly tell: (method: string, params: Said) => void
  /** What the page does when it is pressed. */
  readonly onPress: (then: () => void) => void
  /** What happens at each step on a page, and at each key. */
  readonly onTold: (then: (step: string) => void) => void
  readonly onKey: (then: () => void) => void
  /** The page goes to another address by itself. */
  readonly move: (address: string) => void
  /** The line breaks off, and the browser goes on. */
  readonly cut: () => void
  close(): Promise<void>
}

const USUAL = { width: 1280, height: 800 }

/** @param door the folder that the app knows as the door. Without one it listens like a browser on this computer. */
export async function startBrowserStandin(door?: string, pages: Readonly<Record<string, StandinPage>> = {}): Promise<BrowserStandin> {
  const hand: Said[] = []
  const told: string[] = []
  const filled: Record<string, string> = {}
  const cleared: string[] = []
  /** Every line to the app, with the way to write on it. */
  const lines = new Map<Duplex, (text: string) => void>()
  const visited = ['about:blank']
  const targetId = randomUUID()
  let at = 0
  let size = USUAL
  let letters = 0
  let pressed = (): void => undefined
  let wasTold = (_step: string): void => undefined
  let hasKey = (): void => undefined

  const url = (): string => visited[at] ?? ''
  const marks = (): Mark[] => (pages[url()]?.marks ?? []).map((mark, i) => ({ number: i + 1, what: 'button', name: '', x: 20, y: 40 * i, width: 200, height: 30, ...mark }))
  const keyboard = (): Said => { const on = marks().find(({ number }) => number === pages[url()]?.keyboard); return { ...(on === undefined ? {} : { on }), isHere: on !== undefined, takesCard: false, hasDraft: pages[url()]?.hasDraft === true } }
  const evaluate = (expression: string): Said => {
    if (expression.startsWith('[innerWidth')) return { value: [size.width, size.height] }
    if (expression.startsWith(LOGIN_READY)) return { value: pages[url()]?.fields?.ready !== false }
    const thing = /__nyxBook\?\.things\.get\((\d+)\)|__nyxLogin\?\.(.+)$/.exec(expression)
    if (thing !== null) return { objectId: thing[2] ?? thing[1] }
    if (expression.startsWith(LOGIN_FIELDS)) return { value: { page: pages[url()]?.movedTo ?? url(), around: [], safe: true, hasUser: false, passwords: 0, codes: 0, ...pages[url()]?.fields } }
    if (expression.startsWith(UNDER)) return { value: pages[url()]?.under ?? null }
    if (!expression.startsWith(READ)) return {}
    return { value: { title: 'The page', url: url(), text: pages[url()]?.text ?? '# Are you a human?', marks: marks(), view: { ...size, top: 0, full: size.height }, showsSecret: false, sum: pages[url()]?.sum ?? '', isNew: false, next: marks().length + 1, keyboard: keyboard() } }
  }
  const onElement = ({ objectId, functionDeclaration: code, arguments: args }: Said): unknown => {
    const mark = marks().find(({ number }) => number === Number(objectId))
    if (code === AGAIN) return mark === undefined ? undefined : { ...mark, isUnder: pages[url()]?.covered !== mark.number }
    if (code === FIELD) return { focused: true, disabled: false, readOnly: false, isText: mark?.what === 'field', isRich: false, isPassword: false, isEmpty: true, isDate: false }
    if (code === POINT && mark === undefined) return { isGone: true }
    if (code === POINT && mark !== undefined) return { x: mark.x + mark.width / 2, y: mark.y + mark.height / 2 }
    if (code === CLEAR) cleared.push(String(objectId))
    if (code === SET || code === SET_LOGIN) {
      filled[String(objectId)] = String((args as { value: unknown }[])[0]?.value)
      return true
    }
    return undefined
  }
  const answers: Record<string, (params: Said) => Said> = {
    'Target.getTargets': () => ({ targetInfos: [{ targetId, type: 'page', url: url(), title: 'The page' }] }),
    // It has one page only, so a new one is that one.
    'Target.createTarget': () => ({ targetId }),
    'Target.attachToTarget': () => ({ sessionId: 'line' }),
    'Page.navigate': (params) => { visited.splice(at + 1, Infinity, String(params.url)); at += 1; return {} },
    'Page.getNavigationHistory': () => ({ currentIndex: at, entries: visited.map((address, id) => ({ id, url: address })) }),
    'Page.navigateToHistoryEntry': (params) => { at = Number(params.entryId); return {} },
    'Page.getFrameTree': () => ({ frameTree: { frame: { id: targetId, url: url() } } }),
    'Page.createIsolatedWorld': () => ({ executionContextId: 1 }),
    'Runtime.evaluate': params => ({ result: evaluate(String(params.expression)) }),
    'Runtime.callFunctionOn': params => ({ result: { value: onElement(params) } }),
    'Page.getLayoutMetrics': () => ({ cssLayoutViewport: { clientWidth: size.width, clientHeight: size.height } }),
    'Page.captureScreenshot': () => ({ data: draw(size.width, size.height, letters).toString('base64') }),
    'Emulation.setDeviceMetricsOverride': (params) => { size = { width: Number(params.width), height: Number(params.height) }; return {} },
    'Emulation.clearDeviceMetricsOverride': () => { size = USUAL; return {} },
  }
  const listen = (line: Duplex, text: string): void => {
    const { id, method, params, sessionId } = JSON.parse(text) as { id: number, method: string, params: Said, sessionId?: string }
    if (method.startsWith('Input.')) hand.push(params)
    else if (sessionId !== undefined && !/^(?:Runtime|DOM|Target)\./.test(method)) { told.push(`${method} ${JSON.stringify(params)}`); wasTold(`${method} ${JSON.stringify(params)}`) }
    if (params.type === 'mouseReleased' || (params.type === 'keyUp' && params.key === 'Enter')) pressed()
    if (params.type === 'keyDown' && params.text !== '\r') { letters += 1; hasKey() }
    lines.get(line)?.(JSON.stringify({ id, result: answers[method]?.(params) ?? {}, ...(sessionId === undefined ? {} : { sessionId }) }))
    if (method === 'Page.navigate' || method === 'Page.navigateToHistoryEntry') {
      lines.get(line)?.(JSON.stringify({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId, type: 'page', url: url(), title: 'The page' } } }))
    }
  }

  const server = createServer((_req, res) => {
    if (door !== undefined) { res.writeHead(404).end(); return }
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/devtools/browser` }))
  })
  server.on('upgrade', (req, line: Duplex) => {
    line.on('error', () => undefined)
    line.on('close', () => { lines.delete(line) })
    if (door === undefined) { speakWebSocket(line, String(req.headers['sec-websocket-key']), text => { listen(line, text) }, (write) => { lines.set(line, write) }); return }
    let rest = ''
    lines.set(line, (text) => { line.write(`${text}\0`) })
    line.write('HTTP/1.1 101 Go on\r\nupgrade: cdp\r\nconnection: Upgrade\r\n\r\n')
    line.on('data', (part) => { const texts = (rest + String(part)).split('\0'); rest = texts.pop() ?? ''; for (const text of texts) listen(line, text) })
  })
  if (door !== undefined) mkdirSync(door, { recursive: true })
  await new Promise<void>((done) => { if (door === undefined) server.listen(0, '127.0.0.1', done); else server.listen(join(door, 'browser.sock'), done) })
  return {
    hand,
    told,
    filled,
    cleared,
    address: door === undefined ? `http://127.0.0.1:${(server.address() as AddressInfo).port}` : '',
    size: () => size,
    tell: (method, params) => { for (const write of lines.values()) write(JSON.stringify({ method, params, sessionId: 'line' })) },
    onPress: (then) => { pressed = then },
    onTold: (then) => { wasTold = then },
    onKey: (then) => { hasKey = then },
    move: (address) => { visited.splice(at + 1, Infinity, address); at += 1 },
    cut: () => { for (const line of lines.keys()) line.destroy() },
    close: () => new Promise((done) => { for (const line of lines.keys()) line.destroy(); server.close(() => { done() }) }),
  }
}

/** Just enough of a WebSocket for the app's own side: whole texts up to 64 KB. */
function speakWebSocket(line: Duplex, key: string, hear: (text: string) => void, start: (write: (text: string) => void) => void): void {
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
  line.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  start((text) => {
    const body = Buffer.from(text)
    const head = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 127, 0, 0, 0, 0, ...[24, 16, 8, 0].map(shift => (body.length >> shift) & 0xff)])
    line.write(Buffer.concat([head, body]))
  })
  let waiting = Buffer.alloc(0)
  line.on('data', (part: Buffer) => {
    waiting = Buffer.concat([waiting, part])
    while (waiting.length >= 6) {
      const short = (waiting[1] ?? 0) & 0x7f
      const from = short === 126 ? 8 : 6
      const length = short === 126 ? waiting.readUInt16BE(2) : short
      if (waiting.length < from + length) return
      const mask = waiting.subarray(from - 4, from)
      const body = Buffer.from(waiting.subarray(from, from + length).map((byte, i) => byte ^ (mask[i % 4] ?? 0)))
      const isText = ((waiting[0] ?? 0) & 0x0f) === 1
      waiting = waiting.subarray(from + length)
      if (isText) hear(body.toString('utf8'))
    }
  })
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

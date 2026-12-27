import { connect, type Socket } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NyxHttpServer, type SocketLine } from '../src/index.ts'

const KEY = 'dGhlIHNhbXBsZSBub25jZQ=='

describe('a line that stays open', () => {
  let http: NyxHttpServer
  let heard: (string | Buffer)[]
  let closed: number
  let line: SocketLine | undefined
  const sockets: Socket[] = []

  beforeEach(async () => {
    ;[heard, closed, line] = [[], 0, undefined]
    http = new NyxHttpServer({ port: 0, authToken: 'owner' })
    http.registerSocket({
      path: '/line', protocol: 'talk.1', limits: { maxBytes: 100_000, perSecond: 20 },
      signIn: (req) => { if (req.headers.authorization === 'Bearer broken') throw new Error('The vault is gone.'); return req.headers.authorization === 'Bearer right' ? 'desk' : undefined },
      open: (opened) => { line = opened; return { heard: (message) => { heard.push(message) }, closed: () => { closed += 1 } } },
    })
    await http.listen()
  })
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy()
    await http.close()
  })

  /** Ask for a line by hand, and get everything that comes back. */
  const ask = async (headers: Record<string, string> = {}, path = '/line'): Promise<{ socket: Socket, said: () => Buffer }> => {
    const socket = connect(http.port ?? 0, '127.0.0.1')
    sockets.push(socket)
    const parts: Buffer[] = []
    socket.on('data', (part: Buffer) => { parts.push(part) }).on('error', () => undefined)
    const all = { host: `127.0.0.1:${http.port}`, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': KEY, 'sec-websocket-protocol': 'talk.1', authorization: 'Bearer right', ...headers }
    socket.write(`GET ${path} HTTP/1.1\r\n${Object.entries(all).filter(([, value]) => value !== '').map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`)
    const said = (): Buffer => Buffer.concat(parts)
    await expect.poll(() => said().includes('\r\n\r\n')).toBe(true)
    return { socket, said }
  }
  const statusOf = async (headers: Record<string, string>, path?: string): Promise<string> => (await ask(headers, path)).said().toString().split('\r\n')[0] ?? ''
  /** One piece, hidden the way a client has to hide it. */
  const piece = (first: number, body: Buffer): Buffer => {
    const head = body.length < 126 ? Buffer.from([first, 0x80 | body.length]) : body.length < 65_536 ? Buffer.from([first, 0x80 | 126, body.length >> 8, body.length & 255]) : Buffer.from([first, 0x80 | 127, 0, 0, 0, 0, ...[24, 16, 8, 0].map(shift => (body.length >> shift) & 255)])
    const mask = Buffer.from([7, 77, 177, 200])
    return Buffer.concat([head, mask, body.map((byte, i) => byte ^ (mask[i % 4] ?? 0))])
  }
  const codeIn = (said: Buffer): number => { const at = said.lastIndexOf(0x88); return at < 0 ? 0 : said.readUInt16BE(at + 2) }

  it('opens only for whoever signs in, speaks the same, and isn\'t the page of another website', async () => {
    const { said } = await ask()
    expect(said().toString()).toContain('Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\nSec-WebSocket-Protocol: talk.1')
    expect(await statusOf({ authorization: 'Bearer wrong' })).toBe('HTTP/1.1 401 Unauthorized')
    expect(await statusOf({ origin: 'https://evil.example' })).toBe('HTTP/1.1 403 Forbidden')
    expect(await statusOf({ origin: 'null' })).toBe('HTTP/1.1 403 Forbidden')
    expect(await statusOf({ 'sec-websocket-protocol': 'talk.2' })).toBe('HTTP/1.1 426 Upgrade Required')
    expect(await statusOf({ 'sec-websocket-version': '8' })).toBe('HTTP/1.1 426 Upgrade Required')
    // Whoever offers another protocol elsewhere gets the plain answer, as before.
    expect(await statusOf({ upgrade: 'h2c' }, '/nowhere')).toMatch(/^HTTP\/1\.1 404/)
  })

  it('holds no line for somebody who isn\'t let in, and goes on when the sign-in itself breaks', async () => {
    // It never closes its own end.
    const socket = connect({ port: http.port ?? 0, host: '127.0.0.1', allowHalfOpen: true })
    sockets.push(socket)
    let said = ''
    let isOver = false
    socket.on('data', (part: Buffer) => { said += part.toString() }).on('error', () => undefined)
    socket.write(`GET /line HTTP/1.1\r\nhost: a\r\nconnection: Upgrade\r\nupgrade: websocket\r\nauthorization: Bearer wrong\r\n\r\n`)
    await expect.poll(() => said).toContain('401 Unauthorized')
    const broken = connect(http.port ?? 0, '127.0.0.1').on('error', () => undefined).on('close', () => { isOver = true }).resume()
    sockets.push(broken)
    broken.write(`GET /line HTTP/1.1\r\nhost: a\r\nconnection: Upgrade\r\nupgrade: websocket\r\nauthorization: Bearer broken\r\n\r\n`)
    await expect.poll(() => isOver).toBe(true)
    expect(await statusOf({})).toContain('101')
    // Otherwise Nyx could never stop.
    await http.close()
  })

  it('says over a plain request why it doesn\'t open', async () => {
    const plain = async (authorization: string): Promise<number> => (await fetch(`${http.baseUrl}/line`, { headers: { authorization } })).status
    expect([await plain('Bearer right'), await plain('Bearer wrong')]).toEqual([426, 401])
  })

  it('carries texts and bytes both ways, in pieces and in one, however they are cut on the way', async () => {
    const { socket, said } = await ask()
    const large = 'ä'.repeat(40_000)
    const all = Buffer.concat([piece(0x81, Buffer.from('hello')), piece(0x01, Buffer.from('in ')), piece(0x89, Buffer.from('there?')), piece(0x80, Buffer.from('pieces')), piece(0x82, Buffer.from([1, 2, 3])), piece(0x81, Buffer.from(large)), piece(0x81, Buffer.alloc(0))])
    for (let at = 0; at < all.length; at += 7001) { socket.write(all.subarray(at, at + 7001)); await new Promise((done) => { setTimeout(done, 1) }) }
    await expect.poll(() => heard.length).toBe(5)
    expect(heard).toEqual(['hello', 'in pieces', Buffer.from([1, 2, 3]), large, ''])
    expect(said().includes(Buffer.concat([Buffer.from([0x8a, 6]), Buffer.from('there?')]))).toBe(true)
    const own = new WebSocket(`ws://127.0.0.1:${http.port}/line`, { protocols: ['talk.1'], headers: { authorization: 'Bearer right' } } as unknown as string[])
    own.binaryType = 'arraybuffer'
    const got: unknown[] = []
    own.addEventListener('message', ({ data }) => { got.push(typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer)) })
    await new Promise((done) => { own.addEventListener('open', done) })
    for (const message of ['short', 'x'.repeat(300), Buffer.alloc(70_000, 5)]) line?.send(message)
    await expect.poll(() => got.length).toBe(3)
    expect(got).toEqual(['short', 'x'.repeat(300), Buffer.alloc(70_000, 5)])
    own.close()
    await expect.poll(() => closed).toBe(1)
  })

  it('closes for whoever sends too much, too fast, or something else', async () => {
    const wrong: [string, number, Buffer][] = [
      ['too large', 1009, Buffer.from([0x82, 0xff, 0, 0, 0, 0, 0, 1, 134, 161, 0, 0, 0, 0])],
      ['too large in pieces', 1009, Buffer.concat([piece(0x02, Buffer.alloc(60_000)), piece(0x80, Buffer.alloc(60_000))])],
      ['too fast', 1008, Buffer.concat(Array.from({ length: 21 }, () => piece(0x81, Buffer.from('x'))))],
      ['not hidden', 1002, Buffer.from([0x81, 2, 65, 66, 0, 0, 0, 0])],
      ['a piece of nothing', 1002, piece(0x80, Buffer.from('x'))],
      ['packed', 1002, piece(0xc1, Buffer.from('x'))],
      ['no text', 1007, piece(0x81, Buffer.from([0xff, 0xfe]))],
    ]
    for (const [i, [why, code, bytes]] of wrong.entries()) {
      const { socket, said } = await ask()
      socket.write(bytes)
      await expect.poll(() => codeIn(said()), { message: why }).toBe(code)
      await expect.poll(() => closed, { message: why }).toBe(i + 1)
    }
  })

  it('tells the other end when Nyx stops, and hears when the other end is gone', async () => {
    const { socket } = await ask()
    socket.destroy()
    await expect.poll(() => closed).toBe(1)
    const { said } = await ask()
    await http.close()
    expect([codeIn(said()), closed]).toEqual([1001, 2])
  })
})

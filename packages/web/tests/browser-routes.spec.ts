import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NyxHttpServer, NyxKernel, type NyxService } from '@nyx-os/kernel'
import { registerBrowserRoutes } from '../src/browser-routes.ts'

/** A browser that notes what it is told. It has been to two pages and shows the second. */
function startBrowser(told: string[]): Promise<Server> {
  const history = { currentIndex: 1, entries: [{ id: 7, url: 'https://one.example/' }, { id: 8, url: 'https://two.example/' }] }
  const server = createServer((_req, res) => {
    res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/page` }]))
  })
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    let waiting = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      waiting = Buffer.concat([waiting, chunk])
      while (waiting.length >= 2) {
        const short = waiting[1]! & 0x7f
        const start = short === 126 ? 4 : 2
        if (waiting.length < start) return
        const length = short === 126 ? waiting.readUInt16BE(2) : short
        if (waiting.length < start + 4 + length) return
        const [mask, body] = [waiting.subarray(start, start + 4), waiting.subarray(start + 4, start + 4 + length)]
        const isText = (waiting[0]! & 0x0f) === 1
        waiting = waiting.subarray(start + 4 + length)
        if (!isText) continue
        const { id, method, params } = JSON.parse(Buffer.from(body.map((byte, i) => byte ^ mask[i % 4]!)).toString('utf8')) as { id: number, method: string, params: object }
        told.push(`${method} ${JSON.stringify(params)}`)
        const answer = Buffer.from(JSON.stringify({ id, result: method === 'Page.getNavigationHistory' ? history : {} }))
        socket.write(Buffer.concat([answer.length < 126 ? Buffer.from([0x81, answer.length]) : Buffer.from([0x81, 126, answer.length >> 8, answer.length & 0xff]), answer]))
      }
    })
    socket.on('error', () => undefined)
  })
  return new Promise((resolve) => { server.listen(0, '127.0.0.1', () => { resolve(server) }) })
}

describe('her browser, for the owner', () => {
  const told: string[] = []
  let browser: Server
  let http: NyxHttpServer

  beforeEach(async () => {
    told.length = 0
    browser = await startBrowser(told)
    const kernel = new NyxKernel()
    kernel.provide('agent', { cdpBaseUrl: `http://127.0.0.1:${(browser.address() as AddressInfo).port}` } as unknown as NyxService)
    http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'token-0123456789' })
    registerBrowserRoutes(kernel, http, 10_000)
    await http.listen()
  })

  afterEach(async () => {
    await http.close()
    browser.close()
  })

  const press = async (input: object): Promise<{ ok: boolean, error?: string }> =>
    await (await fetch(`${http.baseUrl}/api/browser/input`, { method: 'POST', headers: { authorization: 'Bearer token-0123456789' }, body: JSON.stringify(input) })).json() as { ok: boolean }

  it('goes back, loads the page again, and says when there is no page to go to', async () => {
    expect((await press({ kind: 'navigate', navAction: 'back' })).ok).toBe(true)
    expect(told).toContain('Page.navigateToHistoryEntry {"entryId":7}')
    expect((await press({ kind: 'navigate', navAction: 'reload' })).ok).toBe(true)
    expect(told).toContain('Page.reload {"ignoreCache":false}')
    expect(await press({ kind: 'navigate', navAction: 'forward' })).toEqual({ ok: false, error: 'There is no page to go to.' })
  })

  it('passes on presses, keys and addresses', async () => {
    expect((await press({ kind: 'click', x: 10, y: 20 })).ok).toBe(true)
    expect((await press({ kind: 'text', text: 'hello' })).ok).toBe(true)
    expect((await press({ kind: 'navigate', url: 'nyx.example' })).ok).toBe(true)
    expect(told.filter(line => /mousePressed|insertText|Page.navigate /.test(line))).toEqual([
      'Input.dispatchMouseEvent {"type":"mousePressed","x":10,"y":20,"button":"left","clickCount":1}',
      'Input.insertText {"text":"hello"}',
      'Page.navigate {"url":"https://nyx.example"}',
    ])
  })
})

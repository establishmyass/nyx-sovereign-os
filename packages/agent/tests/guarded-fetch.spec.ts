import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { deflateRawSync, deflateSync, gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { guardedGet } from '../src/weapons/guarded-fetch.ts'

describe('opening a page', () => {
  let server: Server
  let base: string
  const page = Buffer.from('Hello there. '.repeat(50))
  beforeAll(async () => {
    server = createServer((req, res) => {
      const [, kind = ''] = (req.url ?? '').split('/')
      const send = (status: number, encoding: string, body: Buffer): void => { res.writeHead(status, { 'content-encoding': encoding }); res.end(body) }
      if (kind === 'gzip') send(200, 'gzip', gzipSync(page).subarray(0, -8))
      else if (kind === 'raw') send(200, 'deflate', deflateRawSync(page))
      else if (kind === 'deflate') send(200, 'deflate', deflateSync(page))
      else if (kind === 'empty') send(404, 'gzip', Buffer.alloc(0))
      else if (kind === 'odd') send(999, 'identity', page)
      else if (kind === 'upgrade') { req.socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: ws\r\nConnection: Upgrade\r\n\r\n') }
      else req.socket.destroy()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://localhost:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => { server.closeAllConnections(); server.close() })
  const open = (kind: string, isBlocked = (): boolean => false): Promise<Response> => guardedGet(new URL(`${base}/${kind}`), { headers: {}, signal: AbortSignal.timeout(3000) }, isBlocked)

  it('reads what real servers send, also when it is not quite right', async () => {
    for (const kind of ['gzip', 'raw', 'deflate']) expect(await (await open(kind)).text(), kind).toBe(page.toString())
    expect(await (await open('empty')).text()).toBe('')
    expect((await open('odd')).status).toBe(999)
  })

  it('never waits for ever, and never opens a private address', async () => {
    await expect(open('upgrade')).rejects.toThrow('no page')
    await expect(open('gone')).rejects.toThrow()
    await expect(open('gzip', () => true)).rejects.toThrow('private network')
  })
})

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { deflateRawSync, deflateSync, gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { guardedFetch, isBlockedPrivateIp, isHostersOwn, isLocalHost } from '../src/index.ts'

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
      else if (kind === 'echo') req.pipe(res)
      else if (kind === 'upgrade') { req.socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: ws\r\nConnection: Upgrade\r\n\r\n') }
      else req.socket.destroy()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://localhost:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => { server.closeAllConnections(); server.close() })
  const open = (kind: string, isBlocked: (ip: string) => boolean = () => false): Promise<Response> => guardedFetch(new URL(`${base}/${kind}`), { headers: {}, signal: AbortSignal.timeout(3000) }, isBlocked)

  it('reads what real servers send, also when it is not quite right', async () => {
    for (const kind of ['gzip', 'raw', 'deflate']) expect(await (await open(kind)).text(), kind).toBe(page.toString())
    expect(await (await open('empty')).text()).toBe('')
    expect((await open('odd')).status).toBe(999)
  })

  it('sends exact binary payloads and never shares a LAN socket with a public request', async () => {
    const bytes = new Uint8Array([0, 7, 128, 255])
    const response = await guardedFetch(new URL('/echo', base), { method: 'POST', headers: {}, body: bytes, signal: AbortSignal.timeout(3000) }, isHostersOwn)
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes)
    await expect(open('gzip', isBlockedPrivateIp)).rejects.toThrow('private network')
  })

  it('never waits for ever, and never opens a private address', async () => {
    await expect(open('upgrade')).rejects.toThrow('no page')
    await expect(open('gone')).rejects.toThrow()
    await expect(open('gzip', () => true)).rejects.toThrow('private network')
    for (const address of ['http://127.0.0.1/', 'http://2130706433/', 'http://[::1]/', 'http://169.254.169.254/latest']) {
      await expect(guardedFetch(new URL(address), { headers: {}, signal: AbortSignal.timeout(500) })).rejects.toThrow('private network')
    }
  })

  it('knows an inside address in every spelling', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '100.64.0.1', '169.254.169.254', '172.20.0.1', '192.168.0.1', '192.0.0.8', '198.18.0.1', '168.63.129.16', '240.0.0.1', '255.255.255.255',
      '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:0:127.0.0.1', '::127.0.0.1', '64:ff9b::7f00:1', '64:ff9b:1::1', '2002:7f00:1::', 'fe80::1', 'febf::1', 'fd00::1', 'ff02::1']) expect(isBlockedPrivateIp(ip), ip).toBe(true)
    for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '192.0.2.1', '2606:4700::1111', '2002:808:808::1', '64:ff9b::808:808', '::ffff:8.8.8.8']) expect(isBlockedPrivateIp(ip), ip).toBe(false)
    for (const host of ['nas', 'LOCALHOST', 'printer.local', 'x.internal', 'box.lan.', '192.168.1.5', '[::1]']) expect(isLocalHost(host), host).toBe(true)
    for (const host of ['example.com', '8.8.8.8', 'local.example.com']) expect(isLocalHost(host), host).toBe(false)
    for (const imds of ['169.254.169.254', '::ffff:a9fe:a9fe', '::ffff:a83f:8110', '::ffff:6464:64c8', '64:ff9b::a9fe:a9fe', '2002:a9fe:a9fe::1', '::a9fe:a9fe', '::ffff:0:169.254.169.254', 'fd00:ec2::254', 'fd20:ce::254']) {
      expect(isHostersOwn(imds), imds).toBe(true)
    }
    expect(isHostersOwn('192.168.1.5')).toBe(false)
  })
})

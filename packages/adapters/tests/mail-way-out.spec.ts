import { createServer } from 'node:http'
import { createServer as createPlain, type AddressInfo, type Socket } from 'node:net'
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { Wire } from '../src/mail/wire.ts'

/** A mail server that greets first, behind a stand-in for the router. */
describe('mail through the way out', () => {
  const asked: string[] = []
  const heard: Buffer[] = []
  const router = createServer().on('connect', (req, line: Socket) => {
    asked.push(req.url ?? '')
    line.on('error', () => undefined)
    if (req.url?.startsWith('closed.') === true) { line.end('HTTP/1.1 502 Bad Gateway\r\nX-Nyx-Way-Out: proxy-down\r\nContent-Length: 18\r\n\r\nThe proxy is down.'); return }
    line.write('HTTP/1.1 200 Connection established\r\n\r\n* OK ready\r\n')
    line.on('data', (piece: Buffer) => { heard.push(piece) })
  })
  beforeAll(async () => { await new Promise<void>(done => router.listen(0, '127.0.0.1', done)) })
  afterAll(() => { router.closeAllConnections(); router.close() })
  beforeEach(() => { asked.length = 0; heard.length = 0; vi.stubEnv('NYX_EGRESS', 'http://127.0.0.1:9'); vi.stubEnv('NYX_EGRESS_OWNER', `http://127.0.0.1:${(router.address() as AddressInfo).port}`) })
  afterEach(() => { vi.unstubAllEnvs() })

  it('hears the greeting, also when it comes together with the open line', async () => {
    const wire = await Wire.open({ host: 'imap.example', port: 143, security: 'starttls' })
    expect((await wire.readLine()).toString()).toBe('* OK ready')
    wire.write('a1 STARTTLS\r\n')
    await vi.waitFor(() => { expect(Buffer.concat(heard).toString()).toBe('a1 STARTTLS\r\n') })
    wire.close()
    expect(asked).toEqual(['imap.example:143'])
  })

  it('says the name of its server inside the encrypted line', async () => {
    const opening = Wire.open({ host: 'imap.example', port: 993, security: 'tls' }, 1500).catch((error: unknown) => error)
    await vi.waitFor(() => { expect(Buffer.concat(heard).includes('imap.example')).toBe(true) })
    expect(Buffer.concat(heard)[0]).toBe(22)
    expect(await opening).toBeInstanceOf(Error)
    expect(asked).toEqual(['imap.example:993'])
  })

  it('says why a mailbox stayed closed, and asks a mail bridge on this computer directly', async () => {
    await expect(Wire.open({ host: 'closed.example', port: 993, security: 'tls' })).rejects.toThrow('The proxy is down.')
    const bridge = createPlain(line => line.end('* OK bridge\r\n'))
    await new Promise<void>(done => bridge.listen(0, '127.0.0.1', done))
    const wire = await Wire.open({ host: '127.0.0.1', port: (bridge.address() as AddressInfo).port, security: 'none' })
    expect((await wire.readLine()).toString()).toBe('* OK bridge')
    wire.close()
    bridge.close()
    expect(asked).toEqual(['closed.example:993'])
  })
})

import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CredentialsVault, NyxHttpServer, NyxKernel, openSseStream, writeJson } from '@nyx-os/kernel'
import { NyxAuthService, encodeQr, qrText, totpCode, totpStep, type AuthenticatorOffer, type SignInEvent } from '../src/index.ts'
import { base32Encode, matchTotpStep, totpUri } from '../src/totp.ts'

const PASSWORD = 'quiet moon over water'

describe('codes', () => {
  it('matches the published test values', () => {
    const key = base32Encode(Buffer.from('12345678901234567890'))
    expect(key).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
    for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']] as const) {
      expect(totpCode(key, Math.floor(seconds / 30))).toBe(code)
      expect(matchTotpStep(key, code, seconds * 1000)).toBe(Math.floor(seconds / 30))
      expect(matchTotpStep(key, code, seconds * 1000 + 90_000)).toBeUndefined()
    }
  })

  it('accepts the adjacent code windows and ignores spaces, including at the start of the clock', () => {
    const key = base32Encode(Buffer.from('12345678901234567890'))
    for (const now of [0, 30_000, 60_000]) expect(matchTotpStep(key, '287 082', now)).toBe(1)
    expect(matchTotpStep(key, '287082', 90_000)).toBeUndefined()
    expect(matchTotpStep(key, '28708', 30_000)).toBeUndefined()
  })

  it('keeps the QR code small enough for a terminal with 24 rows', () => {
    const rows = qrText(totpUri(base32Encode(Buffer.alloc(20, 7)), 'owner')).split('\n')
    expect(rows.length).toBeLessThanOrEqual(21)
  })

  it('draws a QR code with the right size and markers', () => {
    // The drawing was read back with OpenCV for every version from 1 to 10. This guards it against changes.
    const dark = encodeQr('otpauth://totp/Nyx:owner?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Nyx')
    expect(dark).toHaveLength(37)
    expect(createHash('sha256').update(JSON.stringify(dark)).digest('hex').slice(0, 16)).toBe('b32d2e5cfccc0131')
  })
})

describe('@nyx-os/auth', () => {
  let folder: string
  let kernel: NyxKernel
  let http: NyxHttpServer
  let auth: NyxAuthService
  let clock: number
  let events: SignInEvent[]
  let secret: string

  async function boot(trustProxy = false): Promise<void> {
    kernel = new NyxKernel()
    http = new NyxHttpServer({ host: '127.0.0.1', port: 0, authToken: 'startup-token-from-the-log', trustProxy })
    kernel.provide('http', http)
    kernel.provide('vault', new CredentialsVault({ homeDir: folder, env: {} }))
    auth = await kernel.mount(new NyxAuthService({ dbPath: join(folder, 'state', 'auth.sqlite'), scryptCost: 1024, now: () => clock }))
    kernel.on<SignInEvent>('auth:event', (event) => { events.push(event) })
    http.register({ kind: 'exact', path: '/api/private', auth: 'required', handler: (req, res) => { writeJson(res, 200, { who: http.principalOf(req)?.name }) } })
    http.register({ kind: 'exact', method: 'GET', path: '/', auth: 'required', handler: (_req, res) => { writeJson(res, 200, {}) } })
    http.register({ kind: 'exact', path: '/api/stream', auth: 'required', handler: (_req, res) => { openSseStream(res).comment('open') } })
    await http.listen()
  }

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-auth-'))
    clock = Date.parse('2026-12-24T00:00:00Z')
    events = []
  })
  afterEach(async () => {
    await kernel.shutdown()
    await http.close()
    rmSync(folder, { recursive: true, force: true })
  })

  async function post(path: string, body: object, headers: Record<string, string> = {}): Promise<{ status: number, data: Record<string, unknown>, cookie: string, headers: Headers }> {
    const res = await fetch(`${http.baseUrl}/api/auth/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (Linux; Android 16) Chrome/140.0', ...headers },
      body: JSON.stringify(body),
    })
    return {
      status: res.status,
      data: await res.json() as Record<string, unknown>,
      cookie: (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '',
      headers: res.headers,
    }
  }
  const get = (path: string, headers: Record<string, string> = {}): Promise<Response> => fetch(`${http.baseUrl}${path}`, { headers, redirect: 'manual' })
  const newCode = (): string => {
    clock += 30_000
    return totpCode(secret, totpStep(clock))
  }

  /** The owner, as `nyx setup` makes them, and the first device that signs in. */
  async function setUp(): Promise<{ cookie: string, recoveryCodes: string[] }> {
    const offer = auth.beginLocalSetup()
    secret = offer.secret
    const recoveryCodes = await auth.completeLocalSetup({ draftId: offer.draftId, password: PASSWORD, code: newCode() })
    const { status, cookie } = await post('sign-in', { password: PASSWORD, code: newCode() })
    expect(status).toBe(200)
    events = []
    return { cookie, recoveryCodes }
  }

  it('only returns a draft key to the signed-in owner and never accepts a different envelope', async () => {
    await boot()
    const { cookie } = await setUp()
    const first = await post('outbox-key', {}, { cookie })
    expect(first.status).toBe(200)
    expect(first.headers.get('cache-control')).toContain('no-store')
    const { wrapped, key } = first.data
    expect(String(key)).toHaveLength(44)
    expect(String(wrapped)).not.toContain(key)
    expect((await post('outbox-key', { wrapped }, { cookie, origin: 'https://other.example' })).status).toBe(403)
    expect((await post('outbox-key', { wrapped: 'obsolete' }, { cookie })).status).toBe(409)
    await post('sign-out', {}, { cookie })
    expect((await post('outbox-key', { wrapped }, { cookie })).status).toBe(401)
    const next = await post('sign-in', { password: PASSWORD, code: newCode() })
    expect((await post('outbox-key', { wrapped }, { cookie: next.cookie })).data.key).toBe(key)
    expect((await post('outbox-key', {}, { cookie: next.cookie })).data.key).not.toBe(key)
  })

  it('makes nobody the owner over the web, and shows a visitor where it is done', async () => {
    await boot()
    const visit = await get('/', { accept: 'text/html' })
    expect(visit.headers.get('location')).toBe('/sign-in?next=%2F')
    const page = await (await get('/sign-in')).text()
    expect(page).toContain('nyx setup')
    expect(page).not.toContain('<form')
    expect((await post('sign-in', { password: PASSWORD, code: '123456' })).status).toBe(409)
    for (const path of ['/setup', '/api/auth/setup/start', '/api/auth/setup/finish']) expect((await fetch(`${http.baseUrl}${path}`, { method: path === '/setup' ? 'GET' : 'POST', body: path === '/setup' ? null : '{}' })).status).toBe(404)
  })

  it('takes the key of the program that started her only until there is an owner', async () => {
    await boot()
    const token = 'startup-token-from-the-log'
    expect((await get('/api/private', { authorization: `Bearer ${token}` })).status).toBe(200)
    expect((await get('/api/private', { authorization: 'Bearer guess' })).status).toBe(401)
    const { cookie } = await setUp()
    expect(await (await get('/api/private', { cookie })).json()).toEqual({ who: 'Chrome on Android' })
    expect((await get('/api/private', { authorization: `Bearer ${token}` })).status).toBe(401)
    expect((await get('/api/private', { cookie: `nyx_session=${token}` })).status).toBe(401)
    expect((await get(`/api/private?token=${token}`)).status).toBe(401)
    expect(() => auth.beginLocalSetup()).toThrow('set up already')
  })

  it('refuses a weak password and a wrong first code', async () => {
    await boot()
    const offer = auth.beginLocalSetup()
    const finish = (password: string, code: string): Promise<string[]> => auth.completeLocalSetup({ draftId: offer.draftId, password, code })
    const good = totpCode(offer.secret, totpStep(clock))
    for (const weak of ['short', 'aaaaaaaaaaaaaaaa', 'password2026!']) await expect(finish(weak, good)).rejects.toMatchObject({ code: 'weak_password' })
    await expect(finish(PASSWORD, '000000')).rejects.toMatchObject({ code: 'wrong_code' })
    clock += 21 * 60_000
    await expect(finish(PASSWORD, totpCode(offer.secret, totpStep(clock)))).rejects.toMatchObject({ code: 'expired' })
    expect(auth.isSetUp).toBe(false)
  })

  it('needs both the password and a fresh code, and never says which was wrong', async () => {
    await boot()
    const { cookie } = await setUp()
    const usedCode = totpCode(secret, totpStep(clock))
    const code = newCode()
    const answers = [
      await post('sign-in', { password: 'not the password', code }),
      await post('sign-in', { password: PASSWORD, code: '000000' }),
      // Used for the sign-in before, and still inside the allowed time.
      await post('sign-in', { password: PASSWORD, code: usedCode }),
      await post('sign-in', { password: PASSWORD, code: '' }),
      await post('sign-in', {}),
    ]
    expect(new Set(answers.map(answer => `${answer.status} ${String(answer.data.message)}`)).size).toBe(1)
    expect(answers[0]?.status).toBe(401)
    expect(events.map(event => event.kind)).toEqual(['wrong-code', 'wrong-code', 'wrong-code'])

    // The wrong password above did not use up the code.
    const signedIn = await post('sign-in', { password: PASSWORD, code })
    expect(signedIn.status).toBe(200)
    expect(signedIn.cookie).not.toBe(cookie)
    expect((await post('sign-in', { password: PASSWORD, code })).status).toBe(401)
    expect(auth.listDevices()).toHaveLength(2)
  })

  it('lets two sign-ins at once use a code only once', async () => {
    await boot(true)
    await setUp()
    const code = newCode()
    const both = await Promise.all([1, 2].map(n => post('sign-in', { password: PASSWORD, code }, { 'x-forwarded-for': `192.0.2.${n}` })))
    expect(both.map(answer => answer.status).sort()).toEqual([200, 401])
  })

  it('reserves at most one password check per network and releases the slot after each check', async () => {
    await boot(true)
    await setUp()
    const check = (ip: string, code: string) => {
      const req = new IncomingMessage(new Socket())
      req.headers['x-forwarded-for'] = ip
      return auth.confirmOwner(req, PASSWORD, code)
    }
    const pending = check('2001:db8::1', newCode())
    await expect(check('2001:0DB8:0:0:1::2', 'invalid')).rejects.toMatchObject({ code: 'busy', status: 429 })
    await pending
    await expect(check('2001:db8::2', 'invalid')).rejects.toMatchObject({ code: 'no_match' })
    await check('2001:db8::1', newCode())
  })

  it('limits a compressed IPv6 /64 together and maps IPv4 spellings back to the same address', async () => {
    await boot(true)
    await setUp()
    const attempt = (ip: string) => post('sign-in', { password: 'incorrect' }, { 'x-forwarded-for': ip })
    for (const [first, same, different] of [
      ['2001:db8::1', '2001:0DB8:0000:0000:1:2:3:4', '2001:db8:0:1::1'],
      ['2001::1:2:3:4:5:6', '2001:0:1:2::2', '2001:0:1:3::1'],
      ['192.0.2.1', '::ffff:c000:201', '::ffff:192.0.2.2'],
    ] as const) {
      for (let i = 0; i < 10; i += 1) expect((await attempt(first)).status).toBe(401)
      expect((await attempt(same)).status).toBe(429)
      expect((await attempt(different)).status).toBe(401)
    }
  })

  it('accepts a recovery code once', async () => {
    await boot()
    const { recoveryCodes } = await setUp()
    expect(recoveryCodes).toHaveLength(10)
    const code = recoveryCodes[0]?.toLowerCase().replaceAll('-', ' ') ?? ''
    expect((await post('sign-in', { password: 'wrong password', code })).status).toBe(401)
    expect((await post('sign-in', { password: PASSWORD, code })).data.recoveryCodesLeft).toBe(9)
    expect((await post('sign-in', { password: PASSWORD, code })).status).toBe(401)
  })

  it('slows guessing down per address, and limits wrong codes from everywhere', async () => {
    await boot(true)
    const { recoveryCodes } = await setUp()
    const from = (ip: string): Record<string, string> => ({ 'x-forwarded-for': `6.6.6.6, ${ip}` })
    for (let i = 0; i < 10; i += 1) expect((await post('sign-in', { password: 'guess', code: '1' }, from('1.1.1.1'))).status).toBe(401)
    const refused = await post('sign-in', { password: PASSWORD, code: newCode() }, from('1.1.1.1'))
    expect(refused.status).toBe(429)
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(60)
    // Somebody else's guesses don't lock the owner out.
    expect((await post('sign-in', { password: PASSWORD, code: newCode() }, from('2.2.2.2'))).status).toBe(200)

    for (let i = 0; i < 5; i += 1) await post('sign-in', { password: PASSWORD, code: '000000' }, from(`3.3.3.${i}`))
    expect((await post('sign-in', { password: PASSWORD, code: newCode() }, from('4.4.4.4'))).status).toBe(401)
    expect((await post('sign-in', { password: PASSWORD, code: recoveryCodes[1] ?? '' }, from('4.4.4.4'))).status).toBe(200)
  })

  it('keeps only hashes and an encrypted key', async () => {
    await boot()
    const { cookie, recoveryCodes } = await setUp()
    const stored = ['auth.sqlite', 'auth.sqlite-wal'].map(name => readFileSync(join(folder, 'state', name), 'latin1')).join('')
    for (const value of [PASSWORD, secret, cookie.split('=')[1] ?? '', recoveryCodes[0] ?? '', recoveryCodes[0]?.replaceAll('-', '') ?? '']) {
      expect(value.length).toBeGreaterThan(9)
      expect(stored).not.toContain(value)
    }
  })

  it('cuts a removed device off at once, and leaves the others alone', async () => {
    await boot()
    const phone = await setUp()
    const laptop = await post('sign-in', { password: PASSWORD, code: newCode(), deviceName: 'Laptop\u202e' })
    const streams = await Promise.all([phone.cookie, laptop.cookie].map(cookie => get('/api/stream', { cookie })))
    const list = await (await get('/api/auth/devices', { cookie: laptop.cookie })).json() as { currentId: string, devices: { id: string, name: string }[] }
    expect(list.devices.map(device => device.name).sort()).toEqual(['Chrome on Android', 'Laptop'])
    expect(JSON.stringify(list)).not.toContain(laptop.cookie.split('=')[1])

    expect((await post('devices/remove', { id: list.currentId }, { cookie: laptop.cookie })).status).toBe(400)
    const phoneId = list.devices.find(device => device.id !== list.currentId)?.id
    expect((await post('devices/remove', { id: phoneId }, { cookie: laptop.cookie })).status).toBe(200)
    await expect(streams[0]?.text()).rejects.toThrow()
    expect((await get('/api/private', { cookie: phone.cookie })).status).toBe(401)
    expect((await get('/api/private', { cookie: laptop.cookie })).status).toBe(200)

    expect((await post('sign-out', {}, { cookie: laptop.cookie })).status).toBe(200)
    await expect(streams[1]?.text()).rejects.toThrow()
    expect((await get('/api/private', { cookie: laptop.cookie })).status).toBe(401)
  })

  it('signs a device out after 90 days without use', async () => {
    await boot()
    const { cookie } = await setUp()
    clock += 89 * 86_400_000
    expect((await get('/api/private', { cookie })).status).toBe(200)
    const [current] = auth.listDevices()
    expect(auth.isCurrent(current!)).toBe(true)
    const visit = await get('/sign-in', { cookie })
    expect(visit.headers.get('location')).toBe('/')
    expect(visit.headers.get('cache-control')).toBe('no-store')
    expect(visit.headers.get('referrer-policy')).toBe('no-referrer')
    expect(visit.headers.get('x-content-type-options')).toBe('nosniff')
    clock += 91 * 86_400_000
    // Even without a subsequent request, a long-lived stream and push must see the expiry.
    expect(auth.isCurrent(current!)).toBe(false)
    expect(auth.listDevices()).toEqual([])
    expect((await get('/api/private', { cookie })).status).toBe(401)
  })

  it('asks for the password and a code again before a change to the sign-in', async () => {
    await boot()
    const { cookie, recoveryCodes } = await setUp()
    const other = await post('sign-in', { password: PASSWORD, code: newCode() })
    const change = (password: string, code: string): ReturnType<typeof post> => post('password', { password, code, newPassword: 'another long password' }, { cookie })
    expect((await change('wrong', newCode())).status).toBe(401)
    expect((await change(PASSWORD, newCode())).data).toEqual({ ok: true, otherDevicesRemoved: 1 })
    expect((await get('/api/private', { cookie: other.cookie })).status).toBe(401)
    expect((await get('/api/private', { cookie })).status).toBe(200)

    const beforeCodes = await post('sign-in', { password: 'another long password', code: newCode() })
    expect(beforeCodes.status).toBe(200)
    const fresh = await post('recovery-codes', { password: 'another long password', code: newCode() }, { cookie })
    expect(fresh.data.recoveryCodes).toHaveLength(10)
    expect((await get('/api/private', { cookie: beforeCodes.cookie })).status).toBe(401)
    const beforeTotp = await post('sign-in', { password: 'another long password', code: newCode() })
    expect(beforeTotp.status).toBe(200)
    expect((await post('sign-in', { password: 'another long password', code: recoveryCodes[2] ?? '' })).status).toBe(401)

    const offer = (await post('authenticator/start', { password: 'another long password', code: newCode() }, { cookie })).data as unknown as AuthenticatorOffer
    const oldSecret = secret
    secret = offer.secret
    expect((await post('authenticator/finish', { draftId: offer.draftId, code: newCode() }, { cookie })).status).toBe(200)
    expect((await get('/api/private', { cookie: beforeTotp.cookie })).status).toBe(401)
    clock += 30_000
    expect((await post('sign-in', { password: 'another long password', code: totpCode(oldSecret, totpStep(clock)) })).status).toBe(401)
    expect((await post('sign-in', { password: 'another long password', code: newCode() })).status).toBe(200)
  })

  it('refuses requests that another website sends', async () => {
    await boot()
    const { cookie } = await setUp()
    for (const headers of [
      { origin: 'https://evil.example' },
      { origin: 'null' },
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' },
      { referer: 'https://evil.example/page' },
      { origin: 'https://evil.example', authorization: 'Basic dGVzdDp0ZXN0' },
      { origin: 'https://evil.example', authorization: 'Bearer invalid-token' },
    ] as Record<string, string>[]) {
      expect((await fetch(`${http.baseUrl}/api/private`, { method: 'POST', headers: { cookie, ...headers } })).status, JSON.stringify(headers)).toBe(403)
      expect((await post('sign-in', { password: PASSWORD, code: newCode() }, headers)).status).toBe(403)
    }
    expect((await fetch(`${http.baseUrl}/api/private`, { method: 'POST', headers: { cookie, origin: http.baseUrl } })).status).toBe(200)
  })

  it('marks the cookie secure behind an HTTPS proxy', async () => {
    await boot(true)
    await setUp()
    const plain = await post('sign-in', { password: PASSWORD, code: newCode() })
    expect(plain.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Lax/)
    expect(plain.headers.get('set-cookie')).not.toContain('Secure')
    const secure = await post('sign-in', { password: PASSWORD, code: newCode() }, { 'x-forwarded-proto': 'https' })
    expect(secure.headers.get('set-cookie')).toContain('Secure')
    const out = await post('sign-out', {}, { cookie: secure.cookie, 'x-forwarded-proto': 'https' })
    expect(out.headers.get('clear-site-data')).toBe('"cache"')
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0; Secure')
    const plainOut = await post('sign-out', {}, { cookie: plain.cookie })
    expect(plainOut.headers.get('set-cookie')).toMatch(/Max-Age=0$/)
  })

  it('lets the owner back in from the command line, also while the server runs', async () => {
    await boot()
    const { cookie } = await setUp()
    // A second process on the same files, as `nyx auth reset` is.
    const other = new NyxKernel()
    other.provide('vault', new CredentialsVault({ homeDir: folder, env: {} }))
    const cli = await other.mount(new NyxAuthService({ dbPath: join(folder, 'state', 'auth.sqlite'), scryptCost: 1024, now: () => clock }))
    cli.reset()
    await other.shutdown()

    expect((await get('/api/private', { cookie })).status).toBe(401)
    await setUp()
    expect(auth.listDevices()).toHaveLength(1)
  })

  it('survives requests that are not well formed', async () => {
    await boot()
    await setUp()
    expect((await get('/api/private', { cookie: 'nyx_session=%E0%A4%A' })).status).toBe(401)
    const { connect } = await import('node:net')
    await new Promise<void>((resolve, reject) => {
      const socket = connect(http.port ?? 0, '127.0.0.1', () => { socket.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n') })
      socket.once('data', (data: Buffer) => { expect(data.toString()).toContain('400'); resolve() })
      socket.once('error', reject)
    })
    expect((await get('/sign-in')).status).toBe(200)
  })
})

import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CredentialsVault, NyxHttpServer, NyxKernel, writeJson } from '@nyx-os/kernel'
import { NyxAuthService, totpCode, totpStep } from '../src/index.ts'
import { downloadPage } from '../src/download.ts'

const domain = 'mine.example.test'
const origin = `https://${domain}`
const password = 'a few quiet words for midnight'

describe('claiming one new installation', () => {
  let root: string
  let homeDir: string
  let dbPath: string
  let claimDirectory: string
  let now: number
  let kernel: NyxKernel
  let http: NyxHttpServer
  let auth: NyxAuthService
  let terminal: NyxAuthService

  async function boot(firstInstall: boolean) {
    kernel = new NyxKernel()
    http = new NyxHttpServer({ host: '127.0.0.1', port: 0, trustProxy: true })
    kernel.provide('http', http)
    kernel.provide('vault', new CredentialsVault({ homeDir, env: {} }))
    const options = { dbPath, claimDirectory, publicOrigin: () => origin, now: () => now, scryptCost: 1024 }
    auth = await kernel.mount(new NyxAuthService({ ...options, firstInstall, releaseFile: join(root, '.release'), releaseVersion: '5.0.0' }))
    terminal = new NyxAuthService(options)
    terminal.start(new NyxKernel())
    http.register({ kind: 'exact', path: '/', method: 'GET', auth: 'required', handler: (_req, res) => writeJson(res, 200, { signedIn: true }) })
    await http.listen()
  }
  async function close() {
    terminal.stop()
    await kernel.shutdown()
    await http.close()
  }
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'nyx-first-'))
    homeDir = join(root, 'home')
    dbPath = join(homeDir, 'state', 'auth.sqlite')
    claimDirectory = join(root, 'tmpfs')
    mkdirSync(claimDirectory, { mode: 0o700 })
    now = Date.parse('2026-12-01T12:00Z')
    await boot(true)
  })
  afterEach(async () => {
    await close()
    rmSync(root, { recursive: true, force: true })
  })

  /** Only a loopback server. Supply the public headers as Caddy would. */
  const call = (path: string, body?: object, extra: Record<string, string> = {}) =>
    new Promise<{ status: number, text: string, data: any, cookie: string, cache?: string, site: string }>((resolve, reject) => {
      const req = request(http.baseUrl + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { host: domain, 'x-forwarded-proto': 'https', origin, 'content-type': 'application/json', accept: 'text/html', ...extra },
      }, res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { text += String(chunk) })
        res.on('end', () => resolve({
          status: res.statusCode ?? 0, text, data: text.startsWith('{') ? JSON.parse(text) : {},
          cookie: res.headers['set-cookie']?.[0] ?? '', cache: res.headers['cache-control'] ?? '',
          site: String(res.headers['x-nyx-setup-site'] ?? ''),
        }))
      })
      req.on('error', reject)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
  const mint = () => {
    const link = terminal.firstLink()
    expect(link).toMatch(/^https:\/\/mine\.example\.test\/#claim=[\w-]{43}$/)
    return link?.split('=')[1] ?? ''
  }
  const start = (token: string, extra?: Record<string, string>) => call('/api/auth/claim/start', { token }, extra)
  const finish = (token: string, offer: any, changes = {}) => call('/api/auth/claim/finish', {
    token, draftId: offer.draftId, password, code: totpCode(offer.secret, totpStep(now)), ...changes,
  })

  it('mints only locally and keeps the link out of public pages, stored files and the address bar', async () => {
    const token = mint()
    for (const path of ['/', '/sign-in', '/download', '/api/auth/claim/start', '/api/auth/claim/finish']) {
      const response = await call(path)
      expect(response.text).not.toContain(token)
      expect(response.cache).toBe('no-store')
      expect(response.cookie).toBe('')
    }
    const page = await call('/sign-in')
    expect(page.site).toMatch(/^[0-9a-f]{32}$/)
    expect((await call('/sign-in', undefined, { host: '127.0.0.1:3080', 'x-forwarded-proto': 'http' })).site).toBe(page.site)
    expect(page.text).toContain('history.replaceState')
    expect(page.text.indexOf('history.replaceState')).toBeLessThan(page.text.indexOf('rel="icon"'))
    expect(page.text).toContain('Paste the private link')
    expect((await call('/download')).text).not.toMatch(/claim\/start|#claim=/)
    // Browsers preserve the fragment when the protected root redirects to the sign-in page.
    const head = page.text.match(/<script nonce="[^"]+">([^<]+)<\/script>/)?.[1]
    const location = { origin, hash: `#claim=${token}`, pathname: '/sign-in', href: `${origin}/sign-in?next=%2F#claim=${token}` }
    const history = { replaceState: (_state: unknown, _title: string, path: string) => { location.href = origin + path; location.hash = '' } }
    expect(runInNewContext(`${head};firstLink`, { history, location })).toBe(`${origin}/#claim=${token}`)
    expect(location.href).toBe(`${origin}/sign-in`)
    expect((await start('')).status).toBe(403)
    for (const extra of [{ origin: '' }, { origin: 'https://other.test' }, { host: 'other.test' }, { 'sec-fetch-site': 'cross-site' }, { 'x-forwarded-proto': 'http' }, { 'content-type': 'text/plain' }]) {
      expect((await start(token, extra)).status).toBe(403)
    }
    expect((await start(token)).status).toBe(200)
    expect(auth.isSetUp).toBe(false)
    for (const dir of [join(homeDir, 'state'), claimDirectory]) {
      for (const name of readdirSync(dir)) expect(readFileSync(join(dir, name)).includes(token)).toBe(false)
    }
  })

  it('allows two devices to prepare, then signs in exactly one with a password, fresh code and recovery kit', async () => {
    const token = mint()
    const [first, second] = await Promise.all([start(token), start(token)])
    expect(first.data.secret).not.toEqual(second.data.secret)
    expect((await finish(token, first.data, { password: 'short' })).data.error).toBe('weak_password')
    expect((await finish(token, first.data, { code: 'invalid' })).data.error).toBe('wrong_code')
    expect(readdirSync(claimDirectory)).toContain('current')
    const responses = await Promise.all([finish(token, first.data), finish(token, second.data)])
    const won = responses.filter(result => result.status === 200)
    expect(won).toHaveLength(1)
    expect(readdirSync(claimDirectory)).not.toContain('current')
    expect(won[0]?.data.recoveryCodes).toHaveLength(10)
    expect(won[0]?.cookie).toMatch(/HttpOnly; SameSite=Lax;.*; Secure/)
    expect((await call('/', undefined, { cookie: won[0]?.cookie.split(';')[0] ?? '' })).data.signedIn).toBe(true)
    expect(auth.listDevices()).toHaveLength(1)
    expect((await finish(token, first.data)).status).toBe(403)
    expect((await start(token)).status).toBe(403)
    expect(terminal.firstLink()).toBeUndefined()
    expect((await call('/sign-in')).text).not.toContain('claim/start')
    expect((await call('/sign-in')).site).toBe('')
    expect((await call('/api/auth/sign-in', { password, code: won[0]?.data.recoveryCodes[0] })).status).toBe(200)
    terminal.reset()
    expect(terminal.firstLink()).toBeUndefined()
    expect((await start(token)).status).toBe(403)
    await close()
    await boot(true)
    expect(terminal.firstLink()).toBeUndefined()
    expect(auth.beginLocalSetup().secret).toBeTruthy()
  })

  it('rejects stale, revoked, expired and transplanted claims, even after the draft was shown', async () => {
    const old = mint()
    const offer = (await start(old)).data
    const token = mint()
    expect((await finish(old, offer)).status).toBe(403)
    expect((await finish(token, offer)).status).toBe(409)
    const second = (await start(token)).data
    terminal.revokeFirstLink()
    expect((await finish(token, second)).status).toBe(403)
    const last = mint()
    now += 21_000
    const third = (await start(last)).data
    expect(third.expiresInMs).toBe(579_000)
    now += third.expiresInMs
    expect((await finish(last, third)).status).toBe(403)
    const another = mint()
    await close()
    claimDirectory = join(root, 'new-tmpfs')
    mkdirSync(claimDirectory)
    await boot(false)
    expect((await start(another)).status).toBe(403)
    terminal.closeFirstInstall()
    expect(terminal.firstLink()).toBeUndefined()
  })

  it('limits anonymous guesses without spending a valid link', async () => {
    const token = mint()
    for (let i = 0; i < 10; i += 1) expect((await start('invalid')).status).toBe(403)
    expect((await start('invalid')).status).toBe(429)
    expect((await start(token, { 'x-forwarded-for': '192.0.2.6' })).status).toBe(200)
  })

  it('shares the first sign-in limit across one IPv6 /64', async () => {
    const token = mint()
    const from = (ip: string) => ({ 'x-forwarded-for': ip })
    for (let i = 0; i < 10; i += 1) expect((await start('invalid', from('2001:db8::1'))).status).toBe(403)
    expect((await start(token, from('2001:0db8:0:0::2'))).status).toBe(429)
    expect((await start(token, from('2001:db8:0:1::1'))).status).toBe(200)
  })

  it('serves the QR destination with the exact testing tag and the 5.0.0 client filenames', async () => {
    const token = mint()
    const repo = 'https://github.com/establishmyass/nyx-sovereign-os/releases'
    const apk = 'nyx-android.apk'
    const appImage = 'nyx-desktop-5.0.0-linux-amd64.AppImage'
    const a = 'a'.repeat(64), b = 'b'.repeat(64)
    for (const tag of ['5.0-dev-testing', 'v5.0.0']) {
      writeFileSync(join(root, '.release'), `${tag}\n${a}  ${apk}\n${b}  ${appImage}\n`)
      for (const [agent, platform, file, sum] of [
        ['Linux Android', 'Android', apk, a], ['Linux', 'Linux', appImage, b],
      ] as const) {
        const page = await call('/download', undefined, { 'user-agent': agent })
        expect(page).toMatchObject({ status: 200, cookie: '', cache: 'no-store' })
        expect(page.text).not.toContain(token)
        const primary = page.text.split('<details>')[0]!
        expect(primary).toContain(`<h2>${platform} · ${tag}</h2>`)
        expect(primary).toContain(`data-checksum="${sum}"`)
        expect(primary).toContain(`href="${repo}/download/${tag}/${file}"`)
        expect(primary).toContain(`SHA-256 ${sum}`)
        expect(page.text).toContain(`href="${repo}/download/${tag}/SHA256SUMS.txt"`)
        expect(page.text).toContain(`href="${repo}/tag/${tag}"`)
      }
    }
  })

  it('rejects near-match testing tags, mismatched versions and ambiguous testing downloads', () => {
    const file = join(root, '.release')
    const sum = 'a'.repeat(64)
    const apk = `${sum}  nyx-android.apk\n`
    const tag = '5.0-dev-testing'
    for (const wrong of ['v' + tag, '5.0.0-dev-testing', tag + '-2', tag + '/../v5.0.0', tag + '"><script>']) {
      writeFileSync(file, wrong + '\n' + apk)
      expect(downloadPage('Android', file, '5.0.0').html).not.toMatch(/\/releases\/(download|tag)\//)
    }
    writeFileSync(file, tag + '\n' + apk)
    expect(downloadPage('Android', file, '5.0.1').html).not.toContain('/releases/download/')
    expect(downloadPage('Android', file, tag).html).not.toContain('/releases/download/')
    for (const invalid of [apk + apk, 'abc  nyx-android.apk', `${sum}  nyx-desktop-5.0.1-linux-amd64.AppImage`,
      `${sum}  nyx-desktop-${tag}-linux-amd64.AppImage`, `${sum}  nyx-desktop-5.0.0-linux-amd64.AppImage.exe`]) {
      writeFileSync(file, tag + '\n' + invalid)
      expect(downloadPage('Linux', file, '5.0.0').html).not.toContain('/releases/download/')
    }
  })

  it('lists only official filenames with their release digest and offers the web app on missing platforms', () => {
    const file = join(root, '.release')
    expect(downloadPage('Android', file).html).toContain('Use the web app')
    const sum = 'a'.repeat(64)
    writeFileSync(file, `v4.2.0\n${sum}  nyx-android.apk\n${sum}  nyx-desktop-4.2.0-windows-x64.zip\n${sum}  nyx-desktop-4.2.0-linux-amd64.AppImage\n${sum}  nyx-desktop-4.2.0-linux-amd64.AppImage.exe\n${sum}  <untrusted>.apk\n`)
    const { html: page, csp } = downloadPage('Android', file)
    expect(csp).toContain("connect-src 'none'; form-action 'none'")
    expect(page.match(/<input type="file" hidden>/g)).toHaveLength(3)
    expect(page).toContain(`data-checksum="${sum}"`)
    expect(page).toContain('github.com/establishmyass/nyx-sovereign-os/releases/download/v4.2.0/nyx-android.apk')
    expect(page).toContain('/releases/download/v4.2.0/SHA256SUMS.txt')
    expect(page).toContain(sum)
    expect(downloadPage('Android', file, '4.2.0').html).toContain('/releases/download/')
    expect(downloadPage('Android', file, '4.2.1').html).not.toContain('/releases/download/')
    expect(downloadPage('Android', file, '4.2.1').html).not.toContain('<input type="file"')
    const linux = downloadPage('Linux', file).html
    expect(linux).toContain('/releases/download/v4.2.0/nyx-desktop-4.2.0-linux-amd64.AppImage"')
    expect(linux).not.toContain('AppImage.exe')
    expect(page).not.toContain('<untrusted>')
    expect(downloadPage('iPhone', file).html).toContain('Add to Home Screen')
    expect(downloadPage('Windows', file).html).toContain('no publisher signature')
    writeFileSync(file, `v4.2.0\n${sum}  nyx-desktop-4.1.0-linux-amd64.AppImage\n`)
    expect(downloadPage('Linux', file).html).not.toContain('/releases/download/')
    writeFileSync(file, `v4.2.0\n${sum}  nyx-android.apk\n${'b'.repeat(64)}  nyx-android.apk\n`)
    expect(downloadPage('Android', file).html).not.toContain('/releases/download/')
    writeFileSync(file, `v4.2.0"><script>\n${sum}  nyx-android.apk\n`)
    expect(downloadPage('Android', file).html).not.toContain('/releases/download/')
    writeFileSync(file, `v4.2.0\nabc  nyx-android.apk\n${sum}  nyx-android-debug.apk\n`)
    expect(downloadPage('Android', file).html).not.toContain('/releases/download/')
  })
})

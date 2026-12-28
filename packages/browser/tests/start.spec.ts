import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { chromiumStart } from '../src/door/start.ts'

const policies = JSON.parse(readFileSync(new URL('../../../deploy/vps/browser/policies.json', import.meta.url), 'utf8')) as Record<string, unknown>

it('starts an honest Chromium that says the same everywhere', () => {
  const { args, env } = chromiumStart('/data/browser-profile', {})
  expect(args).toEqual(expect.arrayContaining(['--user-data-dir=/data/browser-profile', '--remote-debugging-pipe', '--disable-blink-features=AutomationControlled', '--window-size=1280,900']))
  // Nothing that claims another browser, and nothing that opens a port or a wall.
  expect(args.filter(arg => /user-agent|proxy-server|debugging-port|no-sandbox|disable-web-security|--lang/.test(arg))).toEqual([])
  expect(env).toEqual({})
})

it('takes the language and the time zone where Chromium really reads them, and leaves out what is none', () => {
  expect(chromiumStart('/p', { NYX_BROWSER_LOCALE: 'de-de', NYX_BROWSER_TIMEZONE: 'Europe/Berlin', BROWSER_SIZE: '1600x900' })).toMatchObject({ args: expect.arrayContaining(['--window-size=1600,900']), env: { LANGUAGE: 'de_DE', LANG: 'de_DE.UTF-8', TZ: 'Europe/Berlin' } })
  expect(chromiumStart('/p', { NYX_BROWSER_LOCALE: 'fr' }).env).toEqual({ LANGUAGE: 'fr', LANG: 'fr.UTF-8' })
  expect(chromiumStart('/p', { NYX_BROWSER_LOCALE: '../x', BROWSER_SIZE: 'big' })).toMatchObject({ args: expect.arrayContaining(['--window-size=1280,900']), env: {} })
})

it('shows a page nothing of the server\'s address past a proxy', () => {
  const { args } = chromiumStart('/p', { NYX_BROWSER_PROXY: 'socks5://10.0.0.2:1080' })
  expect(args).toEqual(expect.arrayContaining(['--proxy-server=socks5://10.0.0.2:1080', '--webrtc-ip-handling-policy=disable_non_proxied_udp']))
  // The policy file counts more than the flag.
  expect(policies).toMatchObject({ WebRtcIPHandling: 'disable_non_proxied_udp' })
})

it('pins each route to a port on the existing private router and rejects credentials or fallback lists', () => {
  const env = { NYX_EGRESS: 'http://door-browser:3128', NYX_BROWSER_PROXY: 'socks5://other:1080' }
  expect(chromiumStart('/main', env).args).toContain('--proxy-server=http://door-browser:3128')
  for (const port of [18100, 18999]) {
    const flags = chromiumStart('/bot', env, port).args
    expect(flags.filter(arg => arg.startsWith('--proxy-server='))).toEqual([`--proxy-server=http://door-browser:${port}`])
    expect(flags).toContain('--proxy-bypass-list=<-loopback>')
    expect(flags).toContain('--disable-quic')
  }
  expect(() => chromiumStart('/bot', {}, 18100)).toThrow('private router')
  for (const port of [18099, 19000, -1, 18100.1, NaN]) expect(() => chromiumStart('/bot', env, port)).toThrow('Invalid browser route')
  for (const proxy of ['http://user:secret@private:3128', 'http://private:3128,direct://', 'http://private:99999', 'http://private:0']) {
    for (const key of ['NYX_EGRESS', 'NYX_BROWSER_PROXY']) expect(() => chromiumStart('/bot', { [key]: proxy })).toThrow('Invalid browser proxy')
  }
})

it('keeps Chromium from asking Google by itself, where that keeps nobody safe', () => {
  // Tried with Chromium 159 behind a proxy that writes down where it wants to go. Without these it asks for the search page, a dictionary and the time.
  expect(policies).toMatchObject({ DefaultSearchProviderEnabled: false, SpellcheckEnabled: false, BrowserNetworkTimeQueriesEnabled: false, MetricsReportingEnabled: false, SyncDisabled: true, AutofillAddressEnabled: false, AutofillCreditCardEnabled: false })
})

/**
 * How her Chromium starts in its container. It says what it is: a Chromium on Linux. A made-up identity contradicts itself
 * somewhere, in a worker or in a frame, and that stands out more than an honest one. What the owner may choose is the
 * language, the time zone and the way out, and Chromium itself then says the same everywhere.
 * @module @nyx-os/browser/door/start
 */

export interface ChromiumStart {
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

export const screenSize = (env: NodeJS.ProcessEnv): string => /^\d{3,4}x\d{3,4}$/.test(env.BROWSER_SIZE ?? '') ? env.BROWSER_SIZE ?? '' : '1280x900'

/** Only the app can name a profile. Empty or malformed identifiers must never select the main one. */
export function profileId(value: string | undefined): string {
  if (value === undefined) return ''
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('Invalid browser profile.')
  return value
}

export function fileRoot(profile?: string, data = '/data'): string {
  return profile === undefined ? `${data}/files` : `${data}/files/bots/${profileId(profile)}`
}

/** A Bot can select a port on the private router, never a different host or an arbitrary proxy string. */
export function checkedPort(port: number): number {
  if (port !== 0 && (!Number.isInteger(port) || port < 18100 || port > 18999)) throw new Error('Invalid browser route.')
  return port
}

function proxyServer(env: NodeJS.ProcessEnv, port: number): string {
  const routed = Boolean(env.NYX_EGRESS)
  if (checkedPort(port) !== 0 && !routed) throw new Error('The browser needs the private router for this route.')
  const raw = routed ? env.NYX_EGRESS : env.NYX_BROWSER_PROXY
  if (raw === undefined || raw === '') return ''
  // Never place credentials, bypass lists or a second proxy on the command line, or echo invalid input.
  const invalid = new Error('Invalid browser proxy. Configure proxy credentials in the router.')
  if (!/^(?:https?|socks[45]?):\/\/(?:[a-z0-9.-]+|\[[\da-f:]+\]):\d{1,5}\/?$/i.test(raw) || !URL.canParse(raw)) throw invalid
  const url = new URL(raw)
  if (url.port === '0' || (routed && url.protocol !== 'http:')) throw invalid
  if (port !== 0) url.port = String(port)
  return url.protocol + '//' + url.host
}

export function chromiumStart(profile: string, env: NodeJS.ProcessEnv, port = 0): ChromiumStart {
  const proxy = proxyServer(env, port)
  const timeZone = env.NYX_BROWSER_TIMEZONE?.trim() ?? ''
  const [, language, region] = /^([a-z]{2,3})(?:[-_]([a-z]{2}))?$/i.exec(env.NYX_BROWSER_LOCALE?.trim() ?? '') ?? []
  const locale = language === undefined ? '' : `${language.toLowerCase()}${region === undefined ? '' : `_${region.toUpperCase()}`}`
  return {
    args: [
      ...(env.NYX_BROWSER_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
      `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage', '--disable-gpu',
      '--hide-crash-restore-bubble', '--disable-session-crashed-bubble', '--password-store=basic', '--disable-features=Translate,MediaRouter',
      // The line that she uses it by would make it say that a program drives it, also while the owner has it in hand.
      '--disable-blink-features=AutomationControlled',
      // Each chat has a window of its own, and one behind another still has to draw.
      '--disable-backgrounding-occluded-windows',
      // A page could learn the server's own address over WebRTC, past the proxy. The policy file says the same.
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      ...(proxy === '' ? [] : [`--proxy-server=${proxy}`, '--proxy-bypass-list=<-loopback>', '--disable-quic']),
      `--window-size=${screenSize(env).replace('x', ',')}`, '--window-position=0,0', 'about:blank',
    ],
    // On Linux Chromium takes its language from here and leaves --lang out.
    env: { ...(locale === '' ? {} : { LANGUAGE: locale, LANG: `${locale}.UTF-8` }), ...(timeZone === '' ? {} : { TZ: timeZone }) },
  }
}

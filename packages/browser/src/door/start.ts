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

export function chromiumStart(profile: string, env: NodeJS.ProcessEnv): ChromiumStart {
  const [proxy = '', timeZone = ''] = [env.NYX_BROWSER_PROXY, env.NYX_BROWSER_TIMEZONE].map(value => value?.trim())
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
      ...(proxy === '' ? [] : [`--proxy-server=${proxy}`]),
      `--window-size=${screenSize(env).replace('x', ',')}`, '--window-position=0,0', 'about:blank',
    ],
    // On Linux Chromium takes its language from here and leaves --lang out.
    env: { ...(locale === '' ? {} : { LANGUAGE: locale, LANG: `${locale}.UTF-8` }), ...(timeZone === '' ? {} : { TZ: timeZone }) },
  }
}

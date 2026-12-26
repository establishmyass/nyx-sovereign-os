import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  EgoTaskSpaceManager,
  StealthDomainRouter,
  applyStealthToSession,
  bezierMousePath,
  buildStealthChromiumArgs,
  createStealthProfile,
  detectBotChallenge,
  humanClickDwellMs,
  humanKeyDelayMs,
  resolveBrowserBinary,
} from '../src/index.ts'

describe('frontier anti-detect & fingerprint engine', () => {
  it('generates deterministic, coherent desktop identities with zero HeadlessChrome leaks', () => {
    const a = createStealthProfile({ seed: 'account-shop-1', platform: 'macos', locale: 'zh-CN', timezoneId: 'Asia/Shanghai' })
    const b = createStealthProfile({ seed: 'account-shop-1', platform: 'macos', locale: 'zh-CN', timezoneId: 'Asia/Shanghai' })
    const c = createStealthProfile({ seed: 'account-shop-2', platform: 'windows' })

    expect(a).toEqual(b)
    expect(a.userAgent).not.toContain('HeadlessChrome')
    expect(a.userAgent).toContain('Macintosh')
    expect(a.userAgentMetadata.platform).toBe('macOS')
    expect(a.userAgentMetadata.architecture).toBe('arm')
    expect(a.acceptLanguage).toBe('zh-CN,zh;q=0.9,en;q=0.7')
    expect(a.webrtcPolicy).toBe('disable_non_proxied_udp')

    expect(c.userAgent).toContain('Windows NT')
    expect(c.userAgentMetadata.platform).toBe('Windows')
    expect(c.userAgentMetadata.architecture).toBe('x86')
  })

  it('builds leak-hardened Chromium launch flags and supports pluggable binaries', () => {
    expect(resolveBrowserBinary({})).toBe('chromium')
    expect(resolveBrowserBinary({ NYX_BROWSER_BINARY: '/opt/cloakbrowser/chrome' })).toBe('/opt/cloakbrowser/chrome')

    const args = buildStealthChromiumArgs({
      profileDir: '/data/browser-profile',
      windowSize: '1440x900',
      proxyServer: 'socks5://127.0.0.1:1080',
      locale: 'en-US',
    })
    expect(args).toContain('--disable-blink-features=AutomationControlled')
    expect(args).toContain('--webrtc-ip-handling-policy=disable_non_proxied_udp')
    expect(args).toContain('--enforce-webrtc-ip-permission-check')
    expect(args).toContain('--proxy-server=socks5://127.0.0.1:1080')
    expect(args).toContain('--lang=en-US')
    expect(args).toContain('--window-size=1440,900')
    expect(args).not.toContain('--no-sandbox')
  })

  it('applies protocol-level CDP emulation without calling Runtime.enable', async () => {
    const calls: { method: string; params: Record<string, unknown>; session: string }[] = []
    const profile = createStealthProfile({ seed: 'cdp-test', platform: 'linux', timezoneId: 'Europe/Berlin', locale: 'de-DE' })

    await applyStealthToSession(async (method, params, session) => {
      calls.push({ method, params, session })
      return {}
    }, 'session-1', profile)

    const methods = calls.map(c => c.method)
    expect(methods).toEqual([
      'Emulation.setUserAgentOverride',
      'Emulation.setTimezoneOverride',
      'Emulation.setLocaleOverride',
    ])
    expect(methods).not.toContain('Runtime.enable')
    expect(calls[0]!.params.userAgent).toBe(profile.userAgent)
    expect(calls[1]!.params.timezoneId).toBe('Europe/Berlin')
    expect(calls[2]!.params.locale).toBe('de-DE')
  })

  it('produces curved cubic Bézier mouse trajectories and realistic human timing', () => {
    const path = bezierMousePath({ x: 10, y: 20 }, { x: 410, y: 220 }, { steps: 12, seed: 42 })
    expect(path).toHaveLength(12)
    expect(path[path.length - 1]).toEqual({ x: 410, y: 220 })

    // Verify curve deviates from a pure straight line
    const mid = path[5]!
    const linearY = 20 + ((mid.x - 10) / 400) * 200
    expect(Math.abs(mid.y - linearY)).toBeGreaterThan(2)

    expect(humanClickDwellMs(() => 0.5)).toBeGreaterThanOrEqual(38)
    expect(humanClickDwellMs(() => 0.5)).toBeLessThanOrEqual(95)
    expect(humanKeyDelayMs('.', () => 0.5)).toBeGreaterThan(humanKeyDelayMs('a', () => 0.5))
  })

  it('detects anti-bot challenge pages and auto-escalates stubborn domains', () => {
    expect(detectBotChallenge('Just a moment...', 'Checking if the site connection is secure')?.vendor).toBe('cloudflare')
    expect(detectBotChallenge('Blocked', 'Please complete DataDome verification')?.vendor).toBe('datadome')
    expect(detectBotChallenge('Welcome', 'Normal storefront page')).toBeUndefined()

    const router = new StealthDomainRouter({ escalateAfter: 2, escalatedBackend: 'cloakbrowser' })
    expect(router.inspect('shop.example').escalated).toBe(false)
    expect(router.inspect('shop.example').recommendedBackend).toBe('native-cdp')

    router.record('shop.example', 'challenged', 'cloudflare')
    expect(router.shouldHumanize('shop.example')).toBe(false)

    const escalated = router.record('shop.example', 'challenged', 'cloudflare')
    expect(escalated.escalated).toBe(true)
    expect(escalated.recommendedBackend).toBe('cloakbrowser')
    expect(router.shouldHumanize('shop.example')).toBe(true)
    expect(router.listEscalated()).toHaveLength(1)
  })

  it('persists a stable isolated StealthProfile inside EgoTaskSpaceManager checkpoints', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nyx-stealth-space-'))
    try {
      const mgr1 = new EgoTaskSpaceManager(dir)
      const cp1 = mgr1.openOrResume('store-alpha', 'https://example.com', 1000, { mode: 'stealth', locale: 'en-US' })
      expect(cp1.stealthProfile?.humanize).toBe(true)
      expect(cp1.stealthProfile?.seed).toBe('task-space:store-alpha')

      // Restart manager from disk: fingerprint identity stays identical
      const mgr2 = new EgoTaskSpaceManager(dir)
      const cp2 = mgr2.openOrResume('store-alpha')
      expect(cp2.stealthProfile).toEqual(cp1.stealthProfile)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('isolates task-space checkpoints unambiguously (sales/a vs sales_a) and reports CDP stealth failures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nyx-ego-iso-'))
    const mgr1 = new EgoTaskSpaceManager(dir)
    const a = mgr1.openOrResume('sales/a', 'https://a.example')
    mgr1.humanTakeover('sales/a')

    const mgr2 = new EgoTaskSpaceManager(dir)
    const b = mgr2.openOrResume('sales_a', 'https://b.example')
    expect(b.taskId).toBe('sales_a')
    expect(b.takeoverState).toBe('agent')
    expect(b.profileDir).not.toBe(a.profileDir)

    const profile = createStealthProfile({ seed: 'fail-check' })
    const res = await applyStealthToSession(
      async () => { throw new Error('protocol rejected') },
      'sess-fail',
      profile,
    )
    expect(res.ok).toBe(false)
    expect(res.applied).toHaveLength(0)
    expect(res.failed).toHaveLength(3)
    rmSync(dir, { recursive: true, force: true })
  })
})

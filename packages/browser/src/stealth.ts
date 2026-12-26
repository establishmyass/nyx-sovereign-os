/**
 * Frontier anti-detect & fingerprint isolation layer for Nyx's raw-CDP browser engine.
 *
 * Design principles grounded in 2026 anti-bot benchmarks (nodriver, CloakBrowser, Camoufox):
 *  1. Protocol-level stealth first: keep Nyx's raw CDP connection without Playwright shims
 *     or `Runtime.enable` startup leaks, and never monkey-patch JS prototypes that trigger
 *     CreepJS clean-iframe / Dedicated Worker lies.
 *  2. Coherent, deterministic per-profile identities: User-Agent, Sec-CH-UA Client Hints,
 *     platform, architecture, locale, timezone, and viewport always agree and stay stable
 *     across restarts for persistent logins.
 *  3. Leak-free Chromium launch flags: `--disable-blink-features=AutomationControlled`,
 *     `--webrtc-ip-handling-policy=disable_non_proxied_udp`, proxy/locale alignment, and
 *     pluggable C++-patched binaries (`NYX_BROWSER_BINARY` -> CloakBrowser / system Chrome).
 *  4. Humanized behavioral motion: cubic Bézier mouse arcs with ease-in-out velocity,
 *     natural click dwell, and variable typing cadence.
 *  5. Per-domain escalation router: fast native-CDP by default; auto-promote challenged
 *     domains to full stealth / C++-patched backends.
 *
 * @module @nyx-os/browser/stealth
 */

import { createHash } from 'node:crypto'
import type { Answer } from './cdp.ts'

export type StealthMode = 'off' | 'balanced' | 'stealth'
export type AntiDetectBackend = 'native-cdp' | 'cloakbrowser' | 'camoufox' | 'external-cdp'
export type StealthPlatform = 'macos' | 'windows' | 'linux'

export interface UserAgentBrand {
  readonly brand: string
  readonly version: string
}

export interface UserAgentMetadata {
  readonly brands: readonly UserAgentBrand[]
  readonly fullVersionList: readonly UserAgentBrand[]
  readonly platform: string
  readonly platformVersion: string
  readonly architecture: string
  readonly model: string
  readonly mobile: boolean
  readonly bitness: string
  readonly wow64: boolean
}

export interface StealthProfile {
  readonly seed: string
  readonly backend: AntiDetectBackend
  readonly platform: StealthPlatform
  readonly userAgent: string
  readonly userAgentMetadata: UserAgentMetadata
  readonly locale: string
  readonly acceptLanguage: string
  readonly timezoneId: string
  readonly viewport: {
    readonly width: number
    readonly height: number
    readonly deviceScaleFactor: number
  }
  readonly webrtcPolicy: 'disable_non_proxied_udp' | 'default'
  readonly humanize: boolean
}

export interface StealthOptions {
  readonly mode?: StealthMode
  readonly backend?: AntiDetectBackend
  readonly seed?: string
  readonly platform?: StealthPlatform
  readonly locale?: string
  readonly timezoneId?: string
  readonly humanize?: boolean
  readonly proxyServer?: string
  readonly profile?: Partial<StealthProfile>
}

export interface ChromiumLaunchConfig {
  readonly profileDir: string
  readonly windowSize?: string
  readonly noSandbox?: boolean
  readonly disableGpu?: boolean
  readonly proxyServer?: string
  readonly locale?: string
  readonly stealth?: boolean
  readonly extraArgs?: readonly string[]
}

export interface Point2D {
  readonly x: number
  readonly y: number
}

interface CohortSpec {
  readonly platform: StealthPlatform
  readonly major: string
  readonly fullVersion: string
  readonly uaPlatform: string
  readonly chPlatform: string
  readonly platformVersion: string
  readonly architecture: string
  readonly bitness: string
  readonly viewports: readonly { readonly width: number; readonly height: number; readonly deviceScaleFactor: number }[]
}

const DESKTOP_COHORTS: readonly CohortSpec[] = [
  {
    platform: 'macos',
    major: '148',
    fullVersion: '148.0.7712.84',
    uaPlatform: 'Macintosh; Intel Mac OS X 10_15_7',
    chPlatform: 'macOS',
    platformVersion: '15.4.0',
    architecture: 'arm',
    bitness: '64',
    viewports: [
      { width: 1440, height: 900, deviceScaleFactor: 2 },
      { width: 1512, height: 982, deviceScaleFactor: 2 },
      { width: 1280, height: 800, deviceScaleFactor: 2 },
    ],
  },
  {
    platform: 'windows',
    major: '148',
    fullVersion: '148.0.7712.84',
    uaPlatform: 'Windows NT 10.0; Win64; x64',
    chPlatform: 'Windows',
    platformVersion: '15.0.0',
    architecture: 'x86',
    bitness: '64',
    viewports: [
      { width: 1920, height: 1080, deviceScaleFactor: 1 },
      { width: 1536, height: 864, deviceScaleFactor: 1.25 },
      { width: 1366, height: 768, deviceScaleFactor: 1 },
    ],
  },
  {
    platform: 'linux',
    major: '148',
    fullVersion: '148.0.7712.84',
    uaPlatform: 'X11; Linux x86_64',
    chPlatform: 'Linux',
    platformVersion: '6.8.0',
    architecture: 'x86',
    bitness: '64',
    viewports: [
      { width: 1920, height: 1080, deviceScaleFactor: 1 },
      { width: 1440, height: 900, deviceScaleFactor: 1 },
      { width: 1280, height: 900, deviceScaleFactor: 1 },
    ],
  },
]

function hashUint32(seed: string, salt: string): number {
  const digest = createHash('sha256').update(`${seed}::${salt}`).digest()
  return digest.readUInt32BE(0)
}

function buildAcceptLanguage(locale: string): string {
  const clean = locale.trim() || 'en-US'
  const base = clean.split('-')[0] ?? 'en'
  if (base === clean) return `${clean},en;q=0.8`
  return base === 'en' ? `${clean},en;q=0.9` : `${clean},${base};q=0.9,en;q=0.7`
}

/**
 * Create a coherent, deterministic anti-detect profile seeded by a stable identifier
 * (such as a Task Space ID or account profile name).
 */
export function createStealthProfile(options: StealthOptions = {}): StealthProfile {
  const seed = options.seed?.trim() || 'nyx-default-profile'
  const mode: StealthMode = options.mode ?? 'balanced'
  const backend: AntiDetectBackend = options.backend ?? options.profile?.backend ?? 'native-cdp'

  const matchingCohorts = options.platform
    ? DESKTOP_COHORTS.filter(c => c.platform === options.platform)
    : DESKTOP_COHORTS
  const cohort = matchingCohorts[hashUint32(seed, 'cohort') % matchingCohorts.length] ?? DESKTOP_COHORTS[0]!
  const viewport = cohort.viewports[hashUint32(seed, 'viewport') % cohort.viewports.length] ?? cohort.viewports[0]!

  const locale = options.locale ?? options.profile?.locale ?? 'en-US'
  const timezoneId = options.timezoneId ?? options.profile?.timezoneId ?? 'America/New_York'
  const acceptLanguage = options.profile?.acceptLanguage ?? buildAcceptLanguage(locale)

  const userAgent = (
    options.profile?.userAgent
    ?? `Mozilla/5.0 (${cohort.uaPlatform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${cohort.major}.0.0.0 Safari/537.36`
  ).replace(/HeadlessChrome/g, 'Chrome')

  const brands: readonly UserAgentBrand[] = [
    { brand: 'Not/A)Brand', version: '24' },
    { brand: 'Chromium', version: cohort.major },
    { brand: 'Google Chrome', version: cohort.major },
  ]
  const fullVersionList: readonly UserAgentBrand[] = [
    { brand: 'Not/A)Brand', version: '24.0.0.0' },
    { brand: 'Chromium', version: cohort.fullVersion },
    { brand: 'Google Chrome', version: cohort.fullVersion },
  ]

  const userAgentMetadata: UserAgentMetadata = options.profile?.userAgentMetadata ?? {
    brands,
    fullVersionList,
    platform: cohort.chPlatform,
    platformVersion: cohort.platformVersion,
    architecture: cohort.architecture,
    model: '',
    mobile: false,
    bitness: cohort.bitness,
    wow64: false,
  }

  return {
    seed,
    backend,
    platform: options.profile?.platform ?? cohort.platform,
    userAgent,
    userAgentMetadata,
    locale,
    acceptLanguage,
    timezoneId,
    viewport: options.profile?.viewport ?? viewport,
    webrtcPolicy: options.profile?.webrtcPolicy ?? 'disable_non_proxied_udp',
    humanize: options.humanize ?? options.profile?.humanize ?? (mode === 'stealth'),
  }
}

/**
 * Resolve which browser executable to spawn in container/local mode.
 * Supports pluggable C++-patched anti-detect Chromium builds (e.g. CloakBrowser)
 * or system Google Chrome via `NYX_BROWSER_BINARY`.
 */
export function resolveBrowserBinary(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.NYX_BROWSER_BINARY?.trim()
  return configured && configured.length > 0 ? configured : 'chromium'
}

/**
 * Build Chromium launch arguments with WebRTC UDP leak protection,
 * Blink automation flag suppression, and optional proxy / locale alignment.
 */
export function buildStealthChromiumArgs(config: ChromiumLaunchConfig): string[] {
  const size = /^\d{3,4}x\d{3,4}$/.test(config.windowSize ?? '') ? config.windowSize! : '1280x900'
  const stealth = config.stealth !== false
  const args: string[] = []

  if (config.noSandbox === true) args.push('--no-sandbox')
  args.push(
    `--user-data-dir=${config.profileDir}`,
    '--remote-debugging-pipe',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
  )
  if (config.disableGpu !== false) args.push('--disable-gpu')
  args.push(
    '--hide-crash-restore-bubble',
    '--disable-session-crashed-bubble',
    '--password-store=basic',
    '--disable-features=Translate,MediaRouter',
  )

  if (stealth) {
    args.push(
      '--disable-blink-features=AutomationControlled',
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--enforce-webrtc-ip-permission-check',
    )
  }

  if (config.locale && config.locale.trim() !== '') {
    args.push(`--lang=${config.locale.trim()}`)
  }
  if (config.proxyServer && config.proxyServer.trim() !== '') {
    args.push(`--proxy-server=${config.proxyServer.trim()}`)
  }

  args.push(
    `--window-size=${size.replace('x', ',')}`,
    '--window-position=0,0',
  )

  if (config.extraArgs && config.extraArgs.length > 0) {
    args.push(...config.extraArgs)
  }

  args.push('about:blank')
  return args
}

export type CdpSender = (method: string, params: Answer, session: string) => Promise<Answer>

export interface StealthApplyFailure {
  readonly method: string
  readonly error: string
}

export interface StealthApplyResult {
  readonly ok: boolean
  readonly applied: readonly string[]
  readonly failed: readonly StealthApplyFailure[]
}

/**
 * Apply coherent protocol-level CDP overrides to a target session.
 * Never calls `Runtime.enable` and never injects JS prototype patches.
 * Returns per-command outcomes instead of silently swallowing protocol rejections.
 */
export async function applyStealthToSession(
  send: CdpSender,
  session: string,
  profile: StealthProfile,
): Promise<StealthApplyResult> {
  const commands: readonly (readonly [string, Answer])[] = [
    ['Emulation.setUserAgentOverride', {
      userAgent: profile.userAgent,
      acceptLanguage: profile.acceptLanguage,
      platform: profile.userAgentMetadata.platform,
      userAgentMetadata: profile.userAgentMetadata,
    }],
    ['Emulation.setTimezoneOverride', {
      timezoneId: profile.timezoneId,
    }],
    ['Emulation.setLocaleOverride', {
      locale: profile.locale,
    }],
  ]
  const applied: string[] = []
  const failed: StealthApplyFailure[] = []
  await Promise.all(commands.map(async ([method, params]) => {
    try {
      await send(method, params, session)
      applied.push(method)
    } catch (err) {
      failed.push({ method, error: err instanceof Error ? err.message : String(err) })
    }
  }))
  return { ok: failed.length === 0, applied, failed }
}

/**
 * Generate a human-like cubic Bézier mouse trajectory from `from` to `to`
 * with ease-in-out timing distribution and subtle perpendicular curvature.
 */
export function bezierMousePath(
  from: Point2D,
  to: Point2D,
  options: { readonly steps?: number; readonly curvature?: number; readonly seed?: number } = {},
): Point2D[] {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const distance = Math.hypot(dx, dy)
  const steps = Math.max(4, Math.min(32, options.steps ?? Math.round(Math.max(8, Math.min(22, distance / 45)))))
  if (distance < 1) return [{ x: to.x, y: to.y }]

  // Deterministic pseudo-random offset when seed is supplied, otherwise Math.random()
  const rand = (offset: number): number => {
    if (options.seed === undefined) return Math.random()
    const x = Math.sin(options.seed * 12.9898 + offset * 78.233) * 43758.5453
    return x - Math.floor(x)
  }

  // Unit perpendicular vector for organic hand arc
  const nx = -dy / distance
  const ny = dx / distance
  const bend = (options.curvature ?? 0.18) * Math.min(distance, 320) * (rand(1) > 0.5 ? 1 : -1)

  const c1: Point2D = {
    x: from.x + dx * (0.25 + rand(2) * 0.12) + nx * bend * (0.6 + rand(3) * 0.5),
    y: from.y + dy * (0.25 + rand(2) * 0.12) + ny * bend * (0.6 + rand(3) * 0.5),
  }
  const c2: Point2D = {
    x: from.x + dx * (0.68 + rand(4) * 0.12) + nx * bend * (0.25 + rand(5) * 0.4),
    y: from.y + dy * (0.68 + rand(4) * 0.12) + ny * bend * (0.25 + rand(5) * 0.4),
  }

  const points: Point2D[] = []
  for (let i = 1; i <= steps; i += 1) {
    const linear = i / steps
    // Cubic ease-in-out: realistic acceleration & target deceleration
    const t = linear < 0.5
      ? 4 * linear * linear * linear
      : 1 - Math.pow(-2 * linear + 2, 3) / 2
    const u = 1 - t
    const x = u * u * u * from.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * to.x
    const y = u * u * u * from.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * to.y
    points.push(i === steps ? { x: to.x, y: to.y } : { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 })
  }
  return points
}

/** Realistic human click dwell time between mousePressed and mouseReleased (ms). */
export function humanClickDwellMs(random = Math.random): number {
  return Math.round(38 + random() * 57)
}

/** Realistic inter-keystroke pause (ms), slightly slower on spaces and punctuation. */
export function humanKeyDelayMs(char: string, random = Math.random): number {
  const base = 28 + random() * 52
  const extra = /[\s.,!?;:\n]/.test(char) ? 20 + random() * 35 : 0
  return Math.round(base + extra)
}

const CHALLENGE_SIGNATURES: readonly { readonly vendor: string; readonly pattern: RegExp }[] = [
  { vendor: 'cloudflare', pattern: /just a moment\.\.\.|attention required!\s*\|\s*cloudflare|cf-chl-|challenges\.cloudflare\.com/i },
  { vendor: 'datadome', pattern: /datadome|geo\.captcha-delivery\.com/i },
  { vendor: 'perimeterx', pattern: /press\s*&\s*hold|human challenge|perimeterx|_pxhd/i },
  { vendor: 'akamai', pattern: /access denied[\s\S]{0,120}reference\s*#\d/i },
]

export interface BotChallengeMatch {
  readonly vendor: string
  readonly matched: boolean
}

/** Detect common anti-bot interstitial / block pages from title and visible text. */
export function detectBotChallenge(title: string, text: string): BotChallengeMatch | undefined {
  const sample = `${title}\n${text.slice(0, 1500)}`
  for (const sig of CHALLENGE_SIGNATURES) {
    if (sig.pattern.test(sample)) return { vendor: sig.vendor, matched: true }
  }
  return undefined
}

export interface DomainStealthStats {
  readonly host: string
  readonly ok: number
  readonly challenged: number
  readonly blocked: number
  readonly lastVendor?: string
  readonly escalated: boolean
  readonly recommendedBackend: AntiDetectBackend
}

/**
 * Per-domain anti-bot escalation router:
 * Defaults every host to fast `native-cdp`, measures per-host challenge/block verdicts,
 * and promotes stubborn hosts to humanized `stealth` + C++-patched backends (`cloakbrowser`/`camoufox`).
 */
export class StealthDomainRouter {
  private readonly threshold: number
  private readonly escalatedBackend: AntiDetectBackend
  private readonly stats = new Map<string, { ok: number; challenged: number; blocked: number; lastVendor?: string }>()

  constructor(options: { readonly escalateAfter?: number; readonly escalatedBackend?: AntiDetectBackend } = {}) {
    this.threshold = Math.max(1, options.escalateAfter ?? 2)
    this.escalatedBackend = options.escalatedBackend ?? 'cloakbrowser'
  }

  record(host: string, verdict: 'ok' | 'challenged' | 'blocked', vendor?: string): DomainStealthStats {
    const key = host.trim().toLowerCase()
    const current = this.stats.get(key) ?? { ok: 0, challenged: 0, blocked: 0 }
    current[verdict] += 1
    if (vendor !== undefined) current.lastVendor = vendor
    this.stats.set(key, current)
    return this.inspect(key)
  }

  inspect(host: string): DomainStealthStats {
    const key = host.trim().toLowerCase()
    const current = this.stats.get(key) ?? { ok: 0, challenged: 0, blocked: 0 }
    const failures = current.challenged + current.blocked
    const escalated = failures >= this.threshold
    return {
      host: key,
      ok: current.ok,
      challenged: current.challenged,
      blocked: current.blocked,
      ...(current.lastVendor !== undefined ? { lastVendor: current.lastVendor } : {}),
      escalated,
      recommendedBackend: escalated ? this.escalatedBackend : 'native-cdp',
    }
  }

  shouldHumanize(host: string): boolean {
    return this.inspect(host).escalated
  }

  listEscalated(): DomainStealthStats[] {
    return [...this.stats.keys()].map(host => this.inspect(host)).filter(s => s.escalated)
  }
}

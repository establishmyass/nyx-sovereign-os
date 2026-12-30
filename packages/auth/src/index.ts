/**
 * @nyx-os/auth — the owner's sign-in: a password plus an authenticator code, and a key of its own for every device.
 *
 * - First ownership needs the server terminal, directly or via a one-use, short-lived link.
 * - Signing in gives the browser or app a random device key in a cookie. Only its hash is stored.
 * - Removing a device cuts its open streams at once.
 * @module @nyx-os/auth
 */

import { randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIPv4, isIPv6, SocketAddress } from 'node:net'
import {
  BaseNyxService,
  NyxError,
  SESSION_COOKIE,
  readBoundedBody,
  safeEqualString,
  writeJson,
  writeText,
  type CredentialsVault,
  type Disposer,
  type HttpAuthenticator,
  type HttpPrincipal,
  type NyxHttpServer,
  type NyxKernel,
} from '@nyx-os/kernel'
import { describePasswordProblem, hashPassword, verifyPassword, DEFAULT_SCRYPT_COST } from './password.ts'
import { renderClaimPage, renderNoOwnerPage, renderSignInPage } from './pages.ts'
import { discardLink, issueLink, verifyLink, type Claim } from './claim.ts'
import { downloadPage } from './download.ts'
import { qrSvg } from './qr.ts'
import { AuthStore, type DeviceRecord } from './store.ts'
import {
  createRecoveryCode,
  createTotpSecret,
  hashRecoveryCode,
  hashToken,
  looksLikeRecoveryCode,
  matchTotpStep,
  totpUri,
} from './totp.ts'

export { MIN_PASSWORD_LENGTH, describePasswordProblem, hashPassword, verifyPassword } from './password.ts'
export { encodeQr, qrSvg, qrText } from './qr.ts'
export { base32Decode, totpCode, totpStep } from './totp.ts'
export type { DeviceRecord } from './store.ts'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const TOTP_PURPOSE = 'owner-totp'
const RECOVERY_CODE_COUNT = 10
const FAILURE_WINDOW_MS = 15 * MINUTE
const FAILURES_PER_ADDRESS = 10
/** Wrong codes with the right password. Somebody who knows the password gets few guesses, from anywhere. */
const WRONG_CODE_LIMIT = 5
/** Each password check needs 128 MB, so only a few may wait. */
const MAX_WAITING_CHECKS = 4
const SETUP_DRAFT_MS = 20 * MINUTE

export interface NyxAuthOptions {
  readonly dbPath?: string
  /** Only the deployment command, only when creating a new database. */
  readonly firstInstall?: boolean
  /** App-private tmpfs on a VPS. Never in the home or its backups. */
  readonly claimDirectory?: string
  readonly publicOrigin?: () => string | undefined
  readonly releaseFile?: string
  readonly releaseVersion?: string
  readonly scryptCost?: number
  /** Sign a device out after this many days without use. */
  readonly idleDays?: number
  readonly now?: () => number
}

export interface SignInEvent {
  readonly kind: 'signed-in' | 'wrong-code' | 'recovery-code-used' | 'security-changed'
  readonly device: string
  readonly ip: string
  readonly at: number
}

/** A refusal that is safe to show to whoever asked. */
export class AuthError extends NyxError {
  readonly status: number
  readonly retryAfterSec: number | undefined

  constructor(code: string, message: string, status: number = 400, retryAfterSec?: number) {
    super(message, code)
    this.status = status
    this.retryAfterSec = retryAfterSec
  }
}

interface AuthenticatorDraft {
  readonly id: string
  readonly secret: string
  readonly expiresAt: number
}

export interface AuthenticatorOffer {
  readonly draftId: string
  readonly secret: string
  readonly uri: string
  readonly qrSvg: string
}

/** Name a device by its browser, for example "Chrome on Android". */
export function describeUserAgent(userAgent: string): string {
  const system = /Android/.test(userAgent) ? 'Android'
    : /iPhone/.test(userAgent) ? 'iPhone'
      : /iPad/.test(userAgent) ? 'iPad'
        : /Windows/.test(userAgent) ? 'Windows'
          : /Mac OS X/.test(userAgent) ? 'Mac'
            : /CrOS/.test(userAgent) ? 'Chromebook'
              : /Linux/.test(userAgent) ? 'Linux' : 'an unknown system'
  const app = /Nyx(Desktop|Android)\//.test(userAgent) ? 'Nyx app'
    : /Edg\//.test(userAgent) ? 'Edge'
      : /Firefox\//.test(userAgent) ? 'Firefox'
        : /Chrome\//.test(userAgent) ? 'Chrome'
          : /Safari\//.test(userAgent) ? 'Safari' : 'Browser'
  return `${app} on ${system}`
}

function cleanName(value: unknown, fallback: string): string {
  const name = typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 60) : ''
  return name.length > 0 ? name : fallback
}

const text = (value: unknown): string => typeof value === 'string' ? value : ''

/** One bucket per IPv4 address or IPv6 /64, independent of spelling and zero compression. */
function signInNetwork(ip: string): string {
  if (isIPv4(ip)) return ip
  // clientIp strips ::ffff: even if the IPv4 address was written as two hex groups.
  const address = /^[\da-f]{1,4}:[\da-f]{1,4}$/i.test(ip) ? `::ffff:${ip}` : ip
  if (!isIPv6(address)) return 'unknown'
  const canonical = new SocketAddress({ family: 'ipv6', address }).address
  if (canonical.startsWith('::ffff:')) return canonical.slice(7)
  const [before, after] = canonical.split('::')
  const left = before ? before.split(':') : []
  const right = after ? after.split(':') : []
  const zeroes = Array<string>(8 - left.length - right.length).fill('0')
  return [...left, ...zeroes, ...right].slice(0, 4).join(':')
}

export class NyxAuthService extends BaseNyxService implements HttpAuthenticator {
  private readonly opts: NyxAuthOptions
  private readonly disposers: Disposer[] = []
  private readonly now: () => number
  private storeInstance: AuthStore | undefined
  private http: NyxHttpServer | undefined
  private vault: CredentialsVault | undefined
  private draft: AuthenticatorDraft | undefined
  /** Public and temporary. The installer checks that DNS leads to this running server before showing a private link. */
  private readonly site = randomBytes(16).toString('hex')
  private readonly claims = new Map<string, AuthenticatorDraft & { generation: string }>()
  private claiming = false
  private readonly waitingChecks = new Set<string>()
  private checkQueue: Promise<unknown> = Promise.resolve()

  constructor(options: NyxAuthOptions = {}) {
    super('auth')
    this.opts = options
    this.now = options.now ?? Date.now
  }

  private get store(): AuthStore {
    if (this.storeInstance === undefined) throw new NyxError('NyxAuthService has not been started.', 'AUTH_NOT_STARTED')
    return this.storeInstance
  }

  override start(kernel: NyxKernel): void {
    super.start(kernel)
    this.storeInstance = new AuthStore(this.opts.dbPath ?? ':memory:', this.opts.firstInstall)
    this.vault = kernel.get<CredentialsVault>('vault')
    const http = kernel.get<NyxHttpServer>('http')
    if (http === undefined) return
    this.http = http
    http.setAuthenticator(this)
    this.registerRoutes(http)
  }

  override stop(): void {
    this.claims.clear()
    this.draft = undefined
    while (this.disposers.length > 0) this.disposers.pop()?.()
    this.http?.setAuthenticator(undefined)
    this.storeInstance?.close()
    this.storeInstance = undefined
    super.stop()
  }

  // ── Who is asking ──────────────────────────────────────────────────────────

  /** Whether the owner has set a password. */
  get isSetUp(): boolean {
    return this.store.hasOwner()
  }

  authenticate(credentials: { readonly cookie?: string, readonly bearer?: string }, req: IncomingMessage): HttpPrincipal | undefined {
    if (!this.isSetUp) {
      // Only a program that starts her inside of itself knows this key. Otherwise it is random, and shown nowhere.
      const launch = this.http?.authToken
      return launch !== undefined && credentials.bearer !== undefined && safeEqualString(credentials.bearer, launch) ? { id: 'setup', name: 'setup' } : undefined
    }
    const key = credentials.bearer ?? credentials.cookie
    if (key === undefined || key.length < 32) return undefined
    const device = this.store.deviceByKeyHash(hashToken(key))
    if (device === undefined) return undefined
    const now = this.now()
    if (now - device.lastSeenAt > (this.opts.idleDays ?? 90) * DAY) {
      this.removeDevice(device.id)
      return undefined
    }
    if (now - device.lastSeenAt > 5 * MINUTE) this.store.touchDevice(device.id, now, this.http?.clientIp(req) ?? '')
    return { id: device.id, name: device.name }
  }

  isCurrent(principal: HttpPrincipal): boolean {
    return this.isSetUp ? this.store.hasDevice(principal.id, this.now() - (this.opts.idleDays ?? 90) * DAY) : principal.id === 'setup'
  }

  onSignedOutVisit(_req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    res.writeHead(302, { location: `/sign-in?next=${encodeURIComponent(url.pathname)}`, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
    res.end()
    return true
  }

  // ── First setup ────────────────────────────────────────────────────────────

  private offerAuthenticator(): AuthenticatorOffer {
    const secret = createTotpSecret()
    this.draft = { id: randomUUID(), secret, expiresAt: this.now() + SETUP_DRAFT_MS }
    const uri = totpUri(secret, 'owner')
    return { draftId: this.draft.id, secret, uri, qrSvg: qrSvg(uri, 'QR code for your authenticator app') }
  }

  /** Check the first code of a new authenticator and return what to store. */
  private acceptAuthenticator(draftId: string, code: string, draft = this.draft): { sealed: string, step: number } {
    if (draft === undefined || draft.id !== draftId || draft.expiresAt < this.now()) {
      throw new AuthError('expired', 'This took too long. Please reload the page and start again.', 409)
    }
    const step = matchTotpStep(draft.secret, code, this.now())
    if (step === undefined) {
      throw new AuthError('wrong_code', 'That code doesn\'t match. Check that your phone sets its clock by itself, then enter the newest code.')
    }
    if (this.vault === undefined) throw new NyxError('The vault is not available.', 'AUTH_NO_VAULT')
    return { sealed: this.vault.seal(draft.secret, TOTP_PURPOSE), step }
  }

  /** Offer the key for an authenticator app to somebody in the server's own terminal (`nyx setup`). */
  beginLocalSetup(): AuthenticatorOffer {
    if (this.isSetUp) throw new AuthError('already_set_up', 'Nyx is set up already. Sign in instead.', 409)
    return this.offerAuthenticator()
  }

  /** Create the owner. Gives back the recovery codes, which are shown only once. */
  async completeLocalSetup(input: { draftId: string, password: string, code: string }): Promise<string[]> {
    return this.createOwner(input)
  }

  /** Called by the terminal. There is no route to mint or refresh a link. */
  firstLink(): string | undefined {
    const origin = this.opts.publicOrigin?.()
    if (!origin || !this.opts.claimDirectory) return undefined
    return issueLink(this.store, this.opts.claimDirectory, origin, this.now())
  }

  revokeFirstLink(): void { this.store.renewLink('') }
  closeFirstInstall(): void { this.store.closeFirstInstall() }

  private claimFor(req: IncomingMessage, token: string): Claim {
    const origin = this.opts.publicOrigin?.()
    if (!origin || !this.opts.claimDirectory || !this.http?.isHttps(req) || req.headers.origin !== origin || origin !== `https://${req.headers.host}` ||
        req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
      throw new AuthError('other_website', 'Use the original HTTPS address from the server.', 403)
    }
    if (this.store.firstInstall === undefined) throw new AuthError('invalid_link', 'This link is no longer active. Sign in or run nyx link on the server.', 403)
    const bucket = `first:${this.addressBucket(req)}`
    this.refuseIfWaiting(bucket, FAILURES_PER_ADDRESS)
    const grant = verifyLink(this.store, this.opts.claimDirectory, origin, token, this.now())
    if (!grant || this.isSetUp) {
      this.store.noteFailure(bucket, FAILURE_WINDOW_MS, this.now())
      throw new AuthError('invalid_link', 'This link is invalid or expired. Run nyx link on the server, or sign in if you already set a password.', 403)
    }
    const key = `first:${grant.generation}`
    this.refuseIfWaiting(key, FAILURES_PER_ADDRESS)
    this.store.noteFailure(key, FAILURE_WINDOW_MS, this.now())
    return grant
  }

  private async createOwner(input: { draftId: string, password: string, code: string }, claim?: Claim): Promise<string[]> {
    if (this.isSetUp) throw new AuthError('already_set_up', 'Nyx is set up already. Sign in instead.', 409)
    const problem = describePasswordProblem(input.password)
    if (problem !== undefined) throw new AuthError('weak_password', problem)
    const draft = claim && this.claims.get(input.draftId)
    if (claim && draft?.generation !== claim.generation) throw new AuthError('expired', 'Open the private link again.', 409)
    const { sealed, step } = this.acceptAuthenticator(input.draftId, input.code, draft)
    const passwordHash = await hashPassword(input.password, this.opts.scryptCost ?? DEFAULT_SCRYPT_COST)
    if (claim && claim.expiresAt <= this.now()) throw new AuthError('expired', 'This link has expired. Run nyx link on the server.', 409)
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, createRecoveryCode)
    const created = this.store.createOwner({
      passwordHash,
      sealedTotpSecret: sealed,
      totpStep: step,
      recoveryHashes: codes.map(hashRecoveryCode),
      ...(claim ? { generation: claim.generation } : {}),
      now: this.now(),
    })
    if (!created) throw new AuthError('already_set_up', 'This link is no longer active. Sign in or run nyx link on the server.', 409)
    discardLink(this.opts.claimDirectory)
    this.draft = undefined
    this.claims.clear()
    return codes
  }

  // ── Password and code ──────────────────────────────────────────────────────

  private addressBucket(req: IncomingMessage): string {
    const ip = this.http?.clientIp(req) ?? 'unknown'
    return `address:${signInNetwork(ip)}`
  }

  private refuseIfWaiting(bucket: string, limit: number): void {
    const wait = this.store.waitFor(bucket, limit, this.now())
    if (wait === 0) return
    const minutes = Math.ceil(wait / MINUTE)
    throw new AuthError('too_many_tries', `Too many tries. Please wait ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`, 429, Math.ceil(wait / 1000))
  }

  /** Serialize expensive checks. Each network can occupy only one slot, including the running check. */
  private async passwordMatches(password: string, bucket: string): Promise<boolean> {
    const owner = this.store.owner()
    if (owner === undefined) throw new AuthError('not_set_up', 'Nyx isn\'t set up yet.', 409)
    if (this.waitingChecks.size >= MAX_WAITING_CHECKS || this.waitingChecks.has(bucket)) throw new AuthError('busy', 'Nyx is busy. Please try again in a moment.', 429, 5)
    this.waitingChecks.add(bucket)
    const check = this.checkQueue.then(() => verifyPassword(password, owner.passwordHash))
    this.checkQueue = check.catch(() => undefined)
    try {
      return await check
    } finally {
      this.waitingChecks.delete(bucket)
    }
  }

  private takeCode(code: string): 'authenticator' | 'recovery' | undefined {
    if (looksLikeRecoveryCode(code)) return this.store.takeRecoveryCode(hashRecoveryCode(code)) ? 'recovery' : undefined
    const owner = this.store.owner()
    const secret = owner === undefined ? undefined : this.vault?.unseal(owner.sealedTotpSecret, TOTP_PURPOSE)
    if (secret === undefined) return undefined
    const step = matchTotpStep(secret, code, this.now())
    return step !== undefined && this.store.takeTotpStep(step) ? 'authenticator' : undefined
  }

  /**
   * Check the password and one code. The answer never says which of them was wrong.
   * A code is used up only when the password was right.
   */
  private async verifyOwner(req: IncomingMessage, password: string, code: string): Promise<'authenticator' | 'recovery'> {
    const bucket = this.addressBucket(req)
    this.refuseIfWaiting(bucket, FAILURES_PER_ADDRESS)
    const passwordOk = await this.passwordMatches(password, bucket)
    const isRecovery = looksLikeRecoveryCode(code)
    const tooManyCodes = !isRecovery && this.store.waitFor('codes', WRONG_CODE_LIMIT, this.now()) > 0
    const used = passwordOk && !tooManyCodes ? this.takeCode(code) : undefined
    if (used !== undefined) {
      this.store.clearFailures(bucket)
      this.store.clearFailures('codes')
      return used
    }
    this.store.noteFailure(bucket, FAILURE_WINDOW_MS, this.now())
    if (passwordOk) {
      this.store.noteFailure('codes', FAILURE_WINDOW_MS, this.now())
      this.announce('wrong-code', describeUserAgent(req.headers['user-agent'] ?? ''), req)
    }
    throw new AuthError('no_match', 'That password and code don\'t match. A code works only once, so wait for the next one if you just used it.', 401)
  }

  /** Before something that needs more than a signed-in device. It throws when the password or the code is wrong. */
  async confirmOwner(req: IncomingMessage, password: string, code: string): Promise<void> { await this.verifyOwner(req, password, code) }

  private announce(kind: SignInEvent['kind'], device: string, req: IncomingMessage): void {
    const event: SignInEvent = { kind, device, ip: this.http?.clientIp(req) ?? 'unknown', at: this.now() }
    this.kernelRef?.emit('auth:event', event)
  }

  // ── Devices ────────────────────────────────────────────────────────────────

  /** Add a device and return its key. The key can't be read again later. */
  addDevice(input: { name: string, userAgent?: string, ip?: string }): { device: DeviceRecord, key: string } {
    if (!this.isSetUp) throw new AuthError('not_set_up', 'Nyx isn\'t set up yet.', 409)
    const key = randomBytes(32).toString('base64url')
    const now = this.now()
    const device: DeviceRecord = {
      id: randomUUID(),
      name: cleanName(input.name, 'Device'),
      userAgent: (input.userAgent ?? '').slice(0, 300),
      createdAt: now,
      lastSeenAt: now,
      lastIp: input.ip ?? '',
    }
    this.store.addDevice(device, hashToken(key))
    return { device, key }
  }

  listDevices(): DeviceRecord[] {
    const since = this.now() - (this.opts.idleDays ?? 90) * DAY
    return this.store.listDevices().filter(device => device.lastSeenAt >= since)
  }

  /** Remove a device. Its open streams end at once, and its key stops working. */
  removeDevice(id: string): boolean {
    const removed = this.store.removeDevice(id)
    if (removed) this.revoke(id)
    return removed
  }

  private revoke(id: string): void {
    this.http?.disconnect(id)
    this.kernelRef?.emit('auth:device-removed', { id })
  }

  removeOtherDevices(keepId: string | undefined): number {
    return this.store.listDevices().filter(device => device.id !== keepId && this.removeDevice(device.id)).length
  }

  recoveryCodesLeft(): number {
    return this.store.recoveryCodesLeft()
  }

  /** Forget the owner and every device, so that Nyx can be set up again. Her memory and files stay. */
  reset(): void {
    const ids = this.store.listDevices().map(device => device.id)
    this.store.reset()
    for (const id of ids) this.revoke(id)
  }

  // ── Routes ─────────────────────────────────────────────────────────────────

  private sessionCookie(req: IncomingMessage, res: ServerResponse, key: string): void {
    const secure = this.http?.isHttps(req) === true ? '; Secure' : ''
    const age = key === '' ? 0 : 400 * 86_400
    res.setHeader('set-cookie', `${SESSION_COOKIE}=${key}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${age}${secure}`)
  }

  private signInDevice(req: IncomingMessage, res: ServerResponse, name: unknown): DeviceRecord {
    const userAgent = req.headers['user-agent'] ?? ''
    const { device, key } = this.addDevice({
      name: cleanName(name, describeUserAgent(userAgent)),
      userAgent,
      ip: this.http?.clientIp(req) ?? '',
    })
    this.sessionCookie(req, res, key)
    return device
  }

  private registerRoutes(http: NyxHttpServer): void {
    this.disposers.push(http.register({
      kind: 'exact', method: 'GET', path: '/download', auth: 'anonymous',
      handler: (req, res) => {
        const { html, csp } = downloadPage(req.headers['user-agent'] ?? '', this.opts.releaseFile, this.opts.releaseVersion)
        writeText(res, 200, 'text/html; charset=utf-8', html, { 'content-security-policy': csp, 'x-frame-options': 'DENY' })
      },
    }))
    this.disposers.push(http.register({
      kind: 'exact',
      method: 'GET',
      path: '/sign-in',
      auth: 'anonymous',
      handler: (req, res) => {
        if (this.isSetUp && http.authenticate(req) !== undefined) {
          res.writeHead(302, { location: '/' })
          res.end()
          return
        }
        if (this.opts.claimDirectory && !this.isSetUp) res.setHeader('x-nyx-setup-site', this.site)
        const canClaim = this.opts.claimDirectory && this.store.firstInstall !== undefined && http.isHttps(req)
          && this.opts.publicOrigin?.() === `https://${req.headers.host}`
        const { html, csp } = this.isSetUp ? renderSignInPage() : canClaim ? renderClaimPage() : renderNoOwnerPage()
        writeText(res, 200, 'text/html; charset=utf-8', html, { 'content-security-policy': csp, 'x-frame-options': 'DENY' })
      },
    }))

    const action = (
      path: string,
      auth: 'required' | 'anonymous',
      run: (body: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => Promise<object> | object,
    ): void => {
      this.disposers.push(http.register({
        kind: 'exact',
        method: 'POST',
        path: `/api/auth/${path}`,
        auth,
        handler: async (req, res) => {
          try {
            if (!http.isSameOrigin(req)) throw new AuthError('other_website', 'This request came from another website.', 403)
            const raw = await readBoundedBody(req, 16_384)
            if (raw === undefined) throw new AuthError('too_large', 'That request is too large.', 413)
            let body: unknown
            try {
              body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8'))
            } catch {
              throw new AuthError('invalid_json', 'That request could not be read.')
            }
            const record = typeof body === 'object' && body !== null ? body as Record<string, unknown> : {}
            writeJson(res, 200, { ok: true, ...await run(record, req, res) })
          } catch (error) {
            if (!(error instanceof AuthError)) throw error
            writeJson(res, error.status, { ok: false, error: error.code, message: error.message }, error.retryAfterSec === undefined
              ? {}
              : { 'retry-after': String(error.retryAfterSec) })
          }
        },
      }))
    }

    action('claim/start', 'anonymous', (body, req) => {
      const { generation, expiresAt } = this.claimFor(req, text(body.token))
      for (const [id, draft] of this.claims) if (draft.generation !== generation || draft.expiresAt <= this.now()) this.claims.delete(id)
      const secret = createTotpSecret()
      const draftId = randomUUID()
      this.claims.set(draftId, { id: draftId, secret, generation, expiresAt })
      return { draftId, secret, qrSvg: qrSvg(totpUri(secret, 'owner'), 'Authenticator'), expiresInMs: Math.max(0, expiresAt - this.now()) }
    })
    action('claim/finish', 'anonymous', async (body, req, res) => {
      const claim = this.claimFor(req, text(body.token))
      if (this.claiming) throw new AuthError('busy', 'Nyx is busy. Please try again in a moment.', 409)
      this.claiming = true
      try {
        const recoveryCodes = await this.createOwner({ draftId: text(body.draftId), password: text(body.password), code: text(body.code) }, claim)
        const device = this.signInDevice(req, res, body.deviceName)
        this.announce('signed-in', device.name, req)
        return { recoveryCodes }
      } finally { this.claiming = false }
    })
    action('sign-in', 'anonymous', async (body, req, res) => {
      const used = await this.verifyOwner(req, text(body.password), text(body.code))
      const device = this.signInDevice(req, res, body.deviceName)
      this.announce(used === 'recovery' ? 'recovery-code-used' : 'signed-in', device.name, req)
      return { device, recoveryCodesLeft: this.recoveryCodesLeft() }
    })
    // One random draft key per browser. The server only opens its own envelope,
    // never receives draft content. Resetting ownership invalidates the envelope.
    action('outbox-key', 'required', (body, _req, res) => {
      const owner = this.store.owner()
      if (!owner || !this.vault) throw new AuthError('unavailable', 'Sign in to recover pending messages.', 401)
      const purpose = `web-outbox-v1:${owner.createdAt}`
      const wrapped = text(body.wrapped)
      const key = body.wrapped === undefined ? randomBytes(32).toString('base64') : this.vault.unseal(wrapped, purpose)
      if (!key) throw new AuthError('wrong_owner', 'Pending messages belong to another sign-in.', 409)
      res.setHeader('cache-control', 'no-store')
      return { key, wrapped: wrapped || this.vault.seal(key, purpose) }
    })
    action('sign-out', 'required', (_body, req, res) => {
      const id = http.principalOf(req)?.id
      this.sessionCookie(req, res, '')
      if (http.isHttps(req)) res.setHeader('clear-site-data', '"cache"')
      // close also fires when the client leaves before the response finishes.
      const revoke = (): void => {
        res.off('close', revoke)
        res.off('finish', revoke)
        if (id !== undefined) this.removeDevice(id)
      }
      res.once('finish', revoke)
      res.once('close', revoke)
      return {}
    })
    action('devices/remove', 'required', (body, req) => {
      const id = text(body.id)
      if (id === http.principalOf(req)?.id) throw new AuthError('this_device', 'Sign out to remove the device you are using.')
      if (!this.removeDevice(id)) throw new AuthError('unknown_device', 'That device is gone already.', 404)
      return {}
    })
    action('devices/rename', 'required', (body) => {
      const name = cleanName(body.name, '')
      if (name === '') throw new AuthError('no_name', 'Give the device a name.')
      if (!this.store.renameDevice(text(body.id), name)) throw new AuthError('unknown_device', 'That device is gone already.', 404)
      return {}
    })
    // The steps below change how you get in, so they need the password and a code again.
    action('password', 'required', async (body, req) => {
      const newPassword = text(body.newPassword)
      const problem = describePasswordProblem(newPassword)
      if (problem !== undefined) throw new AuthError('weak_password', problem)
      await this.verifyOwner(req, text(body.password), text(body.code))
      this.store.setPasswordHash(await hashPassword(newPassword, this.opts.scryptCost ?? DEFAULT_SCRYPT_COST))
      this.draft = undefined
      const removed = this.removeOtherDevices(http.principalOf(req)?.id)
      this.announce('security-changed', http.principalOf(req)?.name ?? '', req)
      return { otherDevicesRemoved: removed }
    })
    action('recovery-codes', 'required', async (body, req) => {
      await this.verifyOwner(req, text(body.password), text(body.code))
      const recoveryCodes = Array.from({ length: RECOVERY_CODE_COUNT }, createRecoveryCode)
      this.store.replaceRecoveryCodes(recoveryCodes.map(hashRecoveryCode))
      this.draft = undefined
      this.removeOtherDevices(http.principalOf(req)?.id)
      this.announce('security-changed', http.principalOf(req)?.name ?? '', req)
      return { recoveryCodes }
    })
    action('authenticator/start', 'required', async (body, req) => {
      await this.verifyOwner(req, text(body.password), text(body.code))
      return this.offerAuthenticator()
    })
    action('authenticator/finish', 'required', (body, req) => {
      const { sealed, step } = this.acceptAuthenticator(text(body.draftId), text(body.code))
      this.store.setTotpSecret(sealed, step)
      this.removeOtherDevices(http.principalOf(req)?.id)
      this.draft = undefined
      this.announce('security-changed', http.principalOf(req)?.name ?? '', req)
      return {}
    })

    this.disposers.push(
      http.register({
        kind: 'exact',
        method: 'GET',
        path: '/api/auth/devices',
        auth: 'required',
        handler: (req, res) => {
          writeJson(res, 200, {
            ok: true,
            currentId: http.principalOf(req)?.id ?? '',
            devices: this.listDevices(),
            recoveryCodesLeft: this.recoveryCodesLeft(),
          })
        },
      }),
    )
  }
}

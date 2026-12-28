/**
 * Zero-dependency Node 24 HTTP & SSE server with timing-safe token/cookie auth
 * and HMAC-SHA256 webhook verification helpers.
 * @module @nyx-os/kernel/http
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Disposer } from './kernel.ts'
import { ServerSocket, asksForSocket, socketAnswer, type SocketEars, type SocketLimits, type SocketLine } from './web-socket.ts'

export type RouteHandler = (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> | void

export interface HttpRouteSpec {
  readonly method?: string
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly auth: 'required' | 'anonymous'
  readonly handler: RouteHandler
}

/** An address where a program opens a line that stays, instead of asking once. */
export interface SocketRouteSpec<T> {
  readonly path: string
  /** What both ends speak, with its version. Whoever speaks another one doesn't get in. */
  readonly protocol: string
  readonly limits: SocketLimits
  /** Who that is, or nobody who may come in. */
  readonly signIn: (req: IncomingMessage) => T | undefined
  readonly open: (line: SocketLine, who: T) => SocketEars
}

export interface SseStreamHandle {
  /** `id` lets a browser say where it stopped when it connects again. */
  send(event: string, data: unknown, id?: number): void
  comment(text: string): void
  close(): void
}

/** Who is behind a request that passed the sign-in check. */
export interface HttpPrincipal {
  readonly id: string
  readonly name: string
}

/** Decides who may use the `auth: 'required'` routes. Without one, the server's own token is the key. */
export interface HttpAuthenticator {
  /** Return who is asking, or `undefined` when nobody is signed in. `cookie` is the session cookie's value. */
  authenticate(credentials: { readonly cookie?: string, readonly bearer?: string }, req: IncomingMessage): HttpPrincipal | undefined
  /** Whether a principal from earlier may still go on. Long-lived answers are cut when it may not. */
  isCurrent(principal: HttpPrincipal): boolean
  /** Answer a page visit without a sign-in. Return false to send the usual 401. */
  onSignedOutVisit?(req: IncomingMessage, res: ServerResponse, url: URL): boolean
}

export const SESSION_COOKIE = 'nyx_session'
/** So long somebody who isn't let in may take to read that. */
const TO_LEAVE_MS = 2000

/** Constant-time string comparison guarding against timing attacks. */
export function safeEqualString(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

/** Verify either `x-*-signature: sha256=<hex>` HMAC or `Authorization: Bearer <secret>`. */
export function verifyHmacOrBearer(
  secret: string | undefined,
  rawBody: Buffer,
  signatureHeader: string | undefined,
  authHeader: string | undefined,
): boolean {
  if (secret === undefined || secret.trim().length === 0) return false
  const cleanSecret = secret.trim()
  // A supplied signature, even an empty one, must verify. Bearer is only for clients without signatures.
  if (signatureHeader !== undefined) {
    const provided = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase()
    const expected = createHmac('sha256', cleanSecret).update(rawBody).digest('hex').toLowerCase()
    return safeEqualString(provided, expected)
  }
  if (authHeader !== undefined) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim())
    const token = match?.[1]?.trim()
    if (token !== undefined && safeEqualString(token, cleanSecret)) return true
  }
  return false
}

/** Read a request body bounded by `maxBytes`, returning `undefined` on overflow. */
export async function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buf.byteLength
    if (total > maxBytes) return undefined
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

/** Write a UTF-8 response with baseline security headers, explicit byte length, and `no-store` caching. */
export function writeText(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  const buf = Buffer.from(body, 'utf8')
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': buf.byteLength,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'SAMEORIGIN',
    'referrer-policy': 'no-referrer',
    ...extraHeaders,
  })
  res.end(buf)
}

/** Write a JSON response. */
export function writeJson(
  res: ServerResponse,
  status: number,
  payload: object,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  writeText(res, status, 'application/json; charset=utf-8', JSON.stringify(payload), extraHeaders)
}

/** Open a Server-Sent Events stream with keep-alive headers. */
export function openSseStream(res: ServerResponse): SseStreamHandle {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders()
  return {
    send(event: string, data: unknown, id?: number): void {
      if (res.writableEnded) return
      res.write(`${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    },
    comment(text: string): void {
      if (res.writableEnded) return
      res.write(`: ${text}\n\n`)
    },
    close(): void {
      if (!res.writableEnded) res.end()
    },
  }
}

function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (header === undefined || header.length === 0) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    try {
      out[key] = decodeURIComponent(val)
    } catch {
      // A malformed cookie counts as no cookie.
    }
  }
  return out
}

/** The one HTTP server for the app, its API, webhooks and the owner's other computers. */
export class NyxHttpServer {
  private readonly host: string
  private readonly requestedPort: number
  private readonly authTokenValue: string
  private readonly maxFailedAuthPerMinute: number
  private readonly failedAuth = new Map<string, { count: number; windowStart: number }>()
  private readonly routes: HttpRouteSpec[] = []
  private readonly sockets: SocketRouteSpec<unknown>[] = []
  private readonly lines = new Set<ServerSocket>()
  private readonly trustProxy: boolean
  private readonly principals = new WeakMap<IncomingMessage, HttpPrincipal>()
  private readonly openAnswers = new Map<ServerResponse, HttpPrincipal>()
  private authenticator: HttpAuthenticator | undefined
  private watchTimer: NodeJS.Timeout | undefined
  private server: Server | undefined
  private actualPort: number | undefined

  constructor(options: {
    readonly host?: string
    readonly port?: number
    readonly authToken?: string
    readonly maxFailedAuthPerMinute?: number
    /** Believe the last `X-Forwarded-For` address and `X-Forwarded-Proto`. Only for a server that nothing but your own proxy can reach. */
    readonly trustProxy?: boolean
  } = {}) {
    this.host = options.host ?? '127.0.0.1'
    this.requestedPort = options.port ?? 3080
    this.maxFailedAuthPerMinute = Math.max(1, Math.floor(options.maxFailedAuthPerMinute ?? 25))
    this.trustProxy = options.trustProxy ?? false
    const provided = options.authToken?.trim() ?? ''
    this.authTokenValue = provided !== '' ? provided : randomBytes(32).toString('base64url')
  }

  get authToken(): string {
    return this.authTokenValue
  }

  get port(): number | undefined {
    return this.actualPort
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.actualPort ?? this.requestedPort}`
  }

  /** Replace the static token as the key to every `auth: 'required'` route. */
  setAuthenticator(authenticator: HttpAuthenticator | undefined): void {
    this.authenticator = authenticator
    if (this.watchTimer !== undefined) {
      clearInterval(this.watchTimer)
      this.watchTimer = undefined
    }
  }

  /** The signed-in principal of a request, once the server has checked it. */
  principalOf(req: IncomingMessage): HttpPrincipal | undefined {
    return this.principals.get(req)
  }

  /** The address a request came from, as seen by the outermost machine that you trust. */
  clientIp(req: IncomingMessage): string {
    const forwarded = this.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)?.trim() : undefined
    return (forwarded || req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '')
  }

  isHttps(req: IncomingMessage): boolean {
    return this.trustProxy && String(req.headers['x-forwarded-proto'] ?? '').split(',').at(-1)?.trim() === 'https'
  }

  /**
   * False when another website's page sent the request. The browser itself says so in `Sec-Fetch-Site`, which no page can
   * change. It knows the address that the owner sees, also where a proxy of theirs ends https and gives on another host.
   * A browser that doesn't say it, as without https, names the page, and then its host has to be the one that was asked.
   */
  isSameOrigin(req: IncomingMessage): boolean {
    const site = req.headers['sec-fetch-site']
    if (site !== undefined && site !== 'none') return site === 'same-origin'
    const page = req.headers.origin ?? req.headers.referer
    if (page === undefined) {
      // Native clients can omit Origin. A browser on another site cannot send JSON without a CORS preflight.
      if (site !== undefined) return false
      if (req.method === 'GET') return req.headers.cookie === undefined
      return req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json'
    }
    if (!URL.canParse(page)) return false
    const { host, protocol, origin, username, password } = new URL(page)
    if (username || password || (req.headers.origin !== undefined && page !== origin)) return false
    // Whoever sits in the network can make up a page without https, but none with it.
    const mayUseHttp = req.headers['x-forwarded-proto'] === undefined || (this.trustProxy && !this.isHttps(req))
    return host === req.headers.host && (protocol === 'https:' || (protocol === 'http:' && mayUseHttp))
  }

  /** Cut every open answer of a principal, such as a live stream on a device that was removed. */
  disconnect(principalId: string): void {
    for (const [res, principal] of this.openAnswers) {
      if (principal.id === principalId) res.destroy()
    }
  }

  /** Register an exact or prefix HTTP route. */
  register(spec: HttpRouteSpec): Disposer {
    this.routes.push(spec)
    return () => {
      const idx = this.routes.indexOf(spec)
      if (idx >= 0) this.routes.splice(idx, 1)
    }
  }

  /** Register an address for lines that stay open. */
  registerSocket<T>(spec: SocketRouteSpec<T>): Disposer {
    const erased = spec as SocketRouteSpec<unknown>
    this.sockets.push(erased)
    return () => {
      const at = this.sockets.indexOf(erased)
      if (at >= 0) this.sockets.splice(at, 1)
    }
  }
  private socketFor(req: IncomingMessage): SocketRouteSpec<unknown> | undefined {
    const [path] = (req.url ?? '').split('?')
    return this.sockets.find(spec => spec.path === path)
  }
  private openSocket(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => undefined)
    const refuse = (status: string): void => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      // Whoever isn't let in and keeps their end open would hold it forever, and this server could never stop.
      setTimeout(() => { socket.destroy() }, TO_LEAVE_MS).unref()
    }
    const spec = this.socketFor(req)
    if (spec === undefined) { refuse('404 Not Found'); return }
    // Only a page in a browser says where it comes from, and no other website may speak here.
    if (!this.isSameOrigin(req)) { refuse('403 Forbidden'); return }
    const who = spec.signIn(req)
    if (who === undefined) { refuse('401 Unauthorized'); return }
    const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map(name => name.trim())
    if (!asksForSocket(req) || !offered.includes(spec.protocol)) { refuse('426 Upgrade Required'); return }
    socket.write(socketAnswer(req.headers['sec-websocket-key'] ?? '', spec.protocol))
    const line = new ServerSocket(socket, spec.limits)
    this.lines.add(line)
    const ears = spec.open(line, who)
    line.listen({ heard: (message) => { ears.heard(message) }, closed: () => { this.lines.delete(line); ears.closed() } }, head)
  }

  /** Start listening on the configured host and port. */
  async listen(): Promise<void> {
    if (this.server !== undefined) return
    // Some programs offer another protocol with each plain request. They get their plain answer (from Node 24.9 on).
    const options: object = { shouldUpgradeCallback: (req: IncomingMessage) => this.socketFor(req) !== undefined }
    const srv = createServer(options, (req, res) => {
      void this.handleIncoming(req, res).catch(() => { res.destroy() })
    })
    srv.on('upgrade', (req, socket, head) => { try { this.openSocket(req, socket, head) } catch { socket.destroy() } })
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject)
      srv.listen(this.requestedPort, this.host, () => {
        srv.removeListener('error', reject)
        resolve()
      })
    })
    const addr = srv.address()
    this.actualPort = typeof addr === 'object' && addr !== null ? addr.port : this.requestedPort
    this.server = srv
  }

  /** Close the HTTP server and release the listening socket. */
  async close(): Promise<void> {
    const srv = this.server
    this.server = undefined
    this.actualPort = undefined
    if (srv === undefined) return
    if (this.watchTimer !== undefined) clearInterval(this.watchTimer)
    this.watchTimer = undefined
    for (const line of this.lines) line.close(1001, 'Nyx stops.')
    // Live streams never end by themselves, so give the others a moment and then cut what is left.
    const cut = setTimeout(() => { srv.closeAllConnections() }, 1000)
    cut.unref()
    await new Promise<void>((resolve, reject) => {
      srv.close((err) => {
        clearTimeout(cut)
        if (err !== undefined && err !== null) reject(err)
        else resolve()
      })
    })
  }

  private authenticateWithVia(req: IncomingMessage): { readonly principal: HttpPrincipal; readonly via: 'bearer' | 'cookie' } | undefined {
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization?.trim() ?? '')?.[1]?.trim()
    const cookie = parseCookieHeader(req.headers.cookie)[SESSION_COOKIE]
    if (this.authenticator !== undefined) {
      if (bearer !== undefined) {
        const byBearer = this.authenticator.authenticate({ bearer }, req)
        if (byBearer !== undefined) return { principal: byBearer, via: 'bearer' }
      }
      if (cookie !== undefined) {
        const byCookie = this.authenticator.authenticate({ cookie }, req)
        if (byCookie !== undefined) return { principal: byCookie, via: 'cookie' }
      }
      return undefined
    }
    if (bearer !== undefined && safeEqualString(bearer, this.authTokenValue)) {
      return { principal: { id: 'launch-token', name: 'launch token' }, via: 'bearer' }
    }
    if (cookie !== undefined && safeEqualString(cookie, this.authTokenValue)) {
      return { principal: { id: 'launch-token', name: 'launch token' }, via: 'cookie' }
    }
    return undefined
  }

  /** Who is asking, by the authenticator that is in charge. */
  authenticate(req: IncomingMessage): HttpPrincipal | undefined {
    return this.authenticateWithVia(req)?.principal
  }

  /** The static token, for a server without an authenticator. Guessing it is slowed down per address. */
  private checkLaunchToken(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: string,
  ): { readonly principal: HttpPrincipal; readonly via: 'bearer' | 'cookie' | 'query' } | undefined {
    const ip = this.clientIp(req)
    const now = Date.now()
    const failures = this.failedAuth.get(ip)
    if (failures !== undefined && now - failures.windowStart < 60_000 && failures.count >= this.maxFailedAuthPerMinute) {
      writeJson(res, 429, { ok: false, error: 'too_many_failed_auth_attempts' }, { 'retry-after': '60' })
      return undefined
    }
    const queryToken = method === 'GET' ? url.searchParams.get('token') : null
    if (queryToken !== null && safeEqualString(queryToken, this.authTokenValue)) {
      this.failedAuth.delete(ip)
      const secureFlag = this.isHttps(req) ? '; Secure' : ''
      res.setHeader('set-cookie', `${SESSION_COOKIE}=${encodeURIComponent(this.authTokenValue)}; HttpOnly; SameSite=Strict; Path=/${secureFlag}`)
      return { principal: { id: 'launch-token', name: 'launch token' }, via: 'query' }
    }
    const verified = this.authenticateWithVia(req)
    if (verified !== undefined) {
      this.failedAuth.delete(ip)
      return verified
    }
    if (failures === undefined || now - failures.windowStart >= 60_000) {
      if (this.failedAuth.size >= 1024) {
        const oldest = this.failedAuth.keys().next().value
        if (oldest !== undefined) this.failedAuth.delete(oldest)
      }
      this.failedAuth.set(ip, { count: 1, windowStart: now })
    } else {
      failures.count += 1
    }
    return undefined
  }

  /** Keep track of a signed-in request until its answer ends, so that it can be cut. */
  private follow(req: IncomingMessage, res: ServerResponse, principal: HttpPrincipal): void {
    this.principals.set(req, principal)
    this.openAnswers.set(res, principal)
    res.once('close', () => { this.openAnswers.delete(res) })
    if (this.authenticator === undefined || this.watchTimer !== undefined) return
    // A device can also be removed from the command line, which is another process.
    this.watchTimer = setInterval(() => {
      const auth = this.authenticator
      if (auth === undefined) return
      for (const [open, owner] of this.openAnswers) {
        try {
          if (!auth.isCurrent(owner)) open.destroy()
        } catch {
          open.destroy()
        }
      }
    }, 5000)
    this.watchTimer.unref()
  }

  private async handleIncoming(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Private by default, including downloads, redirects and errors. Static assets set their own policy.
    res.setHeader('cache-control', 'no-store')
    res.setHeader('referrer-policy', 'no-referrer')
    res.setHeader('x-content-type-options', 'nosniff')
    const rawUrl = req.url ?? '/'
    let url: URL
    try {
      url = new URL(rawUrl, this.baseUrl)
    } catch {
      writeJson(res, 400, { ok: false, error: 'invalid_url' })
      return
    }
    const pathname = url.pathname
    const method = (req.method ?? 'GET').toUpperCase()

    const exact = this.routes.find(r =>
      r.kind === 'exact'
      && r.path === pathname
      && (r.method === undefined || r.method.toUpperCase() === method),
    )
    const matched = exact ?? this.routes
      .filter(r => r.kind === 'prefix' && pathname.startsWith(r.path) && (r.method === undefined || r.method.toUpperCase() === method))
      .sort((a, b) => b.path.length - a.path.length)[0]

    // A program whose line didn't open asks here why.
    const socket = matched === undefined ? this.socketFor(req) : undefined
    if (socket !== undefined) {
      const isKnown = socket.signIn(req) !== undefined
      writeJson(res, isKnown ? 426 : 401, { ok: false, error: isKnown ? 'upgrade_required' : 'unauthorized' })
      return
    }
    if (matched === undefined) {
      writeJson(res, 404, { ok: false, error: 'not_found', path: pathname })
      return
    }
    if (matched.auth === 'required') {
      const verified = this.authenticator === undefined
        ? this.checkLaunchToken(req, res, url, method)
        : this.authenticateWithVia(req)
      if (verified === undefined) {
        if (res.writableEnded) return
        const isVisit = method === 'GET' && String(req.headers.accept ?? '').includes('text/html')
        if (isVisit && this.authenticator?.onSignedOutVisit?.(req, res, url) === true) return
        writeJson(res, 401, { ok: false, error: 'unauthorized' })
        return
      }
      const changesSomething = method !== 'GET' && method !== 'HEAD'
      if (changesSomething && verified.via !== 'bearer' && !this.isSameOrigin(req)) {
        writeJson(res, 403, { ok: false, error: 'other_website' })
        return
      }
      this.follow(req, res, verified.principal)
    }
    try {
      await matched.handler(req, res, url)
    } catch {
      if (!res.headersSent) {
        // Unexpected exceptions can include credentials, file names and upstream response bodies.
        writeJson(res, 500, { ok: false, error: 'internal_error' })
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  }
}

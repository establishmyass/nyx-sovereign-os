/**
 * Zero-dependency Node 24 HTTP & SSE server with timing-safe token/cookie auth
 * and HMAC-SHA256 webhook verification helpers.
 * @module @nyx-os/kernel/http
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Disposer } from './kernel.ts'

export type RouteHandler = (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void> | void

export interface HttpRouteSpec {
  readonly method?: string
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly auth: 'required' | 'anonymous'
  readonly handler: RouteHandler
}

export interface SseStreamHandle {
  send(event: string, data: unknown): void
  comment(text: string): void
  close(): void
}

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
  if (signatureHeader !== undefined && signatureHeader.trim().length > 0) {
    const provided = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase()
    const expected = createHmac('sha256', cleanSecret).update(rawBody).digest('hex').toLowerCase()
    if (safeEqualString(provided, expected)) return true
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
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders()
  return {
    send(event: string, data: unknown): void {
      if (res.writableEnded) return
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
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
    out[key] = decodeURIComponent(val)
  }
  return out
}

/** Shared HTTP server hosting Nyx OS Cockpit, APIs, webhooks, and bridge endpoints. */
export class NyxHttpServer {
  private readonly host: string
  private readonly requestedPort: number
  private readonly authTokenValue: string
  private readonly maxFailedAuthPerMinute: number
  private readonly failedAuth = new Map<string, { count: number; windowStart: number }>()
  private readonly routes: HttpRouteSpec[] = []
  private server: Server | undefined
  private actualPort: number | undefined

  constructor(options: {
    readonly host?: string
    readonly port?: number
    readonly authToken?: string
    readonly maxFailedAuthPerMinute?: number
  } = {}) {
    this.host = options.host ?? '127.0.0.1'
    this.requestedPort = options.port ?? 3080
    this.maxFailedAuthPerMinute = Math.max(1, Math.floor(options.maxFailedAuthPerMinute ?? 25))
    const provided = options.authToken ?? process.env.NYX_AUTH_TOKEN ?? process.env.SOVEREIGN_AUTH_TOKEN
    this.authTokenValue = provided !== undefined && provided.trim().length > 0
      ? provided.trim()
      : randomBytes(32).toString('base64url')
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

  /** Register an exact or prefix HTTP route. */
  register(spec: HttpRouteSpec): Disposer {
    this.routes.push(spec)
    return () => {
      const idx = this.routes.indexOf(spec)
      if (idx >= 0) this.routes.splice(idx, 1)
    }
  }

  /** Start listening on the configured host and port. */
  async listen(): Promise<void> {
    if (this.server !== undefined) return
    const srv = createServer((req, res) => {
      void this.handleIncoming(req, res)
    })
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
    await new Promise<void>((resolve, reject) => {
      srv.close((err) => {
        if (err !== undefined && err !== null) reject(err)
        else resolve()
      })
    })
  }

  private isAuthorized(req: IncomingMessage, url: URL, res: ServerResponse): boolean {
    const qToken = url.searchParams.get('token')
    if (qToken !== null && safeEqualString(qToken, this.authTokenValue)) {
      res.setHeader(
        'set-cookie',
        `nyx_session=${encodeURIComponent(this.authTokenValue)}; HttpOnly; SameSite=Strict; Path=/`,
      )
      return true
    }
    const auth = req.headers.authorization
    if (typeof auth === 'string') {
      const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
      if (match?.[1] !== undefined && safeEqualString(match[1].trim(), this.authTokenValue)) {
        return true
      }
    }
    const cookies = parseCookieHeader(req.headers.cookie)
    const cookieTok = cookies.nyx_session
    if (cookieTok !== undefined && safeEqualString(cookieTok, this.authTokenValue)) {
      return true
    }
    return false
  }

  private async handleIncoming(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '/'
    const url = new URL(rawUrl, this.baseUrl)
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

    if (matched === undefined) {
      writeJson(res, 404, { ok: false, error: 'not_found', path: pathname })
      return
    }
    const clientIp = req.socket.remoteAddress ?? 'unknown'
    if (matched.auth === 'required') {
      const now = Date.now()
      const rec = this.failedAuth.get(clientIp)
      if (rec !== undefined && now - rec.windowStart < 60_000 && rec.count >= this.maxFailedAuthPerMinute) {
        writeJson(res, 429, { ok: false, error: 'too_many_failed_auth_attempts' }, { 'retry-after': '60' })
        return
      }
      if (!this.isAuthorized(req, url, res)) {
        if (rec === undefined || now - rec.windowStart >= 60_000) {
          if (this.failedAuth.size >= 1024) {
            const firstKey = this.failedAuth.keys().next().value
            if (firstKey !== undefined) this.failedAuth.delete(firstKey)
          }
          this.failedAuth.set(clientIp, { count: 1, windowStart: now })
        } else {
          rec.count += 1
        }
        writeJson(res, 401, { ok: false, error: 'unauthorized' })
        return
      }
      if (rec !== undefined) {
        this.failedAuth.delete(clientIp)
      }
    }
    try {
      await matched.handler(req, res, url)
    } catch (error) {
      if (!res.headersSent) {
        writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  }
}

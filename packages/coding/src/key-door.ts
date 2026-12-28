/**
 * The door for the keys of coding agents. Such a program gets a token that counts for one job, and the address of this
 * door. Only here the owner's key takes the place of the token, and only on the way to the provider that it is for.
 * @module @nyx-os/coding/key-door
 */

import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { guardedFetch, scopedEgressPort, type SettingsStore } from '@nyx-os/kernel'
import type { CodingAgent } from '@nyx-os/slots'
import type { InsideAddress, Workspace } from '@nyx-os/workspace'
import { canMeter, quote } from './meter.ts'

const MAX_REQUEST_BYTES = 4_000_000
const MAX_RECEIPT_BYTES = 16_000_000
export type Reserve = (maximum: number) => ((actual: number) => void) | undefined

async function readBody(req: IncomingMessage): Promise<unknown> {
  const bytes: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const part = chunk as Buffer
    size += part.length
    if (size > MAX_REQUEST_BYTES) { req.resume(); return undefined }
    bytes.push(part)
  }
  try { return JSON.parse(Buffer.concat(bytes).toString('utf8')) as unknown } catch { return undefined }
}

const NOT_BACK = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'set-cookie', 'upgrade'])

export interface Pass {
  readonly address: string
  readonly token: string
  readonly problem?: string
  /** The job is over. The token counts for nothing from now on, and what is still on its way stops. */
  close(): void
}
interface Known {
  readonly id: string
  readonly provider: NonNullable<CodingAgent['provider']>
  readonly key: string
  readonly over: AbortController
  readonly reserve: Reserve | undefined
  active: number
  uncertain: boolean
  problem: string
}

const tokenOf = ({ headers, url = '' }: IncomingMessage): string => String(headers['x-api-key'] ?? headers['x-goog-api-key'] ?? /^Bearer\s+(\S+)$/i.exec(headers.authorization ?? '')?.[1] ?? /[?&]key=([^&]+)/.exec(url)?.[1] ?? '')

export class KeyDoor {
  private readonly settings: SettingsStore | undefined
  private readonly workspace: Workspace
  private readonly server: Server
  private readonly known = new Map<string, Known>()
  private inside: InsideAddress | undefined

  constructor(workspace: Workspace, settings?: SettingsStore) {
    this.settings = settings
    this.workspace = workspace
    this.server = createServer((req, res) => {
      this.give(req, res).catch(() => {
        if (res.headersSent) { res.destroy(); return }
        // The provider's own words never come this way, and neither does the key.
        this.refuse(res, 502, 'The provider could not complete this request.')
      })
    }).on('upgrade', (_req, line) => { line.end('HTTP/1.1 426 Upgrade Required\r\nconnection: close\r\ncontent-length: 0\r\n\r\n') })
    // Bound incoming requests separately from the longer provider response timeout.
    this.server.requestTimeout = 60_000
  }

  /** @returns undefined for a sign-in without a key */
  open({ provider, name, id }: CodingAgent, key: string, reserve?: Reserve): Pass | undefined {
    if (key === '') return undefined
    if (provider === undefined || !canMeter(provider)) throw new Error(`${name} needs a metered provider. It cannot receive a paid key directly.`)
    this.inside ??= this.workspace.serveInside?.((line) => { this.server.emit('connection', line) })
    if (this.inside === undefined) throw new Error(`The workspace has no door for keys right now, and ${name} gets none itself. Try it again in a minute.`)
    const token = `nyx_${randomBytes(30).toString('base64url')}`
    const over = new AbortController()
    const entry = { id, provider, key, over, reserve, active: 0, uncertain: false, problem: '' }
    this.known.set(token, entry)
    return {
      address: this.inside.address, token,
      get problem() { return entry.problem },
      close: () => {
        this.known.delete(token)
        over.abort()
        // The workspace pre-opens a pool of lines. Keep that pool until service shutdown so a continuation
        // cannot receive a stale line from a just-closed pool. Requests still need a live per-job token.
      },
    }
  }

  private refuse(res: ServerResponse, status: number, message: string): void {
    res.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
    res.end(JSON.stringify({ type: 'error', error: { type: status === 401 ? 'authentication_error' : 'invalid_request_error', message } }))
  }

  private async give(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Every program in the workspace can come here. Only the one with the token is meant.
    const known = this.known.get(tokenOf(req))
    if (known === undefined) { this.refuse(res, 401, 'This door knows no such token.'); return }
    const { provider: { origin, allows, header }, key, over } = known
    const url = URL.canParse(req.url ?? '', origin) ? new URL(req.url ?? '', origin) : undefined
    const path = req.url?.split('?', 1)[0]
    if (url?.origin !== new URL(origin).origin || !path || path.includes('%') || path !== url.pathname || !allows(req.method ?? '', path)) {
      this.refuse(res, 404, 'This key is only for the AI of its provider.')
      return
    }
    if (known.active >= 4) { this.refuse(res, 429, 'Too many active requests for this job.'); return }
    known.active++
    res.once('close', () => { known.active-- })
    url.searchParams.delete('key')
    // Only model listings are free. Neither custom headers nor query parameters may enable a paid feature.
    const listing = req.method === 'GET' && (path === '/v1/models' || (header === 'x-goog-api-key' && /^\/v1(?:beta|alpha)?\/models(?:\/[\w.-]+)?$/.test(path)))
    const sse = header === 'x-goog-api-key' && path.endsWith(':streamGenerateContent')
    if (url.search && !(header === 'x-api-key' && url.search === '?beta=true') && !(sse && url.search === '?alt=sse')) { this.refuse(res, 400, 'Unknown provider options.'); return }
    url.search = sse ? '?alt=sse' : ''
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (header === 'x-api-key') headers['anthropic-version'] = '2023-06-01'
    headers[header] = header === 'authorization' ? `Bearer ${key}` : key
    const gone = new AbortController()
    res.once('close', () => { gone.abort() })
    const signal = AbortSignal.any([over.signal, gone.signal, AbortSignal.timeout(600_000)])
    const body = req.method === 'POST' ? await readBody(req) : undefined
    const bill = quote(known.provider, path, body)
    if (!listing && (!bill || !known.reserve || known.uncertain)) {
      known.problem = 'This request has no verified spending limit. Use standard text generation on a listed model or a subscription.'
      this.refuse(res, 403, known.problem)
      return
    }
    const routerPort = await scopedEgressPort('workspace', known.id, this.settings)
    signal.throwIfAborted()
    const settle = bill && known.reserve?.(bill.maximum)
    if (bill && !settle) {
      known.problem = 'The full input window and output allowance would exceed the remaining job budget.'
      this.refuse(res, 402, known.problem)
      return
    }
    // Any interruption after this point leaves the full reservation in place.
    let settled = false
    res.once('close', () => { if (bill && !settled) known.uncertain = true })
    const init = {
      method: req.method ?? 'GET', headers, redirect: 'manual' as const, signal,
      ...(bill ? { body: JSON.stringify(bill.payload) } : {}),
    }
    const answer = routerPort === 0 ? await fetch(url, init) : await guardedFetch(url, { ...init, routerPort })
    // A provider doesn't lead elsewhere, and the key goes nowhere else.
    if (answer.status >= 300 && answer.status < 400) { await answer.body?.cancel(); this.refuse(res, 502, 'The provider points to another address.'); return }
    res.writeHead(answer.status, Object.fromEntries([...answer.headers].filter(([name]) => !NOT_BACK.has(name))))
    if (answer.body === null) { res.end(); return }
    const source = Readable.fromWeb(answer.body as Parameters<typeof Readable.fromWeb>[0])
    if (!bill || !settle || answer.status !== 200) { await pipeline(source, res); return }
    // Stream immediately but release a hold only after the entire provider response has arrived.
    const received: Buffer[] = []
    let size = 0
    await pipeline(source, new Transform({
      transform(chunk: Buffer, _encoding, next) {
        size += chunk.length
        if (size > MAX_RECEIPT_BYTES) { next(new Error('Provider response too large.')); return }
        received.push(chunk)
        next(null, chunk)
      },
      flush(next) {
        try {
          const used = bill.receipt(Buffer.concat(received).toString('utf8'))
          if (!signal.aborted && used !== undefined) { settle(used); settled = true }
          next()
        } catch (error) { next(error as Error) }
      },
    }), res)
  }

  close(): void {
    for (const { over } of this.known.values()) over.abort()
    this.known.clear()
    this.inside?.close()
    this.inside = undefined
    this.server.closeAllConnections()
  }
}

/**
 * The door for the keys of coding agents. Such a program gets a token that counts for one job, and the address of this
 * door. Only here the owner's key takes the place of the token, and only on the way to the provider that it is for.
 * @module @nyx-os/coding/key-door
 */

import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { CodingAgent } from '@nyx-os/slots'
import type { InsideAddress, Workspace } from '@nyx-os/workspace'

/** What the agent says stays here when it is about the line, about who it is, or about packing that this door undoes. */
const NOT_ON = new Set(['host', 'connection', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'accept-encoding', 'authorization', 'x-api-key', 'x-goog-api-key', 'cookie', 'expect'])
const NOT_BACK = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'set-cookie', 'upgrade'])

export interface Pass {
  readonly address: string
  readonly token: string
  /** The job is over. The token counts for nothing from now on, and what is still on its way stops. */
  close(): void
}
interface Known {
  readonly provider: NonNullable<CodingAgent['provider']>
  readonly key: string
  readonly over: AbortController
}

const tokenOf = ({ headers, url = '' }: IncomingMessage): string => String(headers['x-api-key'] ?? headers['x-goog-api-key'] ?? /^Bearer\s+(\S+)$/i.exec(headers.authorization ?? '')?.[1] ?? /[?&]key=([^&]+)/.exec(url)?.[1] ?? '')

export class KeyDoor {
  private readonly workspace: Workspace
  private readonly server: Server
  private readonly known = new Map<string, Known>()
  private inside: InsideAddress | undefined

  constructor(workspace: Workspace) {
    this.workspace = workspace
    this.server = createServer((req, res) => {
      this.give(req, res).catch((error: unknown) => {
        if (res.headersSent) { res.destroy(); return }
        // The provider's own words never come this way, and neither does the key.
        this.refuse(res, 502, `The provider can't be reached: ${error instanceof Error ? error.message : String(error)}`)
      })
    }).on('upgrade', (_req, line) => { line.end('HTTP/1.1 426 Upgrade Required\r\nconnection: close\r\ncontent-length: 0\r\n\r\n') })
    // The answer of a model can take long.
    this.server.requestTimeout = 0
  }

  /** @returns undefined for an agent that can only take the key itself */
  open({ provider, name }: CodingAgent, key: string): Pass | undefined {
    if (provider === undefined || key === '') return undefined
    this.inside ??= this.workspace.serveInside?.((line) => { this.server.emit('connection', line) })
    if (this.inside === undefined) throw new Error(`Her workspace has no door for keys right now, and ${name} gets none itself. Try it again in a minute.`)
    const token = `nyx_${randomBytes(30).toString('base64url')}`
    const over = new AbortController()
    this.known.set(token, { provider, key, over })
    return {
      address: this.inside.address, token,
      close: () => {
        this.known.delete(token)
        over.abort()
        if (this.known.size > 0) return
        this.inside?.close()
        this.inside = undefined
      },
    }
  }

  private refuse(res: ServerResponse, status: number, message: string): void {
    res.writeHead(status, { 'content-type': 'application/json', connection: 'close' })
    res.end(JSON.stringify({ type: 'error', error: { type: status === 401 ? 'authentication_error' : 'invalid_request_error', message } }))
  }

  private async give(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Every program in her workspace can come here. Only the one with the token is meant.
    const known = this.known.get(tokenOf(req))
    if (known === undefined) { this.refuse(res, 401, 'This door knows no such token.'); return }
    const { provider: { origin, paths, header }, key, over } = known
    const url = URL.canParse(req.url ?? '', origin) ? new URL(req.url ?? '', origin) : undefined
    if (url?.origin !== new URL(origin).origin || !paths.some(path => url.pathname.startsWith(path))) { this.refuse(res, 404, 'This key is only for the AI of its provider.'); return }
    url.searchParams.delete('key')
    const headers: Record<string, string> = Object.fromEntries(Object.entries(req.headers).flatMap(([name, value]) => NOT_ON.has(name) || value === undefined ? [] : [[name, String(value)]]))
    headers[header] = header === 'authorization' ? `Bearer ${key}` : key
    const gone = new AbortController()
    res.once('close', () => { gone.abort() })
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
    const answer = await fetch(url, {
      method: req.method ?? 'GET', headers, redirect: 'manual', signal: AbortSignal.any([over.signal, gone.signal]),
      ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: 'half' } : {}),
    } as RequestInit)
    // A provider doesn't lead elsewhere, and the key goes nowhere else.
    if (answer.status >= 300 && answer.status < 400) { await answer.body?.cancel(); this.refuse(res, 502, 'The provider points to another address.'); return }
    res.writeHead(answer.status, Object.fromEntries([...answer.headers].filter(([name]) => !NOT_BACK.has(name))))
    if (answer.body === null) { res.end(); return }
    await pipeline(Readable.fromWeb(answer.body as Parameters<typeof Readable.fromWeb>[0]), res)
  }

  close(): void {
    for (const { over } of this.known.values()) over.abort()
    this.known.clear()
    this.inside?.close()
    this.inside = undefined
    this.server.closeAllConnections()
  }
}

/**
 * Talks to plugins by the Model Context Protocol: to a service on the internet, or to a program that the workspace starts.
 * Keys stand in the settings of a plugin only as `{{secret:NAME}}`.
 * @module @nyx-os/forge/mcp
 */

import { NYX_VERSION } from '@nyx-os/slots'
import type { Readable } from 'node:stream'
import type { ProgramToStart, RunningProgram } from '@nyx-os/workspace'
import { isAtHome } from './checks.ts'

export type McpTransportKind = 'stdio' | 'http'

export interface McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

export interface McpServerConfig {
  /** The name that the owner sees. */
  readonly label?: string
  /** The owner signed in for it, so its token runs out and is renewed. */
  readonly isSignedIn?: boolean
  /** False when she added it herself. The owner's own may also lie in their network. */
  readonly isOwnersChoice?: boolean
  /** The owner lets this program run beside her instead of in the workspace, because it needs their own network. It can then read her memory and keys too, so only the app sets this and never she. */
  readonly isBesideHer?: boolean
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly timeoutMs?: number
}

export interface McpServerRecord {
  readonly name: string
  readonly transport: McpTransportKind
  readonly config: McpServerConfig
  readonly enabled: boolean
  /** As the owner accepted them. She knows only these. */
  readonly tools: readonly McpToolDescriptor[]
  /** What the plugin offers now, when that isn't the same. It waits for the owner. */
  readonly waiting?: readonly McpToolDescriptor[] | undefined
  readonly lastSyncAt: number
  readonly lastError: string
}

// Last handshake-based revision. 2026-07-28 has no initialize, initialized or session id.
export const MCP_PROTOCOL_VERSION = '2025-11-25'
const PREVIOUS_VERSION = '2025-06-18'
const SECRET_REF_RE = /\{\{secret:([A-Z0-9_]+)\}\}/g

export function resolveSecretRefs(
  template: string,
  resolveSecret: (name: string) => string | undefined,
): string {
  return template.replace(SECRET_REF_RE, (_m, varName: string) => resolveSecret(varName) ?? '')
}

/** The first thing that she says to a plugin. */
export const HELLO = { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'nyx-os', version: NYX_VERSION } }

/** An older server may select its own version. Some instead reject the greeting outright.
 * Only the greeting can be repeated here, never a tool call. */
async function handshake(send: (hello: typeof HELLO) => Promise<unknown>): Promise<string> {
  const reply = await send(HELLO).catch((error: unknown) => {
    if (!(error instanceof Error) || (error instanceof PluginHttpError && error.status !== 400) ||
        !/(?:unsupported|invalid|not supported|expected|unknown).*version|version.*(?:unsupported|invalid|not supported|expected|unknown)/i.test(error.message)) throw error
    return send({ ...HELLO, protocolVersion: PREVIOUS_VERSION })
  })
  const selected = (reply as { protocolVersion?: unknown } | undefined)?.protocolVersion
  // Programs from before sometimes return an empty initialize result.
  if (selected === undefined) return PREVIOUS_VERSION
  if (typeof selected === 'string' && [MCP_PROTOCOL_VERSION, PREVIOUS_VERSION, '2025-03-26', '2024-11-05'].includes(selected)) return selected
  throw new Error(`This plugin needs a different MCP version. Nyx supports the initialization handshake through ${MCP_PROTOCOL_VERSION}.`)
}

function normalizeTools(raw: unknown): McpToolDescriptor[] {
  const obj = typeof raw === 'object' && raw !== null ? raw as { tools?: unknown[] } : {}
  const list = Array.isArray(obj.tools) ? obj.tools : []
  const out: McpToolDescriptor[] = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    if (name.length === 0) continue
    const description = typeof rec.description === 'string' ? rec.description : ''
    const inputSchema = typeof rec.inputSchema === 'object' && rec.inputSchema !== null && !Array.isArray(rec.inputSchema)
      ? rec.inputSchema as Readonly<Record<string, unknown>>
      : { type: 'object', properties: {} }
    out.push({ name, description, inputSchema })
  }
  return out
}

/** A service answered with something else than what was asked for. `status` says what kind of trouble it is. */
export class PluginHttpError extends Error {
  readonly status: number
  /** What the service says about signing in. */
  readonly challenge: string

  constructor(status: number, method: string, body: string, challenge = '') {
    super(`The plugin answered ${status} to "${method}"${body.trim() === '' ? '' : `: ${body.trim().slice(0, 240)}`}`)
    this.status = status
    this.challenge = challenge
  }
}

interface RpcAnswer { readonly id?: unknown, readonly result?: unknown, readonly error?: { readonly message?: string, readonly code?: number } }

/** A stream stays open after the answer with some services, so the reading ends with the answer. */
async function answerFrom(res: Response, id: number): Promise<RpcAnswer> {
  if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const text = (await res.text()).trim()
    if (text === '') return {}
    const said = JSON.parse(text) as RpcAnswer | RpcAnswer[]
    return Array.isArray(said) ? said.find(item => item.id === id) ?? {} : said
  }
  const decoder = new TextDecoder()
  let rest = ''
  for await (const chunk of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    rest += decoder.decode(chunk, { stream: true })
    const events = rest.split(/\r?\n\r?\n/)
    rest = events.pop() ?? ''
    for (const event of events) {
      const said = answerIn(event, id)
      if (said !== undefined) return said
    }
  }
  return answerIn(rest, id) ?? {}
}

function answerIn(event: string, id: number): RpcAnswer | undefined {
  const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
  if (data === '' || data === '[DONE]') return undefined
  const said = JSON.parse(data) as RpcAnswer
  return said.id === id && ('result' in said || 'error' in said) ? said : undefined
}

const waitFor = (config: McpServerConfig): number => Math.max(1000, Math.min(120_000, config.timeoutMs ?? 30_000))

/** Ask an address, without following a redirect. Only with `isSeen` may a name lead into the owner's network. */
export type Reach = (url: URL, init: { readonly method?: string, readonly headers: Readonly<Record<string, string>>, readonly body?: string, readonly signal: AbortSignal }, isSeen: boolean) => Promise<Response>

/** What a plugin's connection needs from outside. */
export interface PluginDoors {
  readonly resolveSecret: (name: string, plugin: string, legacy: boolean) => string | undefined
  readonly reach: Reach
  /** Start the program of a plugin, in the place that the owner chose for it. */
  readonly startProgram: (program: ProgramToStart, config: McpServerConfig) => Promise<RunningProgram>
  /** Renew the token of a plugin where the owner signed in. False when only the owner can. */
  readonly renew?: ((server: string, isRefused: boolean) => Promise<boolean>) | undefined
}

/** The connection to one service. It says hello once, and again when the service has forgotten it. */
class HttpClient {
  private readonly name: string
  private readonly config: McpServerConfig
  private readonly doors: PluginDoors
  private session: string | undefined
  private version: string | undefined
  private hello: Promise<void> | undefined
  private seq = 0

  private readonly key = (key: string): string | undefined => this.doors.resolveSecret(key, this.name, this.config.isOwnersChoice === undefined)

  constructor(name: string, config: McpServerConfig, doors: PluginDoors) {
    this.name = name
    this.config = config
    this.doors = doors
  }

  async call(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.config.isSignedIn === true) await this.doors.renew?.(this.name, false)
    for (let isAgain = false; ; isAgain = true) {
      const hello = this.hello ??= this.sayHello()
      let [isGreeted, hadSession] = [false, false]
      try {
        await hello
        isGreeted = true
        hadSession = this.session !== undefined
        return await this.send(method, params)
      } catch (error) {
        const status = error instanceof PluginHttpError ? error.status : 0
        // The token ran out before its time.
        const isRenewed = !isAgain && status === 401 && this.config.isSignedIn === true && await this.doors.renew?.(this.name, true) === true
        // It forgot the session. By the protocol that is a 404; some say 400. Other questions may have found that out at the same time.
        const isForgotten = !isAgain && hadSession && (status === 404 || status === 400)
        if ((isRenewed || isForgotten || !isGreeted) && this.hello === hello) this.hello = undefined
        if (!isRenewed && !isForgotten) throw error
      }
    }
  }

  private async sayHello(): Promise<void> {
    this.session = undefined
    this.version = undefined
    this.version = await handshake(hello => this.send('initialize', hello))
    await this.send('notifications/initialized', undefined).catch(() => undefined)
  }

  private async send(method: string, params: Record<string, unknown> | undefined): Promise<unknown> {
    const isNotice = params === undefined
    const id = this.seq += 1
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    for (const [key, value] of Object.entries(this.config.headers ?? {})) headers[key] = resolveSecretRefs(value, this.key)
    if (this.session !== undefined) headers['mcp-session-id'] = this.session
    if (this.version !== undefined) headers['mcp-protocol-version'] = this.version
    const body = JSON.stringify({ jsonrpc: '2.0', ...(isNotice ? {} : { id }), method, ...(isNotice ? {} : { params }) })
    const signal = AbortSignal.timeout(waitFor(this.config))
    let address = new URL(resolveSecretRefs(this.config.url?.trim() ?? '', this.key))
    const isSeen = this.config.isOwnersChoice !== false
    // Without https, everybody on the way reads along. At home that is the owner themselves.
    const hasKey = this.config.isSignedIn === true || Object.keys(this.config.headers ?? {}).length > 0 || /\{\{secret:/.test(this.config.url ?? '')
    if (address.protocol !== 'https:' && hasKey && !await isAtHome(address.hostname)) throw new Error(`The address of this plugin starts with http://, so everybody on the way to ${address.hostname} could read its key. Nothing was sent. Add it again with https://.`)
    let res = await this.doors.reach(address, { method: 'POST', headers, body, signal }, isSeen)
    // Her token goes to the service that the owner chose, and to no other.
    const next = [307, 308].includes(res.status) ? new URL(res.headers.get('location') ?? '', address) : undefined
    if (next?.origin === address.origin) {
      address = next
      res = await this.doors.reach(address, { method: 'POST', headers, body, signal }, isSeen)
    }
    if (!res.ok) throw new PluginHttpError(res.status, method, await res.text().catch(() => ''), res.headers.get('www-authenticate') ?? '')
    this.session = res.headers.get('mcp-session-id') ?? this.session
    if (isNotice) { await res.body?.cancel(); return undefined }
    const said = await answerFrom(res, id)
    if (said.error !== undefined) throw new Error(said.error.message ?? `The plugin refused "${method}".`)
    return said.result
  }
}

interface PooledStdioClient {
  alive: boolean
  call(method: string, params: Record<string, unknown> | undefined, timeoutMs: number): Promise<unknown>
}

/** The longest line that a program may say, and what may wait until it listens. A picture fits. Without an end, either would fill her memory. */
const MOST_AT_ONCE = 30_000_000

/** Cuts what a program says into lines, until one is too long. */
function readLines(from: Readable, onLine: (line: string) => void, onTooLong: () => void): void {
  let [held, size]: [Buffer, number] = [Buffer.alloc(0), 0]
  const keep = (piece: Buffer): void => {
    if (size + piece.length > held.length) held = Buffer.concat([held.subarray(0, size)], 2 * (size + piece.length))
    size += piece.copy(held, size)
  }
  const read = (chunk: Buffer): void => {
    let start = 0
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      keep(chunk.subarray(start, end))
      onLine(held.toString('utf8', 0, size))
      ;[held, size, start] = [Buffer.alloc(0), 0, end + 1]
    }
    keep(chunk.subarray(start))
    if (size <= MOST_AT_ONCE) return
    held = Buffer.alloc(0)
    from.off('data', read).resume()
    onTooLong()
  }
  from.on('data', read)
}

/** @param stop ends the program, also while it still starts */
async function connectProgram(name: string, config: McpServerConfig, doors: PluginDoors, stop: AbortSignal): Promise<PooledStdioClient> {
  const resolveKey = (id: string): string | undefined => doors.resolveSecret(id, name, config.isOwnersChoice === undefined)
  const command = config.command?.trim() ?? ''
  if (command.length === 0) throw new Error('A plugin that is a program needs its command.')
  const timeoutMs = waitFor(config)
  const env = Object.fromEntries(Object.entries(config.env ?? {}).map(([key, value]) => [key, resolveSecretRefs(value, resolveKey)]))
  const args = (config.args ?? []).map(word => resolveSecretRefs(word, resolveKey))
  const child = await doors.startProgram({ name, command, args, env }, config)
  // A program that ends at once closes its ear while she still speaks. What it says instead comes from "exit".
  child.stdin.on('error', () => undefined)
  // What it says before it ends is often the reason. Unread, it would also stop the program some day.
  let lastWords = ''
  child.stderr.on('data', (chunk: Buffer) => { lastWords = (lastWords + chunk.toString('utf8')).slice(-2000) })
  const waiters = new Map<number, {
    resolve: (v: unknown) => void
    reject: (e: Error) => void
  }>()
  let seq = 0
  let alive = true

  const failWaiters = (err: Error): void => {
    alive = false
    for (const w of waiters.values()) w.reject(err)
    waiters.clear()
  }

  readLines(child.stdout, (line) => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    try {
      const msg = JSON.parse(trimmed) as { id?: number; result?: unknown; error?: { code?: number; message?: string } }
      if (typeof msg.id === 'number') {
        const w = waiters.get(msg.id)
        if (w !== undefined) {
          waiters.delete(msg.id)
          if (msg.error !== undefined) {
            w.reject(new Error(msg.error.message ?? 'The plugin refused this.'))
          } else {
            w.resolve(msg.result)
          }
        }
      }
    } catch {
      // Ignore non-JSON diagnostic lines on stdout.
    }
  }, () => {
    failWaiters(new Error('The program of this plugin said more at once than fits, so it was ended.'))
    child.kill()
  })

  const goodbye = (): Error => new Error(stop.aborted ? 'This plugin was removed, changed or switched off in the meantime.' : `The program of this plugin exited. ${lastWords.trim().split('\n').at(-1)?.slice(0, 240) ?? ''}`.trim())
  void child.ended.then(({ problem }) => { failWaiters(problem === undefined || stop.aborted ? goodbye() : new Error(problem)) })

  const call = (method: string, params: Record<string, unknown> | undefined, callTimeoutMs: number): Promise<unknown> => {
    if (!alive || child.stdin.destroyed) {
      return Promise.reject(goodbye())
    }
    if (child.stdin.writableLength > MOST_AT_ONCE) return Promise.reject(new Error('The program of this plugin doesn\'t listen any more. The owner can start it again under Connections, Plugins, with "Try it again".'))
    const id = ++seq
    const line = `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id)
        reject(new Error(`The program of this plugin gave no answer within ${Math.round(callTimeoutMs / 1000)} seconds.`))
      }, callTimeoutMs)
      timer.unref?.()
      waiters.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      child.stdin.write(line, (err) => {
        // It doesn't listen any more. Mostly it is just ending, and then its last words say more than this.
        if (err !== undefined && err !== null) setTimeout(() => { waiters.get(id)?.reject(goodbye()); waiters.delete(id) }, 500).unref()
      })
    })
  }

  const close = (): void => {
    failWaiters(goodbye())
    child.kill()
  }
  stop.addEventListener('abort', close, { once: true })

  try {
    // It was ended while it still started.
    if (stop.aborted) throw goodbye()
    await handshake(hello => call('initialize', hello, timeoutMs))
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    return {
      get alive() { return alive },
      call,
    }
  } catch (error) {
    close()
    throw error
  }
}

/** Share a client during a burst, then release it. An old request cannot evict a replacement. */
export class PluginClients {
  private readonly doors: PluginDoors
  private readonly leases = new Map<string, { users: number, timer?: NodeJS.Timeout }>()
  private readonly services = new Map<string, HttpClient>()
  private readonly programs = new Map<string, { readonly client: Promise<PooledStdioClient>, readonly stop: AbortController }>()

  constructor(doors: PluginDoors, private readonly idleMs = 300_000) {
    this.doors = doors
  }

  /** Every tool that a plugin offers. */
  async tools(name: string, transport: McpTransportKind, config: McpServerConfig): Promise<McpToolDescriptor[]> {
    const found: McpToolDescriptor[] = []
    let cursor: string | undefined
    for (let part = 0; part < 20; part += 1) {
      const said = await this.ask(name, transport, config, 'tools/list', cursor === undefined ? {} : { cursor })
      found.push(...normalizeTools(said))
      const next = (said as { nextCursor?: unknown } | undefined)?.nextCursor
      if (typeof next !== 'string' || next === '' || next === cursor) break
      cursor = next
    }
    return found
  }

  /** Use one of its tools. What it answers comes back as text. */
  async use(name: string, transport: McpTransportKind, config: McpServerConfig, tool: string, args: Record<string, unknown>): Promise<string> {
    return wordsOf(await this.ask(name, transport, config, 'tools/call', { name: tool, arguments: args }))
  }

  /** End the connection to a plugin. What still waits for an answer gets none. */
  evict(name: string): void {
    clearTimeout(this.leases.get(name)?.timer)
    this.leases.delete(name)
    this.services.delete(name)
    this.programs.get(name)?.stop.abort()
    this.programs.delete(name)
  }

  closeAll(): void {
    for (const name of this.leases.keys()) this.evict(name)
    this.services.clear()
    for (const name of this.programs.keys()) this.evict(name)
  }

  private async ask(name: string, transport: McpTransportKind, config: McpServerConfig, method: string, params: Record<string, unknown>): Promise<unknown> {
    const lease: { users: number, timer?: NodeJS.Timeout } = this.leases.get(name) ?? { users: 0 }
    this.leases.set(name, lease)
    clearTimeout(lease.timer)
    lease.users++
    try {
      return await this.dispatch(name, transport, config, method, params)
    } finally {
      if (--lease.users === 0 && this.leases.get(name) === lease) {
        lease.timer = setTimeout(() => {
          if (!lease.users && this.leases.get(name) === lease) this.evict(name)
        }, this.idleMs)
        lease.timer.unref()
      }
    }
  }

  private async dispatch(name: string, transport: McpTransportKind, config: McpServerConfig, method: string, params: Record<string, unknown>): Promise<unknown> {
    if (transport === 'http') {
      const service = this.services.get(name) ?? new HttpClient(name, config, this.doors)
      this.services.set(name, service)
      return service.call(method, params)
    }
    // A program that ended by itself in the meantime is started once more. One that was ended on purpose stays ended.
    for (let isAgain = false; ; isAgain = true) {
      const running = this.programs.get(name) ?? this.start(name, config)
      let program: PooledStdioClient | undefined
      try {
        program = await running.client
        return await program.call(method, params, waitFor(config))
      } catch (error) {
        if (program?.alive === true) throw error
        if (this.programs.get(name) === running) this.programs.delete(name)
        if (program === undefined || isAgain || running.stop.signal.aborted) throw error
      }
    }
  }

  private start(name: string, config: McpServerConfig): { readonly client: Promise<PooledStdioClient>, readonly stop: AbortController } {
    const stop = new AbortController()
    const running = { client: connectProgram(name, config, this.doors, stop.signal), stop }
    this.programs.set(name, running)
    return running
  }
}

/** What a tool answered, as she reads it. A failure that the tool reports is an error here, too. */
function wordsOf(raw: unknown): string {
  const said = typeof raw === 'object' && raw !== null ? raw as { content?: unknown, structuredContent?: unknown, isError?: unknown } : {}
  if (!Array.isArray(said.content)) return typeof raw === 'string' ? raw : JSON.stringify(raw ?? null)
  const parts = said.content.map((item: Record<string, unknown>) => {
    if (typeof item.text === 'string') return item.text
    const inside = item.resource as { text?: unknown, uri?: unknown } | undefined
    if (typeof inside?.text === 'string') return inside.text
    return `[${typeof item.type === 'string' ? item.type : 'something'}${typeof item.uri === 'string' ? ` ${item.uri}` : typeof inside?.uri === 'string' ? ` ${inside.uri}` : ', which can\'t be shown here'}]`
  })
  const words = parts.join('\n').trim() || (said.structuredContent === undefined ? 'Done.' : JSON.stringify(said.structuredContent))
  if (said.isError === true) throw new Error(words)
  return words
}

export function sanitizeMcpSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'srv'
}

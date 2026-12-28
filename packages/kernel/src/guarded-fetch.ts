/**
 * Opens an address on the internet and never one inside the owner's own network.
 *
 * Looking a name up first and opening it afterwards asks twice, and the second answer can be another one. Here the
 * address that was checked is the one that is connected to.
 * @module @nyx-os/kernel/guarded-fetch
 */

import { lookup } from 'node:dns'
import { request as requestPlain, type IncomingMessage } from 'node:http'
import { request as requestTls } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { Readable, type Transform } from 'node:stream'
import { connect as connectTls } from 'node:tls'
import { constants, createBrotliDecompress, createGunzip, createInflate, createInflateRaw } from 'node:zlib'
import { openLine, readWayOut } from './way-out.ts'

const inside = (parts: readonly number[]): boolean => {
  const [a = 0, b = 0, c = 0] = parts
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && (b === 168 || (b === 0 && c === 0))) || (a === 198 && (b === 18 || b === 19))
    // Azure's own service for its servers.
    || parts.join('.') === '168.63.129.16'
}

/** The eight numbers of an IPv6 address, also when its end is written like an IPv4 address. */
function groupsOf(ip: string): number[] {
  const plain = ip.toLowerCase().replace(/%.*$/, '').replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_all, ...four: string[]) => {
    const [a = 0, b = 0, c = 0, d = 0] = four.slice(0, 4).map(Number)
    return `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  })
  const [start = '', end] = plain.split('::')
  const read = (part: string): number[] => part === '' ? [] : part.split(':').map(group => Number.parseInt(group, 16))
  const [first, last] = [read(start), read(end ?? '')]
  return end === undefined ? first : [...first, ...Array.from({ length: Math.max(0, 8 - first.length - last.length) }, () => 0), ...last]
}

/** Loopback, private and local addresses, those of a hosting company for its servers, and IPv6 addresses that stand for one of them. */
export function isBlockedPrivateIp(ip: string): boolean {
  if (isIP(ip) === 4) return inside(ip.split('.').map(Number))
  if (isIP(ip) !== 6) return false
  const groups = groupsOf(ip)
  const [a = 0, b = 0] = groups
  const four = (at: number): boolean => inside([groups[at] ?? 0, groups[at + 1] ?? 0].flatMap(group => [group >> 8, group & 255]))
  // ::1 and ::, IPv4 written as ::ffff:a.b.c.d or ::a.b.c.d, and SIIT ::ffff:0:a.b.c.d
  if (groups.slice(0, 4).every(group => group === 0) && ((groups[4] === 0 && (groups[5] === 0 || groups[5] === 0xffff)) || (groups[4] === 0xffff && groups[5] === 0))) return four(6)
  if (a === 0x64 && b === 0xff9b) return groups[2] !== 0 || four(6)
  if (a === 0x2002) return four(1)
  // Unique local, link local and multicast.
  return (a & 0xfe00) === 0xfc00 || (a & 0xffc0) === 0xfe80 || (a & 0xff00) === 0xff00
}

/** An address that only works inside a network, such as `192.168.1.5`, `nas` or `printer.local`. */
export function isLocalHost(name: string): boolean {
  const host = name.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  return isIP(host) === 0 ? !host.includes('.') || /\.(?:localhost|local|internal|lan|home|intranet|home\.arpa)$/.test(host) : isBlockedPrivateIp(host)
}

const isHostersOwnV4 = (parts: readonly number[]): boolean => {
  const [a = 0, b = 0, c = 0, d = 0] = parts
  return (a === 169 && b === 254)
    || (a === 168 && b === 63 && c === 129 && d === 16)
    || (a === 100 && b === 100 && c === 100 && d === 200)
}

/** Where a hosting company keeps the keys of a server. Nothing of the owner's stands there. */
export const isHostersOwn = (ip: string): boolean => {
  const clean = ip.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '')
  if (isIP(clean) === 4) return isHostersOwnV4(clean.split('.').map(Number))
  if (isIP(clean) !== 6) return false
  const groups = groupsOf(clean)
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0] = groups
  const four = (at: number): boolean => isHostersOwnV4([groups[at] ?? 0, groups[at + 1] ?? 0].flatMap(group => [group >> 8, group & 255]))
  // IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96), and SIIT IPv4-translated (::ffff:0:0:0/96)
  if (a === 0 && b === 0 && c === 0 && d === 0 && ((e === 0 && (f === 0 || f === 0xffff)) || (e === 0xffff && f === 0))) return four(6)
  // NAT64 well-known prefix (64:ff9b::/96) and local-use (64:ff9b:1::/48)
  if (a === 0x64 && b === 0xff9b && ((c === 0 && d === 0 && e === 0 && f === 0) || c === 1)) return four(6)
  // 6to4 (2002::/16)
  if (a === 0x2002) return four(1)
  // AWS IPv6 IMDS (fd00:ec2::/32) and Oracle Cloud IPv6 IMDS (fd20:ce::254)
  if (a === 0xfd00 && b === 0x0ec2) return true
  if (a === 0xfd20 && b === 0x00ce && c === 0 && d === 0 && e === 0 && f === 0 && g === 0 && h === 0x0254) return true
  return false
}

export function guardedLookup(isBlocked: (ip: string) => boolean, ask: typeof lookup = lookup): LookupFunction {
  return (host, options, done) => {
    ask(host, { ...options, all: true }, (error, addresses) => {
      if (error !== null) { done(error, ''); return }
      const bad = addresses.find(item => isBlocked(item.address))
      if (bad !== undefined || addresses.length === 0) {
        done(new Error(`"${host}" leads into a private network, so it wasn't opened.`), '')
        return
      }
      if (options.all === true) done(null, addresses)
      else done(null, addresses[0]?.address ?? '', addresses[0]?.family)
    })
  }
}

/** Many servers forget the end of a packed page. What came counts all the same, as in a browser. */
const ZLIB = { flush: constants.Z_SYNC_FLUSH, finishFlush: constants.Z_SYNC_FLUSH }
const BROTLI = { flush: constants.BROTLI_OPERATION_FLUSH, finishFlush: constants.BROTLI_OPERATION_FLUSH }

async function unpackerFor(encoding: string | null, answer: IncomingMessage): Promise<Transform | undefined> {
  switch (encoding?.trim().toLowerCase()) {
    case 'gzip': case 'x-gzip': return createGunzip(ZLIB)
    case 'br': return createBrotliDecompress(BROTLI)
    case 'deflate': {
      // It comes with a header, or without one. The first byte tells.
      const first = await new Promise<Buffer | undefined>((resolve, reject) => {
        answer.once('data', (chunk: Buffer) => { answer.pause(); answer.unshift(chunk); resolve(chunk) })
        answer.once('end', () => { resolve(undefined) })
        answer.once('error', reject)
      })
      return ((first?.[0] ?? 8) & 15) === 8 ? createInflate(ZLIB) : createInflateRaw(ZLIB)
    }
    default: return undefined
  }
}

export interface GuardedRequest {
  readonly method?: string
  readonly headers: Readonly<Record<string, string>>
  readonly body?: string | Uint8Array<ArrayBuffer>
  readonly signal: AbortSignal
  readonly redirect?: 'manual'
  /** Internal dedicated listener on the existing strict router, never a provider or proxy URL. */
  readonly routerPort?: number
}

/** Like `fetch`, but a redirect comes back as it is, because whoever asks has to check where it leads. */
export async function guardedFetch(url: URL, init: GuardedRequest, isBlocked: (ip: string) => boolean = isBlockedPrivateIp): Promise<Response> {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Only addresses with http or https can be opened.')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  // An address written as a number is never looked up, so it is checked here.
  if (isIP(host) !== 0 && isBlocked(host)) throw new Error(`"${host}" leads into a private network, so it wasn't opened.`)
  // Behind the router nobody here can look a name up. The door that is asked checks where it leads, right when it connects.
  const wayOut = readWayOut()
  const port = init.routerPort
  if (port !== undefined && (!wayOut || !Number.isInteger(port) || port < 18100 || port > 18999)) throw new Error('The assigned network route is unavailable.')
  const isSafe = url.protocol === 'https:'
  const line = wayOut === undefined ? undefined
    : await openLine(port === undefined ? (isBlocked('192.168.0.1') ? wayOut.strict : wayOut.owner) : { host: wayOut.strict.host, port }, { host, port: Number(url.port) || (isSafe ? 443 : 80) }, { signal: init.signal })
  const answer = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = (isSafe ? requestTls : requestPlain)(url, {
      method: init.method ?? 'GET',
      headers: { 'accept-encoding': 'gzip, deflate, br', ...init.headers, ...(init.body === undefined ? {} : { 'content-length': String(Buffer.byteLength(init.body)) }) },
      signal: init.signal,
      // An owner's LAN request must never supply a pooled socket to a public-only request for the same name.
      ...(line === undefined ? { agent: false, lookup: guardedLookup(isBlocked) }
        : { defaultPort: isSafe ? 443 : 80, createConnection: () => isSafe ? connectTls({ socket: line, host, ALPNProtocols: ['http/1.1'], ...(isIP(host) === 0 ? { servername: host } : {}) }) : line }),
    }, resolve)
    request.on('error', reject)
    // Only a page is wanted. Without these two, an odd answer would keep her waiting for ever.
    request.on('upgrade', (_answer, socket) => { socket.destroy(); reject(new Error('This server answers with something that is no page.')) })
    request.on('close', () => { reject(new Error('The connection was closed without an answer.')) })
    request.end(init.body)
  })
  const headers = new Headers()
  for (const [name, value] of Object.entries(answer.headers)) for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item)
  const status = answer.statusCode ?? 500
  if (status === 204 || status === 205 || status === 304 || init.method === 'HEAD') { answer.resume(); return new Response(null, { status, headers }) }
  const unpack = await unpackerFor(headers.get('content-encoding'), answer)
  // An error on the way ends both, so that the reader sees it.
  const body = unpack === undefined ? answer : answer.on('error', error => unpack.destroy(error)).pipe(unpack)
  const response = new Response(Readable.toWeb(body) as ReadableStream<Uint8Array>, { status: status < 200 || status > 599 ? 500 : status, headers })
  // Some sites answer programs with numbers of their own, such as 999.
  if (response.status !== status) Object.defineProperty(response, 'status', { value: status })
  return response
}

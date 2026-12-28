/**
 * The way to the internet for programs behind the walls: a proxy on a socket, in the app itself. It leads to no address
 * inside the owner's own network, and to none of this computer, where Nyx herself answers.
 * @module @nyx-os/workspace/walls/net
 */

import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { BlockList, connect, isIP, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { Duplex } from 'node:stream'
import { INWARD_PORT } from './ports.ts'
import { WayOutError, guardedLookup, isBlockedPrivateIp, openLine, readWayOut } from '@nyx-os/kernel'

const TO_CONNECT_MS = 30_000
/** They speak only about the one line to this proxy (RFC 9110, 7.6.1). */
const ONLY_HERE = new Set(['connection', 'proxy-connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

export interface NetOptions {
  /** Names of Nyx herself, such as the owner's domain. */
  readonly ownHosts?: (() => readonly string[]) | undefined
  /** The socket of the door for keys. Some programs ask a proxy even for their own computer. */
  readonly inward?: string | undefined
  /** Only tests change it. */
  readonly isBlocked?: ((ip: string) => boolean) | undefined
}

class NotThereError extends Error {}

/** An address of this very computer, also one that everybody on the internet can reach. */
export function isThisComputer(ip: string, interfaces = networkInterfaces()): boolean {
  const local = new BlockList()
  for (const addresses of Object.values(interfaces)) {
    for (const { address, family } of addresses ?? []) local.addAddress(address.split('%')[0]!, family === 'IPv6' ? 'ipv6' : 'ipv4')
  }
  return local.check(ip.split('%')[0]!, isIP(ip) === 6 ? 'ipv6' : 'ipv4')
}

/** `example.com:443`, `[2001:db8::1]:443` or `example.com`. */
function readGoal(goal: string, usual: number): { readonly host: string, readonly port: number } | undefined {
  const [, six, name, port] = /^(?:\[([\da-f:.]+)\]|([\w.-]+))(?::(\d{1,5}))?$/i.exec(goal) ?? []
  const host = (six ?? name ?? '').toLowerCase().replace(/\.$/, '')
  return host === '' ? undefined : { host, port: Number(port ?? usual) }
}

export function openNet({ ownHosts, inward, isBlocked = ip => isBlockedPrivateIp(ip) || isThisComputer(ip) }: NetOptions = {}): Server {
  const lineTo = async (goal: { readonly host: string, readonly port: number } | undefined): Promise<Socket> => {
    if (goal === undefined || goal.port < 1 || goal.port > 65_535) throw new NotThereError('This is no address that can be opened.')
    const { host, port } = goal
    if (inward !== undefined && port === INWARD_PORT && ['127.0.0.1', 'localhost'].includes(host)) return connect(inward)
    const isOwn = ownHosts?.().some(own => host === own || host.endsWith(`.${own}`)) === true
    if (isOwn || host === 'localhost' || host.endsWith('.localhost') || (isIP(host) !== 0 && isBlocked(host))) throw new NotThereError(`From the workspace, ${host} can't be reached: it is the Nyx server, this computer or something in the owner's own network.`)
    const wayOut = readWayOut()
    if (wayOut !== undefined) return openLine(wayOut.strict, goal, { timeoutMs: TO_CONNECT_MS })
    return new Promise((resolve, reject) => {
      const line = connect({ host, port, lookup: guardedLookup(isBlocked), timeout: TO_CONNECT_MS }, () => { line.setTimeout(0); line.off('error', reject); resolve(line) })
      line.once('timeout', () => { line.destroy(new Error(`${host} didn't answer.`)) })
      line.once('error', reject)
    })
  }
  /** Something in the owner's network looks the same as something that is forbidden, so nothing can be tried out. */
  const statusOf = (error: unknown): number => error instanceof NotThereError || (error instanceof Error && error.message.includes('private network')) ? 403 : error instanceof WayOutError ? 503 : 502
  const wordsOf = (error: unknown): string => `${error instanceof Error ? error.message : String(error)}\n`

  const forward = async (ask: IncomingMessage, answer: ServerResponse): Promise<void> => {
    const url = URL.canParse(ask.url ?? '') ? new URL(ask.url ?? '') : undefined
    if (url?.protocol !== 'http:') throw new NotThereError('This is the workspace network gateway. It opens whole addresses only.')
    const line = await lineTo(readGoal(url.host, 80))
    const headers = Object.fromEntries(Object.entries(ask.headers).filter(([name]) => !ONLY_HERE.has(name)))
    const far = request({ createConnection: () => line, method: ask.method, path: `${url.pathname}${url.search}`, headers: { ...headers, host: url.host } })
    answer.once('close', () => { far.destroy(); line.destroy() })
    await new Promise<void>((done, failed) => {
      far.once('error', failed)
      far.once('response', (got) => {
        got.once('error', failed)
        // A site can answer with a number that is none, such as 000. That must not end the app.
        try { answer.writeHead(got.statusCode ?? 502, Object.fromEntries(Object.entries(got.headers).filter(([name]) => !ONLY_HERE.has(name)))) } catch (error) { failed(error as Error); far.destroy(); return }
        got.pipe(answer).once('finish', done)
      })
      ask.once('error', failed)
      ask.pipe(far)
    })
  }

  const server = createServer((ask, answer) => {
    forward(ask, answer).catch((error: unknown) => {
      if (answer.headersSent) { answer.destroy(); return }
      answer.writeHead(statusOf(error), { 'content-type': 'text/plain; charset=utf-8' })
      answer.end(wordsOf(error))
    })
  })
  server.on('connect', (ask: IncomingMessage, near: Duplex, head: Buffer) => {
    near.on('error', () => undefined)
    lineTo(readGoal(ask.url ?? '', 443)).then((far) => {
      far.on('error', () => { near.destroy() })
      near.on('close', () => { far.destroy() })
      far.on('close', () => { near.destroy() })
      if (near.destroyed) { far.destroy(); return }
      near.write('HTTP/1.1 200 Connection established\r\n\r\n')
      if (head.length > 0) far.write(head)
      near.pipe(far).pipe(near)
    }, (error: unknown) => {
      const words = wordsOf(error)
      near.end(`HTTP/1.1 ${statusOf(error)} Not opened\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(words)}\r\nConnection: close\r\n\r\n${words}`)
    })
  })
  // A long answer of a site is none of this proxy's business.
  server.requestTimeout = 0
  server.timeout = 0
  // One program must not take every line that the app can have.
  server.maxConnections = 500
  return server
}

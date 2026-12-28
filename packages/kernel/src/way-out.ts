/**
 * The way out through the router in `sidecars/egress`, where the owner turned it on. Then this program has no other way
 * to the internet: each address goes the way that the owner's rules say, and stands still when that way is closed.
 *
 * What the app opens with `fetch` or a WebSocket goes there by itself, through the variables that Node reads for a proxy.
 * That door may lead into the owner's own network, because the app opens there only what the owner set up. Whatever a
 * model or a page named takes the other door, which leads to the internet alone.
 * @module @nyx-os/kernel/way-out
 */

import { Agent, request } from 'node:http'
import type { Socket } from 'node:net'
import { NyxError } from './errors.ts'

interface Place { readonly host: string, readonly port: number }

export interface WayOut {
  /** For addresses that a model, a page or a mail named. */
  readonly strict: Place
  /** For what the owner set up, such as a model at home. */
  readonly owner: Place
  /** Where the router says how it is and takes new rules. */
  readonly socket: string
}

/** Something stayed closed, and nothing went out another way. */
export class WayOutError extends NyxError {
  readonly reason: string
  constructor(words: string, reason: string) {
    super(words, 'WAY_OUT_CLOSED')
    this.reason = reason
  }
}

const readPlace = (address: string | undefined): Place | undefined => {
  if (address === undefined || !address.startsWith('http://')) return undefined
  const { hostname, port } = new URL(address)
  return { host: hostname, port: Number(port) }
}

/** The router, or nothing where this computer goes out by itself. */
export function readWayOut(env: NodeJS.ProcessEnv = process.env): WayOut | undefined {
  const [strict, owner] = [readPlace(env.NYX_EGRESS), readPlace(env.NYX_EGRESS_OWNER)]
  if (strict === undefined) return undefined
  return { strict, owner: owner ?? strict, socket: env.NYX_EGRESS_SOCKET ?? '/run/nyx-egress/router.sock' }
}

/** These lines go to the router itself, so no other proxy may stand before it. */
const agent = new Agent({ keepAlive: false })

/** Ask the router for a line to an address. It comes back open, or the error says in plain words why it stayed closed. */
export function openLine(door: Place, { host, port }: Place, { signal, timeoutMs = 45_000 }: { readonly signal?: AbortSignal, readonly timeoutMs?: number } = {}): Promise<Socket> {
  const goal = `${host.includes(':') ? `[${host}]` : host}:${port}`
  return new Promise((resolve, reject) => {
    const asked = request({ ...door, agent, method: 'CONNECT', path: goal, headers: { host: goal }, timeout: timeoutMs, ...(signal === undefined ? {} : { signal }) })
    asked.once('timeout', () => { asked.destroy(new WayOutError(`The way out didn't answer in time, so ${host} was not opened.`, 'router-away')) })
    asked.once('error', (error) => {
      reject(error instanceof WayOutError || signal?.aborted === true ? error : new WayOutError(`The way out doesn't answer, so ${host} was not opened. Nothing went out another way.`, 'router-away'))
    })
    asked.once('connect', (answer, line, first) => {
      line.setTimeout(0)
      if (answer.statusCode === 200) {
        if (first.length > 0) line.unshift(first as Buffer)
        resolve(line)
        return
      }
      const pieces: Buffer[] = [first as Buffer]
      line.on('data', (piece: Buffer) => { pieces.push(piece) })
      line.once('error', () => { line.destroy() })
      line.setTimeout(2000, () => { line.destroy() })
      line.once('close', () => { reject(new WayOutError(Buffer.concat(pieces).toString('utf8').trim().slice(0, 500) || `${host} was not opened.`, String(answer.headers['x-nyx-way-out'] ?? 'closed'))) })
      line.end()
    })
    asked.end()
  })
}

export class RouterRejectedError extends Error {}

/** Talk to the router: how it is, new rules, a try. The answer is what it says, or its reason why not. */
export function askRouter<T>(socket: string, method: 'GET' | 'PUT' | 'POST', path: string, body?: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const asked = request({ socketPath: socket, agent, method, path, timeout: 60_000, headers: body === undefined ? {} : { 'content-type': 'application/json' } }, (answer) => {
      let said = ''
      answer.setEncoding('utf8')
      answer.on('data', (piece: string) => { said += piece; if (said.length > 4_000_000) answer.destroy(new Error('The way out says too much.')) })
      answer.once('error', reject)
      answer.once('end', () => {
        try {
          const read = JSON.parse(said) as T & { error?: string }
          if (answer.statusCode === 200) resolve(read)
          else if (answer.statusCode === 400) reject(new RouterRejectedError(read.error ?? 'The way out said no.'))
          else reject(new Error(read.error ?? 'The way out said no.'))
        } catch { reject(new Error('The way out said something that can\'t be read.')) }
      })
    })
    asked.once('timeout', () => { asked.destroy(new Error('The way out takes too long to answer.')) })
    asked.once('error', (error: NodeJS.ErrnoException) => { reject(error.code === undefined ? error : new Error('The way out doesn\'t answer. This shows why, on the server: nyx logs egress')) })
    asked.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

/**
 * Which addresses a name has. Behind the router this computer can't ask that itself. For a name that goes through a proxy
 * the router finds none, because the question alone would show where she goes.
 */
export async function lookUpThrough({ socket }: WayOut, name: string): Promise<string[]> {
  const { addresses } = await askRouter<{ addresses: string[] }>(socket, 'GET', `/lookup?name=${encodeURIComponent(name)}`)
  return addresses
}

/**
 * Node only says that a request was cancelled. The router knows why, and then the owner and she read that instead.
 * From version 26 on, Node hands an address without https to the router as it is. Its no then comes as an answer, and
 * would look like one of the site.
 */
export function withReasons(fetchFn: typeof fetch, { socket }: WayOut): typeof fetch {
  return async (...args: Parameters<typeof fetch>) => {
    const reasonFor = async (): Promise<TypeError | undefined> => {
      const [target] = args
      const { hostname } = new URL(target instanceof Request ? target.url : String(target))
      const why = await askRouter<{ reason?: string, words?: string }>(socket, 'GET', `/why?host=${encodeURIComponent(hostname)}`).catch(() => ({ reason: 'router-away', words: `The way out doesn't answer, so ${hostname} was not opened. Nothing went out another way.` }))
      return why.words === undefined ? undefined : Object.assign(new TypeError(why.words), { reason: why.reason })
    }
    let answer: Response
    try {
      answer = await fetchFn(...args)
    } catch (error) {
      throw error instanceof TypeError ? await reasonFor() ?? error : error
    }
    if (!answer.headers.has('x-nyx-way-out')) return answer
    // A site can write this header too. The router knows whether the no was its own.
    const why = await reasonFor()
    if (why === undefined) return answer
    await answer.body?.cancel()
    throw why
  }
}

/**
 * Opens a page on the internet and never one inside the owner's own network.
 *
 * Looking a name up first and opening it afterwards asks twice, and the second answer can be another one. Here the
 * address that was checked is the one that is connected to.
 * @module @nyx-os/agent/weapons/guarded-fetch
 */

import { lookup } from 'node:dns'
import { request as requestPlain, type IncomingMessage } from 'node:http'
import { request as requestTls } from 'node:https'
import type { LookupFunction } from 'node:net'
import { Readable, type Transform } from 'node:stream'
import { constants, createBrotliDecompress, createGunzip, createInflate, createInflateRaw } from 'node:zlib'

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

/** Like `fetch` for a GET without redirects. An address written as a number has to be checked before. */
export async function guardedGet(url: URL, init: { readonly headers: Readonly<Record<string, string>>, readonly signal: AbortSignal }, isBlocked: (ip: string) => boolean): Promise<Response> {
  const answer = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = (url.protocol === 'https:' ? requestTls : requestPlain)(url, {
      headers: { 'accept-encoding': 'gzip, deflate, br', ...init.headers },
      signal: init.signal,
      lookup: guardedLookup(isBlocked),
    }, resolve)
    request.on('error', reject)
    // Only a page is wanted. Without these two, an odd answer would keep her waiting for ever.
    request.on('upgrade', (_answer, socket) => { socket.destroy(); reject(new Error('This server answers with something that is no page.')) })
    request.on('close', () => { reject(new Error('The connection was closed without an answer.')) })
    request.end()
  })
  const headers = new Headers()
  for (const [name, value] of Object.entries(answer.headers)) for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item)
  const status = answer.statusCode ?? 500
  if (status === 204 || status === 205 || status === 304) { answer.resume(); return new Response(null, { status, headers }) }
  const unpack = await unpackerFor(headers.get('content-encoding'), answer)
  // An error on the way ends both, so that the reader sees it.
  const body = unpack === undefined ? answer : answer.on('error', error => unpack.destroy(error)).pipe(unpack)
  const response = new Response(Readable.toWeb(body) as ReadableStream<Uint8Array>, { status: status < 200 || status > 599 ? 500 : status, headers })
  // Some sites answer programs with numbers of their own, such as 999.
  if (response.status !== status) Object.defineProperty(response, 'status', { value: status })
  return response
}

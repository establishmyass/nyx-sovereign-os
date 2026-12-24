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
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'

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

const UNPACK: Readonly<Record<string, () => Transform>> = { gzip: createGunzip, 'x-gzip': createGunzip, deflate: createInflate, br: createBrotliDecompress }

/** Like `fetch` for a GET without redirects. An address written as a number has to be checked before. */
export async function guardedGet(url: URL, init: { readonly headers: Readonly<Record<string, string>>, readonly signal: AbortSignal }, isBlocked: (ip: string) => boolean): Promise<Response> {
  const answer = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = (url.protocol === 'https:' ? requestTls : requestPlain)(url, {
      headers: { 'accept-encoding': 'gzip, deflate, br', ...init.headers },
      signal: init.signal,
      lookup: guardedLookup(isBlocked),
    }, resolve)
    request.on('error', reject)
    request.end()
  })
  const headers = new Headers()
  for (const [name, value] of Object.entries(answer.headers)) for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item)
  const status = answer.statusCode ?? 500
  if (status === 204 || status === 205 || status === 304) { answer.resume(); return new Response(null, { status, headers }) }
  const unpack = UNPACK[headers.get('content-encoding')?.trim().toLowerCase() ?? '']?.()
  // An error on the way ends both, so that the reader sees it.
  const body = unpack === undefined ? answer : answer.on('error', error => unpack.destroy(error)).pipe(unpack)
  return new Response(Readable.toWeb(body) as ReadableStream<Uint8Array>, { status: status < 200 ? 500 : status, headers })
}

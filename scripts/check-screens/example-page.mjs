/** The one public page returned by the orchid search fixture. Only loaded by the browser test's child server. */
import dns from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { Readable } from 'node:stream'

const lookup = dns.lookup
dns.lookup = async (host, options) => host === 'example.com' && options?.all
  ? [{ address: '192.0.2.1', family: 4 }] : lookup(host, options)

const request = https.request
https.request = function (url, options, done) {
  if (url?.href !== 'https://example.com/' || options?.method !== 'GET') return request.apply(this, arguments)
  const req = new EventEmitter()
  req.end = () => {
    const html = '<!doctype html><title>How to care for a moth orchid</title><article>Water it once a week, a little less in winter. Keep it out of the midday sun. Wait until the roots are silver before watering again.</article>'
    const response = Readable.from([Buffer.from(html)], { objectMode: false })
    Object.assign(response, { statusCode: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
    queueMicrotask(() => done(response))
  }
  return req
}
syncBuiltinESMExports()

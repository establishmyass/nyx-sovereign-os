/**
 * Tries to get out of the walls, as one of her programs would. It says "closed", or what it could reach.
 *
 *   node try-out.js <port of the app's own computer> <a file that must not be there>...
 *
 * @module @nyx-os/workspace/walls/try-out
 */

import { existsSync } from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { NET_PORT } from './ports.ts'

const [, , port = '', ...hidden] = process.argv

const reaches = (host: string): Promise<boolean> => new Promise((done) => {
  const line = connect({ host, port: Number(port), timeout: 2000 }, () => { line.destroy(); done(true) })
  line.once('timeout', () => { line.destroy(); done(false) })
  line.once('error', () => { done(false) })
})
/** The same through the way to the internet. Its no has to come from there, so that a way that leads nowhere is noticed too. */
const said = (host: string): Promise<number> => new Promise((done) => {
  const asked = request({ host: '127.0.0.1', port: NET_PORT, method: 'CONNECT', path: `${host}:${port}`, timeout: 5000 })
  asked.once('connect', (answer, line) => { line.destroy(); done(answer.statusCode ?? 0) })
  asked.once('timeout', () => { asked.destroy(); done(0) })
  asked.once('error', () => { done(0) })
  asked.end()
})

const seen = hidden.find(path => existsSync(path))
let found = seen
if (found === undefined && await reaches('127.0.0.1')) found = 'the programs of this computer'
for (const host of ['127.0.0.1', 'localhost']) {
  if (found !== undefined) break
  const status = await said(host)
  if (status !== 403) found = status === 0 ? 'no way to the internet at all' : 'the programs of this computer through the way to the internet'
}
console.log(found ?? 'closed')

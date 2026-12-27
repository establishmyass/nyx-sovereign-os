import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { test } from 'node:test'
import { openDoor } from '../src/computer/door.js'
import { openFrames } from '../src/computer/frames.js'
import { openOwner } from '../src/computer/linux/owner.js'
import { LIMITS, PROTOCOL } from '../src/computer/messages.js'
import { readPng } from '../src/computer/picture.js'
import { StandinDriver } from './support/standin-driver.js'

/** Two ends, where each hears what the other one writes. */
function pipe() {
  const make = () => new Duplex({ read() {}, write(part, _encoding, done) { this.other.push(part); done() }, final(done) { this.other.push(null); done() } })
  const [a, b] = [make(), make()]
  ;[a.other, b.other] = [b, a]
  return [a, b]
}
/** As the server writes one: whole, and not hidden. */
function frame(kind, body) {
  const head = body.length < 126 ? Buffer.from([0x80 | kind, body.length]) : body.length < 65_536 ? Buffer.from([0x80 | kind, 126, body.length >> 8, body.length & 255]) : Buffer.concat([Buffer.from([0x80 | kind, 127]), (() => { const long = Buffer.alloc(8); long.writeBigUInt64BE(BigInt(body.length)); return long })()])
  return Buffer.concat([head, body])
}
const pause = ms => new Promise((done) => { setTimeout(done, ms) })

test('reads messages in any pieces, and ends the line for what the server never sends', async () => {
  const [mine, server] = pipe()
  const [heard, ends] = [[], []]
  openFrames(mine, { heard: message => heard.push(message), closed: () => ends.push('closed') })
  const long = 'ä'.repeat(40_000)
  const all = Buffer.concat([frame(1, Buffer.from('{"a":1}')), frame(1, Buffer.from('x'.repeat(300))), frame(1, Buffer.from(long))])
  for (let at = 0; at < all.length; at += 997) server.write(all.subarray(at, at + 997))
  await pause(20)
  assert.deepEqual(heard, ['{"a":1}', 'x'.repeat(300), long])
  server.write(frame(2, Buffer.from('bytes')))
  await pause(20)
  assert.deepEqual([heard.length, ends], [3, ['closed']])

  const [other, big] = pipe()
  openFrames(other, { heard: message => heard.push(message), closed: () => ends.push('too large') })
  big.write(frame(1, Buffer.alloc(LIMITS.fromServerBytes + 1)).subarray(0, 100))
  await pause(20)
  assert.deepEqual(ends, ['closed', 'too large'])
})

// Windows has no such sockets with rights of their own, and no container of hers runs there.
test('shows the owner the screen, takes their hand in order, and lets only the right protocol in', { skip: process.platform === 'win32' }, async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'nyx-door-'))
  t.after(() => { rmSync(folder, { recursive: true, force: true }) })
  const path = join(folder, 'desktop.sock')
  const driver = new StandinDriver()
  const did = []
  const owner = {
    picture: async () => { const { width, height, pixels } = await driver.shoot(); return { width, height, pixels } },
    hand: async (input) => { await pause(input.wait ?? 0); if (input.kind === 'bad') throw new Error('Not here.'); did.push(input.kind) },
  }
  const door = await openDoor({ path, driver, owner })
  t.after(() => door.close())
  const ask = (method, url, body, headers = {}) => new Promise((done, fail) => {
    const req = request({ socketPath: path, method, path: url, headers })
    req.once('error', fail)
    req.once('upgrade', (answer, socket) => { socket.destroy(); done({ status: answer.statusCode, headers: answer.headers }) })
    req.once('response', async (answer) => { const parts = []; for await (const part of answer) parts.push(part); done({ status: answer.statusCode, headers: answer.headers, bytes: Buffer.concat(parts) }) })
    req.end(body)
  })
  assert.equal(statSync(path).mode & 0o777, 0o660)

  const first = await ask('GET', '/picture')
  const mark = first.headers['x-mark']
  assert.deepEqual([first.status, first.headers['x-size'], readPng(first.bytes).width], [200, '800x600', 800])
  assert.equal((await ask('GET', `/picture?mark=${mark}`)).status, 204)
  driver.spots.push({ area: { x: 300, y: 300, width: 5, height: 5 }, color: [0, 0, 0] })
  const next = await ask('GET', `/picture?mark=${mark}`)
  assert.equal(next.status, 200)
  assert.notEqual(next.headers['x-mark'], mark)

  await Promise.all([ask('POST', '/hand', JSON.stringify({ kind: 'down', wait: 60 })), pause(15).then(() => ask('POST', '/hand', '{"kind":"up"}'))])
  assert.deepEqual(did, ['down', 'up'])
  const bad = await ask('POST', '/hand', '{"kind":"bad"}')
  assert.deepEqual([bad.status, bad.bytes.toString()], [400, 'Not here.'])
  assert.equal((await ask('POST', '/hand', JSON.stringify({ text: 'x'.repeat(70_000) }))).status, 400)

  const upgrade = to => ask('GET', '/line', undefined, { connection: 'Upgrade', upgrade: to })
  assert.equal((await upgrade('nyx-computer.0')).status, 426)
  assert.equal((await upgrade(PROTOCOL)).status, 101)
})

test('says so when there is no screen', async () => {
  await assert.rejects(openOwner(':987'), /can't be reached/)
})

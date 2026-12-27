import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { LIMITS, NEWER_LINE, PATH, PROTOCOL, REMOVED, readMessage, writeMessage } from '../src/computer/messages.js'

/** What both sides keep to. The server's test is packages/adapters/tests/computer.spec.ts. */
const written = JSON.parse(readFileSync(new URL('../../../packages/slots/computer-protocol.json', import.meta.url), 'utf8'))

test('speaks the protocol that is written down', () => {
  assert.deepEqual({ path: PATH, protocol: PROTOCOL, limits: LIMITS, closes: [NEWER_LINE, REMOVED] }, { path: written.path, protocol: written.protocol, limits: written.limits, closes: Object.keys(written.closes).map(Number) })
})

test('reads everything that the server says, and refuses the rest', () => {
  /** What the server leaves out counts as this. */
  const usual = message => message.do === 'look' ? { picture: false, whole: false, ...message } : message.act?.do === 'press' ? { ...message, act: { button: 'left', times: 1, ...message.act } } : message
  for (const { means, message } of written.fromServer) assert.deepEqual(readMessage(JSON.stringify(message)), usual(message), means)
  for (const { why, message } of written.refusedByComputer) assert.throws(() => readMessage(JSON.stringify(message)), /doesn't know/, why)
  for (const text of ['', 'hello', 'null', '[]']) assert.throws(() => readMessage(text), /doesn't know/, text)
  assert.equal(readMessage('{"id":1,"do":"open","session":"a","apps":["Notes"],"forMs":99999999999}').forMs, written.limits.sessionMs)
})

test('writes a picture behind the words, as it is', () => {
  for (const { message, picture } of written.fromComputer.filter(example => example.picture !== undefined)) {
    const bytes = Buffer.from(picture, 'base64')
    const all = writeMessage(message, bytes)
    const length = all.readUInt32BE(0)
    assert.deepEqual(JSON.parse(all.toString('utf8', 4, 4 + length)), message)
    assert.deepEqual(all.subarray(4 + length), bytes)
  }
})

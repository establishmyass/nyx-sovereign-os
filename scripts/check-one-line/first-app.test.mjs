import assert from 'node:assert/strict'
import test from 'node:test'
import { checkFirstReplyTime, firstAppReply } from './first-app.mjs'

const recipient = 'http://192.0.2.1:4010'
const key = 'standin-key'
const pending = '=== Sovereign VPS Doctor ===\nSet up. 1 device(s) signed in, 10 recovery code(s) left.\n'
const completed = pending + 'Installation to first app reply: 600000 ms (within 10 minutes)\n'

// No sockets, shell, accounts or credentials. Exercise the verifier used on a newly installed guest.
function fixture() {
  const model = { requests: [], refusals: [] }
  const provider = { id: 'deepseek', configured: false, recipient, models: [{ id: 'deepseek-flash' }] }
  const trial = { model: 'deepseek-flash', reasoning_effort: 'max', thinking: { type: 'enabled' } }
  const chat = structuredClone(trial)
  const events = [
    'id: 1\nevent: text-delta\ndata: {"delta":"Hello "}',
    'id: 2\nevent: text-delta\ndata: {"delta":"from her."}',
    'event: end\ndata: {"status":"done"}',
  ]
  const calls = []
  const call = async (path, body) => {
    calls.push(path)
    if (path === '/api/setup/models') return { status: 200, data: { first: true, providers: [provider] } }
    if (path === '/api/setup/connect') {
      assert.deepEqual(body, { provider: 'deepseek', model: 'deepseek-flash', recipient, key, address: '' })
      model.requests.push(trial)
      return { status: 200, data: { ok: true, route: 'deepseek/deepseek-flash' } }
    }
    if (path === '/api/messages') {
      assert.deepEqual(body, { sessionId: 'check', text: 'Hi' })
      model.requests.push(chat)
      return { status: 200, data: { ok: true, runId: 'first+run' } }
    }
    assert.equal(path, '/api/runs/stream?id=first%2Brun')
    return { status: 200, text: events.join('\n\n') + '\n\n' }
  }
  const doctor = () => model.requests.length === 1 ? pending : completed
  return { call, doctor, provider, recipient, key, model, trial, chat, calls, events }
}

test('one Web setup probe followed by a direct app reply records the installation time', async () => {
  const f = fixture()
  const ms = await firstAppReply(f)
  assert.equal(ms, 600000)
  assert.deepEqual(f.calls, ['/api/setup/models', '/api/setup/connect', '/api/messages', '/api/runs/stream?id=first%2Brun'])
  checkFirstReplyTime(completed, ms)
  checkFirstReplyTime(completed.replaceAll('\n', '\r\n'), ms)
  checkFirstReplyTime(completed.replace('600000', '600001').replace('within', 'over'), 600001)
})

test('a different destination or an unsolicited model call stops before submitting the key', async () => {
  for (const alter of [f => { f.provider.recipient = 'https://elsewhere.invalid' }, f => f.model.requests.push(f.trial)]) {
    const f = fixture()
    alter(f)
    await assert.rejects(firstAppReply(f), /destination|call count/)
    assert.deepEqual(f.calls, ['/api/setup/models'])
  }
})

test('both the probe and the first reply require Flash max with thinking enabled', async () => {
  for (const step of ['trial','chat']) {
    for (const change of [{ model: 'other' }, { reasoning_effort: 'high' }, { thinking: {} }, { leak: key }]) {
      const f = fixture()
      Object.assign(f[step], change)
      await assert.rejects(firstAppReply(f), { message: 'Expected Flash max with no key in the request body' })
    }
  }
})

test('incomplete, malformed and failed streams never qualify', async () => {
  for (const edit of [events => events.pop(), events => events.shift(),
    events => { events[2] = 'event: end\ndata: {"status":"failed"}' },
    events => { events[1] = 'event: text-delta\ndata: invalid' }]) {
    const f = fixture()
    edit(f.events)
    await assert.rejects(firstAppReply(f), /complete direct reply|Malformed event/)
  }
})

test('the timing must first appear after chat, survive restarts and retain its classification', async () => {
  await assert.rejects(firstAppReply({ ...fixture(), doctor: () => completed }), /incorrectly counted/)
  await assert.rejects(firstAppReply({ ...fixture(), doctor: () => pending }), /did not record/)
  for (const output of ['', pending, completed + completed, completed.replace('within', 'over'), completed.replace('600000', '123')]) {
    assert.throws(() => checkFirstReplyTime(output, 600000))
  }
})

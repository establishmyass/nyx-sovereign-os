import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const fixture = fileURLToPath(new URL('./mail-before-data.mjs', import.meta.url))
const run = (...args) => promisify(execFile)(process.execPath, [fixture, ...args], {
  env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1' }, timeout: 90_000,
})
const counts = row => [row.envelopes, row.recipientCommands, row.dataCommands, row.submissions]

// Count commands independently of the sink's phase checks. Killing the account
// probe instead of the first goal would leave no durable turn to resume.
for (const [phase, before] of [
  ['greeting', [0, 0, 0, 0]],
  ['mail', [1, 0, 0, 0]],
  ['rcpt', [1, 1, 0, 0]],
  ['data', [1, 1, 1, 0]],
]) {
  test('SMTP interruption before ' + phase + ' reply resumes once', async () => {
    const args = phase === 'data' ? ['--rounds=1'] : ['--phase=' + phase, '--rounds=1']
    const { stdout } = await run(...args)
    const result = JSON.parse(stdout)
    assert.equal(result.phase, phase)
    assert.equal(result.passed, 1)
    assert.equal(result.rows.length, 1)
    const [row] = result.rows
    assert.equal(row.signal, 'SIGKILL')
    assert.equal(row.killedAt, phase)
    assert.equal(row.interruptions, 1)
    assert.equal(row.before354Bytes, 0)
    assert.equal(row.blockedConnections, 0)
    assert.equal(row.before.turns, 1)
    assert.equal(row.before.receipt, false)
    assert.deepEqual(counts(row.before), before)
    assert.deepEqual(counts(row), before.map(n => n + 1))
    assert.equal(row.matchingBodies, 1)
    assert.equal(row.matchingEnvelopes, row.dataCommands)
    assert.deepEqual(row.after.delivery, ['not-submitted', 'accepted'])
    assert.equal(row.recheck, 'nothing-to-do')
    assert.deepEqual(row.persisted, row.after)
  })
}

test('invalid phases and incompatible controls cannot fall back to the default trial', async () => {
  await assert.rejects(run('--phase=unknown'), /Use --phase=/)
  await assert.rejects(run('--controls', '--rounds=1'), /Use --controls/)
})

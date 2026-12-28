/** Run after building Nyx with node --test scripts/acceptance/soak.test.mjs. */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { gap } from './soak.mjs'

const script = fileURLToPath(new URL('./soak.mjs', import.meta.url))
const env = { PATH: process.env.PATH, NODE_NO_WARNINGS: '1' }
const run = (dir, option) => spawnSync(process.execPath, [script, '--out', dir, option], { encoding: 'utf8', timeout: 12_000, env })
function home(t) {
  const root = mkdtempSync(join(tmpdir(), 'nyx-soak-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return join(root, 'probe')
}

test('rejects a discontinuity on either clock and accepts at most a 90 second interval', () => {
  const sample = { wall: 100_000, mono: 100_000 }
  assert.equal(gap(sample, { wall: 190_000, mono: 190_000 }), 90_000)
  for (const next of [
    { wall: 190_001, mono: 190_001 }, { wall: 190_001, mono: 189_999 },
    { wall: 189_999, mono: 190_001 }, { wall: 99_000, mono: 160_000 },
    { wall: 160_000, mono: 50 }, { wall: 160_000, mono: 100_000 },
    { wall: 160_000, mono: 110_000 }, { wall: 100_000, mono: 100_001 },
  ]) assert.throws(() => gap(sample, next))
})

test('verifies live status and a complete smoke run without qualifying it or concatenating a second run', { timeout: 20_000 }, async t => {
  const dir = home(t)
  const args = [script, '--out', dir, '--smoke']
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'inherit'], timeout: 15_000 })
  t.after(() => child.kill())
  const closed = once(child, 'exit')
  await Promise.race([once(child.stdout, 'data'), closed.then(([code]) => { throw new Error('Probe exited before startup ' + code) })])
  const live = run(dir, '--status')
  assert.equal(live.status, 0, live.stderr)
  assert.equal(JSON.parse(live.stdout).status, 'running')
  assert.equal((await closed)[0], 0)
  const end = run(dir, '--status')
  assert.equal(end.status, 0, end.stderr)
  const state = JSON.parse(end.stdout)
  assert.equal(state.status, 'complete')
  assert.equal(state.qualified, false)
  assert.ok(state.elapsedMs >= 3_000 && state.samples >= 2)
  assert.equal(run(dir, '--smoke').status, 1)
  const journal = join(dir, 'samples.jsonl')
  const rows = readFileSync(journal, 'utf8').split('\n')
  rows.splice(1, 1)
  writeFileSync(journal, rows.join('\n'))
  assert.equal(run(dir, '--status').status, 1)
})

test('detects a killed process even with a completely fresh heartbeat', { timeout: 15_000 }, async t => {
  const dir = home(t)
  const child = spawn(process.execPath, [script, '--out', dir], { env, stdio: ['ignore', 'pipe', 'inherit'], timeout: 10_000 })
  t.after(() => child.kill())
  const closed = once(child, 'exit')
  await Promise.race([once(child.stdout, 'data'), closed.then(([code]) => { throw new Error('Probe exited before startup ' + code) })])
  child.kill('SIGKILL')
  await closed
  const stale = run(dir, '--status')
  assert.equal(stale.status, 1)
  assert.equal(JSON.parse(stale.stderr).qualified, false)
})

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scorePair } from './routing-pair.mjs'

let report
const home = mkdtempSync(join(tmpdir(), 'nyx-pair-test-'))
const out = join(home, 'mock.jsonl')
function invoke(arg) {
  return spawnSync(process.execPath, [join(import.meta.dirname, 'routing-pair.mjs'), arg], {
    env: { HOME: home, PATH: process.env.PATH, TMPDIR: home }, timeout: 60000, encoding:'utf8',
  })
}
before(() => {
  const result = invoke('--out=' + out)
  assert.equal(result.status, 0, result.stderr)
  const [header, ...runs] = readFileSync(out, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  report = { ...header, runs }
})
after(() => rmSync(home, {recursive:true, force:true}))
test('scripted pair reports the eight attempts, never a live sample, and preserves the original file', () => {
  const result = invoke('--score=' + out)
  assert.equal(result.status, 0, result.stderr)
  const summary = JSON.parse(result.stdout)
  assert.deepEqual(summary, scorePair(report))
  assert.equal(summary.live, false)
  assert.equal(summary.complete, true)
  assert.equal(summary.calls, 8)
  assert.equal(summary.solo.passed, 2)
  assert.equal(summary.pair.passed, 2)
  assert.ok(summary.reservedUsd <= 0.5 && summary.estimatedUsd < summary.reservedUsd)
  assert.equal(summary.unresolvedUsd, 0)
  const raw = readFileSync(out, 'utf8')
  assert.doesNotMatch(raw, /demo-signature|nyx server-care|thoughtSignature|prompt_tokens|local-flash-binding/)
  assert.notEqual(invoke('--out=' + out).status, 0)
  assert.equal(readFileSync(out, 'utf8'), raw)
})
test('replay rejects changed modes, order, source or grade, route substitution and incomplete ledgers', () => {
  for (const modify of [
    r => { r.live = true }, r => r.runs.reverse(), r => { r.runs[1].input = 'mismatch' },
    r => { r.runs[1].grading = '' }, r => { r.runs[1].mismatchedFields = ['first'] },
    r => { delete r.runs[0].failed }, r => { r.runs[1].calls[1].effort = 'high' },
    r => { r.runs[1].calls[0].model = 'another' }, r => { r.runs[0].settledCalls = 0 },
    r => { r.runs[1].calls[0].reservedUsd = 0.51 }, r => { r.runs[1].verifiedHandoffs = 0 },
    r => { r.runs[0].calls[0].receipt.finish = false },
  ]) {
    const copy = structuredClone(report)
    modify(copy)
    assert.throws(() => scorePair(copy))
  }
})
test('wrong answers fail their own arm and a partial study keeps planned denominators', () => {
  const copy = structuredClone(report)
  copy.runs.pop()
  copy.runs[1].correct = false
  copy.runs[1].mismatchedFields = ['last']
  const summary = scorePair(copy)
  assert.equal(summary.complete, false)
  assert.deepEqual(summary.pair, {passed:1, planned:2})
  assert.deepEqual(summary.solo, {passed:1, planned:2})
})
test('incomplete receipts and inconsistent charges keep an unresolved reservation. A refused dispatch costs zero', () => {
  for (const change of [
    c => { delete c.usage }, c => { c.receipt.end = 'eof' }, c => { c.usdEstimate = 0 },
    c => { c.http = 502 }, c => { c.usage.inputTokens++ }, c => { c.reportedModel = 'another' },
  ]) {
    const copy = structuredClone(report)
    const call = copy.runs.at(-1).calls[0]
    change(call)
    const summary = scorePair(copy)
    assert.equal(summary.complete, false)
    assert.equal(summary.solo.passed, 1)
    assert.equal(summary.unresolvedUsd, Number(call.reservedUsd.toFixed(9)))
  }
  const copy = structuredClone(report)
  const row = copy.runs.at(-1)
  row.failed = true
  const call = row.calls[0]
  call.transport = 'blocked'
  delete call.http
  delete call.usage
  const summary = scorePair(copy)
  assert.equal(summary.complete, false)
  assert.equal(summary.calls, 7)
  assert.equal(summary.unresolvedUsd, 0)
})

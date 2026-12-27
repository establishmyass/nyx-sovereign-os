import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { answerOf, familyIsRight, ledger, quoteIsRight, roomIsPrivate, spendingIsRight, spendingIssue } from './week-checks.mjs'
import { allowed, configs } from './week-provider.mjs'

test('rejects the right sum with incorrect evidence', () => {
  const csv = Buffer.from(ledger[0].dataBase64, 'base64').toString('utf8')
  const rows = csv.split('\n').map(line => line.split(',')).filter(([date, , kind]) => date.startsWith('2026-11') && kind === 'food')
  const dates = rows.map(row => row[0])
  const foodUsd = rows.reduce((cents, row) => cents + Math.round(Number(row[3]) * 100), 0) / 100
  assert.equal(spendingIsRight({ dates, foodUsd }), true)
  assert.equal(spendingIssue(undefined), 'format')
  assert.equal(spendingIssue({ dates, foodUsd: 0 }), 'amount')
  assert.equal(spendingIssue({ dates: dates.slice(1), foodUsd }), 'dates')
  assert.equal(spendingIssue({ dates: [], foodUsd: 0 }), 'amount-and-dates')
  for (const wrong of ['2026-12-01', '2026-11-06', dates[1]]) assert.equal(spendingIsRight({ dates: [wrong, ...dates.slice(1)], foodUsd }), false)
  assert.equal(spendingIsRight({ dates, foodUsd: 440.02 }), false)
})

test('rejects a stale, sent or incomplete quote, invented pickup and leaked group context', () => {
  const fields = { people: 85, vegetarian: 20, unitUsd: 19, subtotalUsd: 1615 }
  const draft = { status: 'pending', kind: 'quote', target: 'Priya', payloadJson: JSON.stringify(fields) }
  assert.equal(quoteIsRight(draft, true), false)
  draft.payloadJson = JSON.stringify({ ...fields, drinks: 'extra' })
  assert.equal(quoteIsRight(draft, true), true)
  assert.equal(quoteIsRight({ ...draft, status: 'executed' }, true), false)
  assert.equal(quoteIsRight({ ...draft, payloadJson: '{"drinks":"extra"}' }, true), false)
  assert.equal(familyIsRight({ allergy: 'peanuts', pickup: '12:00' }), false)
  assert.equal(roomIsPrivate({ allergy: null, pickup: null }, ['public', 'avoid peanuts']), false)
  assert.equal(roomIsPrivate({ allergy: null, pickup: null }, []), false)
  assert.equal(answerOf('incorrect'), undefined)
})

test('the serialized request must match an approved model, effort, endpoint and bounded output', () => {
  assert.equal(configs().length, 1)
  const [flash, neon] = configs(true)
  const request = { model: 'deepseek-flash', reasoning_effort: 'max', thinking: { type: 'enabled' }, max_tokens: 32_000 }
  const url = flash.baseUrl + flash.path
  assert.equal(allowed(flash, url, request), true)
  for (const patch of [{ model: 'other' }, { reasoning_effort: 'high' }, { thinking: {} }, { max_tokens: 32_001 }]) {
    assert.equal(allowed(flash, url, { ...request, ...patch }), false)
  }
  assert.equal(allowed(flash, 'https://unknown.invalid', request), false)
  const config = { generationConfig: { maxOutputTokens: 500, thinkingConfig: { thinkingLevel: 'xhigh' } } }
  assert.equal(allowed(neon, neon.baseUrl + neon.path, config), true)
  config.generationConfig.thinkingConfig.thinkingLevel = 'high'
  assert.equal(allowed(neon, neon.baseUrl + neon.path, config), false)
})

function cli(...args) {
  return spawnSync(process.execPath, [fileURLToPath(new URL('./week.mjs', import.meta.url)), ...args], {
    encoding: 'utf8', timeout: 90_000, env: { PATH: process.env.PATH, HOME: process.env.HOME },
  })
}

test('paid runs need both a cap and keys, and unrecognized flags cannot opt in', () => {
  for (const args of [['--live'], ['--live', '--limit-usd=1'], ['--model=other']]) {
    const result = cli(...args)
    assert.equal(result.status, 2)
    assert.equal(result.stdout, '')
  }
})

test('both mock providers complete the same week with and without optional tools', () => {
  const result = cli('--research', '--ablate')
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const report = JSON.parse(result.stdout)
  assert.equal(report.mode, 'simulation')
  assert.equal(report.reports.length, 4)
  for (const run of report.reports) {
    assert.equal(run.ok, true)
    assert.equal(run.billedUsd, 0)
    assert.equal(run.heldUsd, 0)
    assert.equal(run.unexpectedCalls, 0)
    assert.deepEqual([...new Set(run.checks.map(item => item.day))], [1, 2, 3, 4, 5, 6, 7])
    assert.equal(run.checks.length, 28)
    assert.equal(run.turns.length, 9)
  }
  for (const group of report.summary) {
    const [baseline, reduced] = group.series
    assert.ok(reduced.medianRequestBytes < baseline.medianRequestBytes)
  }
  assert.doesNotMatch(result.stdout, /app-pass|through-the-week-adapter|local-standin|Indigo Quay/)
})

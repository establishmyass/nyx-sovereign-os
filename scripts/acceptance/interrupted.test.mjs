import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NyxGoalsService } from '../../packages/agent/dist/index.js'
import { NyxKernel } from '../../packages/kernel/dist/index.js'
import { NyxLlmService } from '../../packages/llm/dist/index.js'
import { NyxRouterService } from '../../packages/router/dist/index.js'
import { configs, providerFor, routeOf } from '../try-day/week-provider.mjs'

const flash = configs()[0]
const delta = 'data: {"model":"deepseek-flash","choices":[{"delta":{"content":"private-response"}}]}\n\n'
const finish = 'data: {"choices":[{"finish_reason":"stop"}]}\n\n'
const usage = 'data: {"usage":{"prompt_tokens":80,"completion_tokens":20}}\n\n'
const done = 'data: [DONE]\n\n'
const complete = delta + finish + usage + done
// The full Flash input window at the cache write ceiling plus 32k output tokens.
const hold = (1_048_576 * 0.375 + 32_000 * 1.2) / 1_000_000
const budget = 0.66

// Use the production trial adapter with only its final transport replaced. No API
// credentials, listening socket, temporary home or persistent ledger are needed.
async function run(t, third, { mime = 'text/event-stream', askAgain = false, denied = 0 } = {}) {
  let sent = 0
  t.mock.method(globalThis, 'fetch', async () => {
    const last = ++sent === 3
    return new Response(last ? third : complete, {
      headers: { 'content-type': last ? mime : 'text/event-stream' },
    })
  })
  const provider = await providerFor(flash, true, 'dummy-local-test')
  const kernel = new NyxKernel()
  t.after(async () => {
    await kernel.shutdown()
    await provider.close()
  })
  const llm = await kernel.mount(new NyxLlmService())
  const router = await kernel.mount(new NyxRouterService({ dbPath: ':memory:', dailyBudgetUsd: budget }))
  const goals = await kernel.mount(new NyxGoalsService({ dbPath: ':memory:', everyMs: 0 }))
  provider.mount({ router, llm })
  let failure
  goals.setWorker({
    takeUp: () => [],
    isReady: () => !router.isUsedUpFor('coder'),
    async turn({ sessionId }) {
      const request = { route: routeOf(flash), sessionId, messages: [{ role: 'user', content: 'private-request' }] }
      try {
        for (let i = 0; i < 3; i++) await llm.complete(request)
        if (askAgain) await llm.complete(request)
        goals.report(sessionId, { state: 'working', text: 'progress' })
        return 'progress'
      } catch (error) {
        failure = error
        throw error
      }
    },
  })
  const goal = goals.begin({ title: 'Offline', wish: 'Check accounting', limitUsd: budget })
  const turns = [(await goals.workOnce(goal.id)).outcome]
  if (turns[0] === 'broke-off') turns.push((await goals.workOnce(goal.id)).outcome)
  assert.equal(sent, 3)
  assert.equal(provider.denied, denied)
  assert.deepEqual(provider.statusCodes, [200, 200, 200])
  assert.deepEqual(provider.calls.map(c => c.call), [1, 2, 3])
  assert.doesNotMatch(JSON.stringify(provider.calls), /private-|dummy-local-test/)
  const { totalCalls, heldUsd, totalCostUsd } = router.dailySummary()
  assert.deepEqual(router.goalSpend(goal.id), { chargedUsd: totalCostUsd, heldUsd })
  return { turns, totalCalls, heldUsd, failure, last: provider.calls[2], verified: provider.verified }
}

for (const [end, body] of [['done', complete], ['eof', delta + finish + usage]]) {
  test(`three paid receipts settle when finish and usage precede ${end}`, async t => {
    const { turns, totalCalls, heldUsd, last, verified } = await run(t, body)
    assert.deepEqual(turns, ['went-on'])
    assert.equal(totalCalls, 3)
    assert.equal(heldUsd, 0)
    // Billing accepts a final usage receipt, but a Flash trial also needs [DONE].
    assert.equal(verified, end === 'done')
    assert.deepEqual(last, {
      call: 3, status: 200, mime: 'sse', model: 'match', frames: 3, malformed: 0,
      finish: true, usage: 'valid', end, providerError: false,
    })
  })
}

for (const [reason, body] of [
  ['missing [DONE]', delta + finish + usage],
  ['wrong model', complete.replace('deepseek-flash', 'private-model')],
]) {
  test(`trial adapter refuses the next call after ${reason} despite a settled bill`, async t => {
    const { turns, totalCalls, heldUsd, verified } = await run(t, body, { askAgain: true, denied: 1 })
    assert.equal(heldUsd, 0)
    assert.deepEqual(turns, ['broke-off', 'nothing-to-do'])
    assert.equal(totalCalls, 3)
    assert.equal(verified, false)
  })
}

for (const scenario of [
  { name: 'truncated delta', body: delta, check: { end: 'eof', usage: 'missing' } },
  // A malformed event is terminal. Cancel the reader immediately, before waiting for EOF.
  { name: 'broken JSON frame', body: delta + 'data: {"private-fragment"\n\n', check: { end: 'cancelled', malformed: 1, usage: 'missing' } },
  { name: 'read failure', body: new ReadableStream({ pull(controller) { controller.error(new Error('test EOF')) } }),
    check: { end: 'read-error', frames: 0 } },
  { name: 'usage without termination', body: delta + usage, check: { end: 'eof', usage: 'valid' } },
  { name: 'inline provider error', body: delta + 'data: {"error":{"code":500}}\n\n', check: { providerError: true } },
  { name: 'non-stream error', body: '{"error":"private-error"}', mime: 'application/json',
    check: { mime: 'json', model: 'missing', frames: 0, end: 'non-sse' } },
]) {
  test(`HTTP 200 with ${scenario.name} leaves one hold and backs off`, async t => {
    const { turns, totalCalls, heldUsd, last, failure, verified } = await run(t, scenario.body, { mime: scenario.mime })
    assert.deepEqual(turns, ['broke-off', 'nothing-to-do'])
    assert.equal(verified, false)
    assert.equal(totalCalls, 2)
    assert.equal(heldUsd, hold)
    assert.equal(last.finish, false)
    for (const [key, value] of Object.entries(scenario.check)) assert.equal(last[key], value, key)
    assert.doesNotMatch(failure.message, /private-|dummy-local-test/)
  })
}

for (const [state, receipt] of [['missing', ''], ['invalid', usage.replace('80', '0')]]) {
  test(`${state} usage blocks a fourth request even with valid usage after [DONE]`, async t => {
    const body = delta + finish + receipt + done + usage
    const { turns, totalCalls, heldUsd, last, failure, verified } = await run(t, body, { askAgain: true })
    assert.deepEqual(turns, ['asks'])
    assert.equal(failure.code, 'MODEL_BUDGET_EXCEEDED')
    assert.equal(verified, false)
    assert.equal(totalCalls, 2)
    assert.equal(heldUsd, hold)
    assert.equal(last.end, 'done')
    assert.equal(last.finish, true)
    assert.equal(last.usage, state)
  })
}

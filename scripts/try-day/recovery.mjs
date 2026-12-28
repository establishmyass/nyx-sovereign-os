/**
 * Exercise real process interruption and SQLite recovery with local mail sinks.
 * No provider key, recipient or external model. Build first with pnpm run build.
 * node scripts/try-day/recovery.mjs --rounds=100
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createNyxOs } from '../../packages/cli/dist/index.js'
import { startDeepSeekStandin } from '../../packages/llm/tests/support/deepseek-standin.ts'
import { startImapStandin } from '../../packages/forge/tests/support/imap-standin.ts'
import { startSmtpStandin } from '../../packages/forge/tests/support/smtp-standin.ts'

const text = 'An itinerary for the morning.'
const to = 'test@example.invalid'
const call = (name, args) => ({ toolCalls: [{ name, arguments: args }] })
const open = (dir, model) => createNyxOs({
  homeDir: join(dir, 'home'), workspaceRoot: join(dir, 'work'), port: 0,
  env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: model.baseUrl },
  enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, scryptCost: 1024,
})

// Deliberately exit a disposable child without closing the application. Keep the sink in the parent so
// a repeat is visible across both processes even if one lost every local record of the operation.
async function interrupt(dir, imapPort, smtpPort, mode) {
  const model = await startDeepSeekStandin({ replies: [call('mail_draft', { to, text }), { content: 'Stopped' }] })
  const os = await open(dir, model)
  await os.listen()
  await os.forge.accounts.add({ provider: 'other', address: 'owner@example.invalid', password: 'app-pass',
    imapHost: `127.0.0.1:${imapPort}`, smtpHost: `127.0.0.1:${smtpPort}` })
  os.kernel.require('settings').set('policy', { messages: 'allow' })
  const { id } = os.goals.begin({ title: 'Local delivery trial', wish: `Send one itinerary to ${to}` })
  if (mode === 'before-logout') {
    const send = os.forge.accounts.send.bind(os.forge.accounts)
    os.forge.accounts.send = (payload, record) => send(payload, () => {
      record()
      process.exit(73)
    })
  } else {
    os.kernel.on('forge:draft-decided', ({ status }) => {
      if (status === (mode === 'lost-ack' ? 'failed' : 'executed')) process.exit(73)
    })
  }
  const { outcome } = await os.goals.workOnce(id)
  console.error('Did not reach interruption point', outcome, os.forge.listDrafts().map(row => row.status))
  process.exit(1)
}

async function trial(mode) {
  const dir = mkdtempSync(join(tmpdir(), 'nyx-delivery-'))
  const smtp = await startSmtpStandin(mode === 'lost-ack' ? { acceptance: null } : {})
  const imap = await startImapStandin()
  const model = await startDeepSeekStandin({ replies: [
    // An intentionally careless model repeats the exact call. The durable guard must intercept it.
    call('mail_draft', { to, text }),
    call('goal_update', { state: 'done', text: 'The mail server accepted the itinerary.' }),
    { content: 'Done' },
    { content: 'MET: The transport accepted the submission.' },
  ] })
  let os
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--child', dir, String(imap.port), String(smtp.port), mode], {
      stdio: ['ignore', 'ignore', 'inherit'], timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: dir, LANG: 'C.UTF-8', NODE_NO_WARNINGS: '1' },
    })
    const [status, signal] = await once(child, 'exit')
    assert.equal(status, 73, `Child did not exit at the intended point (${status ?? signal}).`)
    assert.equal(smtp.mails.length, 1)
    os = await open(dir, model)
    await os.listen()
    const [goal] = os.goals.list()
    assert.equal(goal.turns, 1)
    const interrupted = os.agent.listMessages(`goal:${goal.id}:turn:1`)
    assert.ok(interrupted.some(m => m.toolCalls.some(call => call.name === 'mail_draft')))
    assert.ok(!interrupted.some(m => m.toolName === 'mail_draft'))
    const { outcome } = await os.goals.workOnce(goal.id)
    assert.equal(smtp.mails.length, 1, 'Second DATA submission')
    const records = os.goals.events(goal.id).filter(e => e.kind === 'delivery')
    assert.equal(records.length, 1)
    if (mode === 'lost-ack') {
      assert.equal(outcome, 'asks')
      assert.equal(os.goals.need(goal.id).question, 'delivery')
      assert.match(records[0].text, /: unknown$/)
      assert.equal(model.requests.length, 0)
    } else {
      assert.equal(outcome, 'done')
      assert.match(records[0].text, /: accepted$/)
      assert.ok(JSON.stringify(model.requests[0].messages).includes('transport accepted'))
      assert.ok(JSON.stringify(model.requests[1].messages).includes('alreadyAccepted'))
      assert.ok(JSON.stringify(model.requests.at(-1).messages).includes('transport accepted'))
    }
  } finally {
    await os?.shutdown()
    await Promise.all([model.close(), smtp.close(), imap.close()])
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--child') {
  await interrupt(...process.argv.slice(3))
} else {
  const rounds = Number(process.argv[2]?.match(/^--rounds=(\d+)$/)?.[1] ?? 100)
  assert.ok(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 1000)
  const cases = { 'before-logout': Math.ceil(rounds / 2), 'before-tool-result': Math.floor(rounds / 2), 'lost-ack': Math.ceil(rounds / 10) }
  for (const [mode, count] of Object.entries(cases)) {
    for (let i = 0; i < count; i++) await trial(mode)
    console.error(`${mode}: ${count} passed`)
  }
  console.log(JSON.stringify({ fixture: 'Loopback SMTP/IMAP, scripted model, abrupt process exit, real SQLite reopen',
    cases, interrupted: rounds + cases['lost-ack'], resumedWithoutOwner: rounds,
    safelyPaused: cases['lost-ack'], duplicateSubmissions: 0 }))
}

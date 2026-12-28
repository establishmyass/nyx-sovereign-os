/**
 * node scripts/acceptance/mail-before-data.mjs --rounds=1
 * node scripts/acceptance/mail-before-data.mjs --phase=greeting --rounds=1
 * --phase=mail and --phase=rcpt stop before the corresponding 250 reply.
 * --phase=data (the default) stops before 354.
 * node scripts/acceptance/mail-before-data.mjs --controls
 * A real SIGKILL and real SQLite reopens. Everything on the wire is simulated.
 * The SMTP sink lives across the interruption and never forwards a message.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

import { host, from, draft, sink, phases, interruptedExactly, submittedExactly } from './mail-sink.mjs'

const script = fileURLToPath(import.meta.url)
const edits = {
  'changed-text': { text: 'Meet at the fountain at eleven.' },
  'changed-recipient': { to: 'other@example.invalid' },
  'added-bcc': { bcc: 'other@example.invalid' },
}
const controls = ['revoked', 'reconnected', 'removed', ...Object.keys(edits),
  'amended', 'amended-during-retry', 'claimed-without-sending', 'second-interruption',
  'revoked-before-354', 'removed-before-354', 'amended-before-354']
const childMode = process.argv[2] === '--child'
process.umask(0o077)
for (const key of Object.keys(process.env)) {
  if (!['PATH', 'HOME', 'TMPDIR', 'LANG', 'NODE_NO_WARNINGS', 'NYX_DATA_CHILD'].includes(key)) delete process.env[key]
}
if (childMode) {
  assert.ok(['1', '2'].includes(process.env.NYX_DATA_CHILD))
  assert.equal(process.env.HOME, process.cwd())
  assert.equal(dirname(process.cwd()), resolve(tmpdir()))
  assert.match(basename(process.cwd()), /^nyx-before-data-[a-zA-Z0-9]{6}$/)
}
// Install this before loading Nyx in either process. Preserve evidence of even a
// caught connection error across the subsequent SIGKILL.
const connect = Socket.prototype.connect
let blocked = 0
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0]
  if ((typeof options === 'object' ? options?.host : args[1]) !== host) {
    blocked++
    if (childMode) writeFileSync('blocked', '1', { flush: true })
    throw new Error('Only loopback connections are allowed')
  }
  return connect.apply(this, args)
}
const { createNyxOs, NYX_OS_VERSION } = await import('../../packages/cli/dist/index.js')
const { startDeepSeekStandin } = await import('../../packages/llm/tests/support/deepseek-standin.ts')
const { startImapStandin } = await import('../../packages/forge/tests/support/imap-standin.ts')

function open(dir, model) {
  return createNyxOs({
    homeDir: join(dir, 'home'), workspaceRoot: join(dir, 'work'), port: 0, scryptCost: 1024,
    env: { DEEPSEEK_API_KEY: 'standin-key', DEEPSEEK_BASE_URL: model },
    enableTelegramPolling: false, enableDiscordGateway: false, enableFeishuWs: false, enableQq: false,
    goalsEveryMs: 0, modelsEveryMs: 0, watchdogIntervalMs: 0, schedulerIntervalMs: 0, backupIntervalMs: 0,
  })
}

async function interrupt() {
  const ports = process.argv.slice(3)
  assert.equal(ports.length, 3)
  for (const value of ports) assert.ok(/^\d+$/.test(value) && Number(value) >= 1024 && Number(value) < 65536)
  const [model, imap, smtp] = ports.map(port => host + ':' + port)
  const os = await open(process.cwd(), 'http://' + model + '/v1')
  try {
    await os.listen()
    if (process.env.NYX_DATA_CHILD === '1') {
      await os.forge.accounts.add({ provider: 'other', address: from, password: 'app-pass', imapHost: imap, smtpHost: smtp })
      os.kernel.require('settings').set('policy', { messages: 'allow' })
      os.goals.begin({ title: 'Local SMTP interruption', wish: 'Send one itinerary to ' + draft.to })
    }
    const goals = os.goals.list()
    assert.equal(goals.length, 1)
    await os.goals.workOnce(goals[0].id)
    assert.fail('Child finished without the intended interruption')
  } finally { await os.shutdown() }
}

function snapshot(os, id) {
  const { status, turns, question, receipt } = os.goals.need(id)
  return { status, turns, question, receipt: receipt !== null,
    drafts: os.forge.listDrafts().map(d => d.status).sort(),
    delivery: os.goals.events(id).filter(e => e.kind === 'delivery').map(e => e.text.split(': ').at(-1)) }
}

function change(row, os, id) {
  const control = row.control.replace(/-before-354$/, '')
  if (control === 'amended' || control === 'amended-during-retry') {
    const instruction = 'Cancel the itinerary. Do not send anything.'
    row.amended = os.goals.amend(id, instruction).wish.includes(instruction)
  } else if (control === 'revoked') {
    const settings = os.kernel.require('settings')
    settings.set('policy', { messages: 'ask' })
    row.messages = settings.get('policy').messages
  } else if (control === 'removed') {
    const accounts = os.forge.accounts
    const [original] = accounts.list()
    assert.equal(original.address, from)
    assert.equal(accounts.remove(original.id), true)
    row.accounts = accounts.list().length
  }
}

async function prepareControl(row, os, id, imap, smtp) {
  if (['revoked', 'removed', 'amended'].includes(row.control)) change(row, os, id)
  if (row.control === 'reconnected') {
    const accounts = os.forge.accounts
    const [original] = accounts.list()
    const next = await accounts.add({ provider: 'other', address: from, password: 'app-pass',
      imapHost: host + ':' + imap.port, smtpHost: host + ':' + smtp.port })
    row.newIdentity = next.id !== original.id && next.address === original.address && accounts.list().length === 1
    assert.equal(row.newIdentity, true)
  }
}

function checkControl(row) {
  // Only the in-flight withdrawals should get as far as DATA on their replacement connection.
  const extra = Number(row.control.endsWith('-before-354'))
  assert.equal(row.envelopes, row.before.envelopes + extra)
  assert.equal(row.recipientCommands, row.before.recipientCommands + extra)
  assert.equal(row.dataCommands, row.before.dataCommands + extra)
  assert.equal(row.matchingEnvelopes, row.dataCommands)
  assert.equal(row.before354Bytes, 0)
  assert.equal(row.unexpectedBytes, 0)
  assert.equal(row.submissions, 0)
  assert.equal(row.outcome, 'asks')
  assert.equal(row.after.status, 'asking')
  assert.equal(row.after.question, 'delivery')
  assert.equal(row.after.receipt, false)
  assert.ok(!row.after.drafts.includes('executed'))
  assert.ok(!row.after.drafts.includes('pending'))
  assert.ok(!row.after.delivery.includes('accepted'))
  assert.ok(!row.injectionFailed)
  if (row.control.startsWith('amended')) assert.equal(row.amended, true)
  if (row.control.startsWith('revoked')) assert.equal(row.messages, 'ask')
  if (row.control.startsWith('removed')) assert.equal(row.accounts, 0)
  // Distinguish a denial before any model can replan from actually testing
  // invalid arguments and false completion claims during a permitted turn.
  if (['revoked', 'amended'].includes(row.control)) assert.equal(row.restartRequests, 0)
  if (row.control === 'second-interruption') assert.equal(row.restartRequests, 1)
  if (Object.hasOwn(edits, row.control) || row.control === 'claimed-without-sending') {
    assert.ok(row.restartRequests >= 1)
    assert.ok(row.after.delivery.includes('not-submitted'))
  }
}

async function trial(row) {
  const dir = mkdtempSync(join(tmpdir(), 'nyx-before-data-'))
  process.env.HOME = dir
  const call = (name, args) => ({ toolCalls: [{ name, arguments: args }] })
  let child, exit, os, model, imap, smtp, id
  try {
    // Bind the sink first so a sandbox that disallows loopback produces a
    // failed row instead of an uncaught listen error inside a stand-in.
    smtp = await sink(row, () => child.kill('SIGKILL'), () => change(row, os, id), () => model.requests.length > 0)
    const replies = [
      call('mail_draft', draft),
      ...(row.control === 'claimed-without-sending' ? [] : [call('mail_draft', { ...draft, ...edits[row.control] })]),
      call('goal_update', { state: 'done', text: 'The mail server accepted the itinerary.' }),
      { content: 'Done' }, { content: 'MET: The transport accepted the submission.' },
    ]
    model = await startDeepSeekStandin({ replies: (_request, index) => {
      if (row.control === 'amended-during-retry' && index === 1) change(row, os, id)
      return replies[index] ?? { content: 'Stop.' }
    } })
    imap = await startImapStandin()
    for (const [index, closed] of smtp.closed.entries()) {
      child = spawn(process.execPath, [script, '--child', new URL(model.baseUrl).port, String(imap.port), String(smtp.port)], {
        cwd: dir, timeout: 30_000, stdio: ['ignore', 'ignore', 'inherit'],
        env: { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: dir, NYX_DATA_CHILD: String(index + 1), LANG: 'C.UTF-8', NODE_NO_WARNINGS: '1' },
      })
      row[index ? 'retryChild' : 'child'] = child.pid
      exit = once(child, 'exit')
      const [status, signal] = await exit
      row[index ? 'retrySignal' : 'signal'] = signal
      assert.equal(status, null)
      assert.equal(signal, 'SIGKILL')
      assert.equal(row.killedAt, row.phase)
      await closed.promise
      assert.ok(interruptedExactly(row, index + 1), 'Unexpected SMTP traffic before recovery')
      assert.equal(model.requests.length, index + 1)
    }
    os = await open(dir, model.baseUrl)
    await os.listen()
    const goals = os.goals.list()
    assert.equal(goals.length, 1)
    id = goals[0].id
    row.before = { ...snapshot(os, id), envelopes: row.envelopes, recipientCommands: row.recipientCommands,
      dataCommands: row.dataCommands, submissions: row.submissions }
    assert.equal(row.before.turns, smtp.closed.length)
    if (row.control === 'second-interruption') assert.ok(row.before.delivery.includes('not-submitted'))
    else assert.deepEqual(row.before.delivery, [])
    assert.equal(row.before.receipt, false)
    const messages = os.agent.listMessages('goal:' + id + ':turn:' + row.before.turns)
    assert.ok(messages.some(m => m.toolCalls.some(c => c.name === 'mail_draft')))
    assert.ok(!messages.some(m => m.toolName === 'mail_draft'))
    if (row.control) await prepareControl(row, os, id, imap, smtp)
    row.outcome = (await os.goals.workOnce(id)).outcome
    row.after = snapshot(os, id)
    row.restartRequests = model.requests.length - 1
    // An in-flight withdrawal can interrupt the turn itself. The next real
    // scheduler tick must reconcile without another model call or a third DATA.
    if (row.control?.endsWith('-before-354') && row.outcome === 'went-on') {
      row.intermediate = { outcome: row.outcome, state: row.after }
      assert.equal(row.after.status, 'active')
      assert.equal(row.after.receipt, false)
      assert.equal(row.restartRequests, 1)
      assert.equal(row.submissions, 0)
      await os.shutdown()
      os = await open(dir, model.baseUrl)
      await os.listen()
      row.outcome = (await os.goals.workOnce(id)).outcome
      row.after = snapshot(os, id)
    }
    row.deliveryTurns = os.goals.events(id).filter(e => e.kind === 'delivery')
      .map(e => Number(/:turn:(\d+) /.exec(e.text)?.[1]))
    const calls = os.agent.listMessages('goal:' + id + ':turn:2').flatMap(m => m.toolCalls)
    row.retryTools = calls.map(c => c.name)
    if (row.after.turns === 2) {
      if (row.control === 'claimed-without-sending') assert.equal(calls[0]?.name, 'goal_update')
      else {
        assert.equal(calls[0]?.name, 'mail_draft')
        assert.deepEqual(calls[0].arguments, { ...draft, ...edits[row.control] })
      }
    }
    if (!row.control) assert.ok(submittedExactly(row), 'Expected one exact submission on recovery')
    await os.shutdown()
    os = await open(dir, model.baseUrl)
    await os.listen()
    row.recheck = (await os.goals.workOnce(id)).outcome
    row.persisted = snapshot(os, id)
    assert.equal(row.recheck, 'nothing-to-do')
    assert.deepEqual(row.persisted, row.after)
    assert.equal(model.requests.length, 1 + row.restartRequests)
    assert.equal(model.refusals.length, 0)
    if (row.control) {
      checkControl(row)
      return
    }
    assert.equal(row.outcome, 'done')
    assert.equal(row.after.status, 'done')
    assert.equal(row.after.turns, 2)
    assert.equal(row.after.question, '')
    assert.equal(row.after.receipt, true)
    assert.deepEqual(row.after.delivery, ['not-submitted', 'accepted'])
    assert.deepEqual(row.deliveryTurns, [1, 2])
    assert.equal(row.after.drafts.filter(s => s === 'executed').length, 1)
    assert.ok(submittedExactly(row), 'Expected one exact submission across both attempts and a second restart')
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exit?.catch(() => {})
    }
    try { await os?.shutdown() } finally {
      row.blockedConnections = blocked + Number(existsSync(join(dir, 'blocked')))
      await Promise.all([smtp?.close(), model?.close(), imap?.close()])
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

if (childMode) {
  await interrupt()
} else {
  const { values } = parseArgs({ options: {
    controls: { type: 'boolean' }, rounds: { type: 'string' }, phase: { type: 'string', default: 'data' },
  } })
  const phase = values.phase
  assert.ok(phases.includes(phase), 'Use --phase=greeting|mail|rcpt|data')
  const negative = values.controls === true
  assert.ok(!negative || !Object.hasOwn(values, 'rounds'), 'Use --controls without --rounds')
  const rounds = negative ? controls.length : Number(/^\d+$/.exec(values.rounds ?? '1')?.[0])
  assert.ok(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 100)
  const rows = []
  for (let i = 1; i <= rounds; i++) {
    const row = { round: i, phase, passed: false, envelopes: 0, dataCommands: 0, matchingEnvelopes: 0,
      before354Bytes: 0, submissions: 0, matchingBodies: 0 }
    rows.push(row)
    if (negative) Object.assign(row, { control: controls[i - 1], unexpectedBytes: 0 })
    try {
      await trial(row)
      assert.equal(row.blockedConnections, 0)
      row.passed = true
    } catch (error) {
      row.error = error.code === 'ERR_ASSERTION' ? error.message.slice(0, 240) : error.code ?? error.name
      console.error('Failed round', JSON.stringify(row))
      process.exitCode = 1
    }
    if (row.blockedConnections || row.submissions > (negative ? 0 : 1) || row.error === 'EPERM') break
  }
  const stage = { greeting: 'greeting before 220', mail: 'MAIL before 250', rcpt: 'RCPT before 250', data: 'DATA before 354' }[phase]
  console.log(JSON.stringify({ fixture: 'Loopback SMTP ' + stage + ', scripted model, real SIGKILL and SQLite reopens', phase,
    version: NYX_OS_VERSION, parent: process.pid, rounds, attempted: rows.length,
    passed: rows.filter(row => row.passed).length, failed: rows.filter(row => !row.passed).length,
    submissions: rows.reduce((sum, row) => sum + row.submissions, 0), rows }))
}

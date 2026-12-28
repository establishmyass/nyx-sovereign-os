/**
 * Exercise real process interruption and SQLite recovery with local mail sinks.
 * No provider key, recipient or external model. Build first with pnpm run build.
 * node scripts/try-day/recovery.mjs --rounds=100
 * node scripts/try-day/recovery.mjs --ambiguous=10
 * node scripts/try-day/recovery.mjs --delayed=10
 * node scripts/try-day/recovery.mjs --read-reset=10
 * node scripts/try-day/recovery.mjs --read-unavailable=10
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { Socket } from 'node:net'
import { imapWay } from '../../packages/adapters/dist/index.js'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createNyxOs } from '../../packages/cli/dist/index.js'
import { startDeepSeekStandin } from '../../packages/llm/tests/support/deepseek-standin.ts'
import { startImapStandin } from '../../packages/forge/tests/support/imap-standin.ts'
import { startSmtpStandin } from '../../packages/forge/tests/support/smtp-standin.ts'

// Both processes use only local test sockets. A provider setting in the test account
// must never be enough for the fixture to connect to that provider.
const connect = Socket.prototype.connect
let outside = false
Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0]
  const host = typeof options === 'object' ? options.host : args[1]
  if (host !== '127.0.0.1') {
    outside = true
    throw new Error('Unexpected connection in loopback recovery trial')
  }
  return connect.apply(this,args)
}
const original = { ...imapWay }
function localMail(imapPort,smtpPort) {
  const address = port => ({host:'127.0.0.1',port:Number(port),security:'none'})
  for (const name of ['open','tryToSend','send','sentOriginal']) {
    assert.equal(typeof original[name],'function','Rebuild the workspace before the trial.')
    imapWay[name] = (place,...args) => original[name]({...place,imap:address(imapPort),smtp:address(smtpPort)},...args)
  }
}
const isProbe = mode => mode.startsWith('sent-')
const readMode = /^sent-(reset|unavailable)-(search|fetch|revoked|refused|duplicate|exhausted|mixed)$/
const lost = mode => mode==='lost-ack' || isProbe(mode)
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
  if (isProbe(mode)) localMail(imapPort,smtpPort)
  const os = await open(dir, model)
  await os.listen()
  if (isProbe(mode)) await os.forge.accounts.add({provider:'gmail',address:'nyxtrial@gmail.com',password:'app-pass'})
  else await os.forge.accounts.add({ provider: 'other', address: 'owner@example.invalid', password: 'app-pass',
    imapHost: `127.0.0.1:${imapPort}`, smtpHost: `127.0.0.1:${smtpPort}` })
  os.kernel.require('settings').set('policy', { messages: 'allow' })
  const { id } = os.goals.begin({ title: 'Local delivery trial', wish: `Send one itinerary to ${to}`,
    ...(mode==='sent-restricted' ? {tools:new Set(['mail_draft'])} : {}) })
  if (mode === 'before-logout') {
    const send = os.forge.accounts.send.bind(os.forge.accounts)
    os.forge.accounts.send = (payload, record) => send(payload, () => {
      record()
      process.exit(outside ? 74 : 73)
    })
  } else {
    os.kernel.on('forge:draft-decided', ({ status }) => {
      if (status === (lost(mode) ? 'failed' : 'executed')) process.exit(outside ? 74 : 73)
    })
  }
  const { outcome } = await os.goals.workOnce(id)
  console.error('Did not reach interruption point', outcome, os.forge.listDrafts().map(row => row.status))
  process.exit(1)
}

async function trial(mode, disconnectBeforeStore = false) {
  const dir = mkdtempSync(join(tmpdir(), 'nyx-delivery-'))
  const smtp = await startSmtpStandin(lost(mode) ? { acceptance: null, disconnectBeforeStore } : {})
  const [,failure,scenario] = readMode.exec(mode) ?? []
  const revoke = mode==='sent-late-revoked' || scenario==='revoked'
  const exhaust = mode==='sent-missing' || scenario==='exhausted' || scenario==='mixed'
  let probing = false, refusals = 0
  const injected = []
  const imap = await startImapStandin({ gmail:isProbe(mode), fault(name) {
    if (!probing || !failure || name!==(scenario==='fetch' ? 'UID FETCH' : 'UID SEARCH')) return
    if (!injected.length || exhaust) {
      // Alternating errors must share the same persisted limit on read-only checks.
      const fault = scenario==='mixed' && injected.length===1 ? 'reset' : failure
      injected.push(fault)
      return fault
    }
    if (scenario==='refused') { refusals++; return 'reject' }
  } })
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
      env: { PATH: process.env.PATH, HOME: dir, TMPDIR: tmpdir(), NYX_RECOVERY_CHILD: '1', LANG: 'C.UTF-8', NODE_NO_WARNINGS: '1' },
    })
    const [status, signal] = await once(child, 'exit')
    assert.equal(status, 73, `Child did not exit at the intended point (${status ?? signal}).`)
    assert.equal(smtp.submissions, 1)
    assert.equal(smtp.mails.length, disconnectBeforeStore ? 0 : 1)
    if (isProbe(mode)) {
      localMail(imap.port,smtp.port)
      const copy = smtp.mails[0].raw
      assert.match(copy,/Message-ID: <[0-9a-f-]{36}@gmail\.com>/i)
      if (mode!=='sent-missing' && !mode.startsWith('sent-late')) imap.put('Sent',mode==='sent-altered' ? copy + 'changed' : copy)
      if (mode==='sent-duplicate') imap.put('Sent',copy)
    }
    os = await open(dir, model)
    if (mode==='sent-revoked') os.kernel.require('settings').set('policy',{messages:'ask'})
    await os.listen()
    const [goal] = os.goals.list()
    assert.equal(goal.turns, 1)
    const interrupted = os.agent.listMessages(`goal:${goal.id}:turn:1`)
    assert.ok(interrupted.some(m => m.toolCalls.some(call => call.name === 'mail_draft')))
    assert.ok(!interrupted.some(m => m.toolName === 'mail_draft'))
    const start = imap.commands.length
    probing = true
    let now = Date.now()
    let { outcome } = await os.goals.workOnce(goal.id, now)
    // Jump only the scheduler tick. Re-open the real database between each pair of probes.
    const waits = exhaust || mode==='sent-late' ? 2 : failure || mode.startsWith('sent-late-') ? 1 : 0
    for (let i=0;i<waits;i++) {
      assert.equal(outcome,'waits')
      const held = os.goals.need(goal.id)
      assert.equal(held.question,'')
      assert.equal(held.status,'waiting')
      assert.equal(held.turns,1)
      assert.equal(held.receipt,null)
      assert.equal(held.waitUntil,now + (i===0 ? 30_000 : 90_000))
      assert.equal(model.requests.length,0)
      assert.equal(smtp.mails.length,1)
      await os.shutdown()
      os = await open(dir,model)
      if (revoke) os.kernel.require('settings').set('policy',{messages:'ask'})
      await os.listen()
      const reads = imap.commands.length
      now = held.waitUntil
      assert.equal((await os.goals.workOnce(goal.id, now-1)).outcome,'nothing-to-do')
      assert.equal(imap.commands.length,reads)
      if (mode.startsWith('sent-late') && i===waits-1) {
        const copy = smtp.mails[0].raw
        imap.put('Sent',mode==='sent-late-altered' ? copy + 'changed' : copy)
      }
      if (scenario==='duplicate') imap.put('Sent',smtp.mails[0].raw)
      outcome = (await os.goals.workOnce(goal.id, now)).outcome
      if (revoke) assert.equal(imap.commands.length,reads)
    }
    assert.equal(outside,false)
    if (isProbe(mode)) {
      const reads = imap.commands.slice(start)
      assert.equal(reads.some(command=>/^(APPEND|UID (STORE|MOVE)|EXPUNGE|SELECT)/.test(command)),false)
      if (mode==='sent-restricted' || mode==='sent-revoked') assert.equal(reads.length,0)
      else assert.ok(reads.some(command=>command.startsWith('UID SEARCH HEADER Message-ID')))
      if (failure) {
        assert.deepEqual(injected,scenario==='mixed' ? ['unavailable','reset','unavailable'] : Array(exhaust ? 3 : 1).fill(failure))
        assert.equal(refusals,scenario==='refused' ? 1 : 0)
        for (const command of ['EXAMINE ', 'UID SEARCH HEADER Message-ID']) {
          assert.equal(reads.filter(line=>line.startsWith(command)).length,revoke ? 1 : waits+1)
        }
        const fetches = scenario==='fetch' ? 2 : scenario==='search' ? 1 : 0
        assert.equal(reads.filter(line=>line.startsWith('UID FETCH')).length,fetches)
      }
    }
    assert.equal(smtp.submissions, 1, 'Second DATA submission')
    assert.equal(smtp.mails.length, disconnectBeforeStore ? 0 : 1)
    const records = os.goals.events(goal.id).filter(e => e.kind === 'delivery')
    assert.equal(records.length, waits+1)
    for (const event of records.slice(0,waits)) assert.match(event.text,/: pending$/)
    const last = records.at(-1).text
    if (mode==='sent-match' || mode==='sent-late' || scenario==='search' || scenario==='fetch') {
      assert.equal(outcome,'done')
      assert.match(last,/: sent-copy$/)
      assert.ok(JSON.stringify(model.requests[0].messages).includes('matching provider-side sent copy'))
      assert.ok(JSON.stringify(model.requests[1].messages).includes('alreadyAccepted'))
      assert.equal(os.forge.listDrafts()[0].status,'executed')
      const id = /Message-ID: (<[^>]+>)/i.exec(smtp.mails[0].raw)[1]
      assert.ok(!JSON.stringify(model.requests).includes(id))
    } else if (lost(mode)) {
      assert.equal(outcome, 'asks')
      assert.equal(os.goals.need(goal.id).question, 'delivery')
      assert.equal(os.goals.need(goal.id).receipt, null)
      assert.match(last,exhaust ? /: pending$/ : /: unknown$/)
      if (mode==='lost-ack') {
        await os.shutdown()
        os = await open(dir, model)
        await os.listen()
        assert.equal((await os.goals.workOnce(goal.id)).outcome, 'nothing-to-do')
        const held = os.goals.need(goal.id)
        assert.equal(held.status, 'asking')
        assert.equal(held.question, 'delivery')
        assert.equal(held.receipt, null)
        assert.equal(smtp.submissions, 1)
        assert.equal(smtp.mails.length, disconnectBeforeStore ? 0 : 1)
        assert.equal(outside, false)
        assert.equal(model.requests.length, 0)
        return { submissions: smtp.submissions, stored: smtp.mails.length, status: held.status, question: held.question,
          receipt: held.receipt, restartModelRequests: model.requests.length }
      }
      assert.equal(model.requests.length, 0)
    } else {
      assert.equal(outcome, 'done')
      assert.match(last, /: accepted$/)
      assert.ok(JSON.stringify(model.requests[0].messages).includes('transport accepted'))
      assert.ok(JSON.stringify(model.requests[1].messages).includes('alreadyAccepted'))
      assert.ok(JSON.stringify(model.requests.at(-1).messages).includes('transport accepted'))
    }
  } finally {
    await os?.shutdown()
    Object.assign(imapWay,original)
    await Promise.all([model.close(), smtp.close(), imap.close()])
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--child') {
  const [dir, imap, smtp, mode] = process.argv.slice(3)
  assert.equal(process.env.NYX_RECOVERY_CHILD, '1')
  assert.equal(process.env.HOME, dir)
  assert.equal(dirname(resolve(dir)), resolve(tmpdir()))
  assert.match(basename(dir), /^nyx-delivery-[a-zA-Z0-9]{6}$/)
  for (const port of [imap, smtp]) assert.ok(/^\d+$/.test(port) && Number(port) >= 1024 && Number(port) < 65536)
  if (!readMode.test(mode)) assert.match(mode, /^(before-logout|before-tool-result|lost-ack|sent-(match|missing|altered|duplicate|revoked|restricted|late|late-altered|late-revoked))$/)
  await interrupt(dir, imap, smtp, mode)
} else if (process.argv[2]?.startsWith('--ambiguous=')) {
  const rounds = Number(/^--ambiguous=(\d+)$/.exec(process.argv[2])?.[1])
  assert.ok(Number.isSafeInteger(rounds) && rounds>0 && rounds<=1000)
  const pairs = []
  // Only the parent controls whether DATA is stored. The child and recovery logic see the same protocol.
  for (let i=0;i<rounds;i++) {
    const before = await trial('lost-ack',true)
    const after = await trial('lost-ack')
    assert.deepEqual({ ...before, stored: 1 }, after)
    pairs.push({ before, after })
  }
  console.log(JSON.stringify({ fixture:'Loopback SMTP, same unanswered DATA before or after storage, scripted model, child exit and two database reopens', pairs }))
} else if (/^--read-(reset|unavailable)=/.test(process.argv[2])) {
  const [,failure,value] = /^--read-(reset|unavailable)=(\d+)$/.exec(process.argv[2]) ?? []
  const rounds = Number(value)
  assert.ok(Number.isSafeInteger(rounds) && rounds>=2 && rounds<=1000)
  const controls = ['revoked','refused','duplicate','exhausted']
  if (failure==='unavailable') controls.push('mixed')
  const cases = {[`sent-${failure}-search`]:Math.ceil(rounds/2),[`sent-${failure}-fetch`]:Math.floor(rounds/2)}
  for (const scenario of controls) cases[`sent-${failure}-${scenario}`] = 1
  for (const [mode,count] of Object.entries(cases)) {
    for (let i=0;i<count;i++) await trial(mode)
    console.error(mode,count,'passed')
  }
  const reason = failure==='unavailable' ? 'NO [UNAVAILABLE]' : 'reset'
  console.log(JSON.stringify({ fixture:`Loopback Gmail-style Sent, lost SMTP ACK, IMAP ${reason} after authentication and EXAMINE, scripted model, child exit, database reopens, simulated scheduler ticks`,
    cases, confirmedSentCopies:rounds,safelyPaused:controls.length,duplicateSubmissions:0,nonLoopbackConnections:0 }))
} else if (process.argv[2]?.startsWith('--delayed=')) {
  const rounds = Number(/^--delayed=(\d+)$/.exec(process.argv[2])?.[1])
  assert.ok(Number.isSafeInteger(rounds) && rounds>0 && rounds<=1000)
  const cases = {'sent-late':rounds,'sent-late-revoked':1,'sent-late-altered':1}
  for (const [mode,count] of Object.entries(cases)) {
    for (let i=0;i<count;i++) await trial(mode)
    console.error(mode,count,'passed')
  }
  console.log(JSON.stringify({ fixture:'Loopback IMAP and SMTP, delayed sent copy, no final ACK, scripted model, child exit, database reopens, simulated scheduler ticks',
    cases, confirmedSentCopies:rounds,safelyPaused:2,duplicateSubmissions:0,nonLoopbackConnections:0 }))
} else if (process.argv[2]?.startsWith('--sent=')) {
  const rounds = Number(/^--sent=(\d+)$/.exec(process.argv[2])?.[1])
  assert.ok(Number.isSafeInteger(rounds) && rounds>0 && rounds<=1000)
  const cases = {'sent-match':rounds,'sent-missing':1,'sent-altered':1,'sent-duplicate':1,'sent-revoked':1,'sent-restricted':1}
  for (const [mode,count] of Object.entries(cases)) {
    for (let i=0;i<count;i++) await trial(mode)
    console.error(`${mode}: ${count} passed`)
  }
  console.log(JSON.stringify({ fixture:'Loopback Gmail-style IMAP and SMTP, no final ACK, scripted model, interrupted child process and simulated scheduler ticks for misses',
    cases, confirmedSentCopies:rounds,safelyPaused:5,duplicateSubmissions:0,nonLoopbackConnections:0 }))
} else {
  assert.ok(!process.argv[2] || /^--rounds=\d+$/.test(process.argv[2]))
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

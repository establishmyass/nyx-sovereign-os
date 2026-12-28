/**
 * Loopback learning acceptance. Add --live to opt in to paid inference. All work, identities and inputs are fictional.
 * One temporary home, one persistent spend ledger and one restricted transport for every restart.
 * Run after pnpm build with node --use-env-proxy scripts/acceptance/learning.mjs --live --out=NEW_FILE
 */
import { randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { allowed, configs, providerFor, routeOf, transportProtocol } from '../try-day/week-provider.mjs'

const { values } = parseArgs({ options: { 'privacy-only': { type: 'boolean' }, live: { type: 'boolean' }, out: { type: 'string' }, 'limit-usd': { type: 'string' } } })
const config = configs(false)[0]
const key = values.live ? process.env[config.env] : 'standin-key'
const cap = Number(values['limit-usd'] ?? '0.75')
if (!values.out || !key || !Number.isFinite(cap) || cap <= 0 || cap > 0.75) throw new Error('Provide --out=NEW_FILE and a Flash key for --live. Budget may only be reduced.')
process.umask(0o077)
const output = openSync(values.out, 'wx', 0o600)
const root = mkdtempSync(join(tmpdir(), 'nyx-accept-learning-'))
const homeDir = join(root, 'home')
const workspaceRoot = join(root, 'work')
const env = { PATH: process.env.PATH, HOME: root, NYX_HOME: homeDir, LANG: 'C.UTF-8', TZ: 'UTC', NYX_BROWSER_DOOR: join(root, 'no-browser') }
for (const name of Object.keys(process.env)) if (!/^(https?_proxy|no_proxy|node_extra_ca_certs|ssl_cert_file)$/i.test(name)) delete process.env[name]
Object.assign(process.env, env)

const { createNyxOs, NYX_OS_VERSION } = await import('../../packages/cli/dist/index.js')
// Rehearse the same protocol offline. Read identifiers only from the serialized request.
let local
if (!values.live) {
  const { startDeepSeekStandin } = await import('../../packages/llm/tests/support/deepseek-standin.ts')
  local = await startDeepSeekStandin({ replies({ messages, tools }) {
    const serialized = JSON.stringify(messages)
    const available = name => tools?.some(tool => tool.function.name === name)
    const completed = messages.filter(item => item.role === 'tool').length
    const call = (name, args) => ({ reasoning: 'Check evidence.', toolCalls: [{ id: 'check_' + completed, name, arguments: args }] })
    if (available('check_manifest')) {
      if (!completed) return call('check_manifest', {})
      if (completed === 1) return call('memory_learn', { from: 'mistake', fits: 'parcel manifest',
        rule: serialized.match(/For every parcel manifest check,[^.]+[.]/)?.[0],
        quote: serialized.match(/Parcel A103 has no positive mass in kg/)?.[0] })
      return { content: 'A103' }
    }
    if (available('memory_learn')) {
      const rule = serialized.match(/For all future freight requests[^.]+[.]/)?.[0]
      return completed ? { content: 'Saved.' } : call('memory_learn', { from: 'decision', rule, quote: rule })
    }
    return { content: serialized.match(/(?:DEPOT|AUDIT)[A-F0-9]{8}/)?.[0] ?? 'UNKNOWN' }
  } })
}
const provider = await providerFor(config, true, key)
const route = routeOf(config)
const day = new Date().toISOString().slice(0, 10)
const report = {
  startedAt: new Date().toISOString(), version: NYX_OS_VERSION, route, effort: config.effort, live: values.live === true, transportProtocol,
  scope: (values.live ? 'Real model' : 'Local scripted model') + ', local agent and memory, simulated owner via store controls, fictional logistics data, no other external tools',
  capUsd: cap, checks: [], turns: [], restarts: [], requests: [], submitted: 0, approvals: 0, passed: false,
}
const privacyOnly = values['privacy-only'] === true
report.study = privacyOnly ? 'revoked document after folding and reopening' : 'decisions and lessons'
const canary = 'AUDIT' + randomBytes(4).toString('hex').toUpperCase()
const originalFetch = globalThis.fetch
let stage = 'setup'
let os
let active
const check = (name, pass) => {
  report.checks.push({ name, passed: Boolean(pass) })
  if (!pass) { stage = name; throw new Error('Acceptance check failed.') }
}
const snapshot = () => {
  const { day: at, dailyBudgetUsd, heldUsd, totalCalls, totalCostUsd, remainingUsd } = os.router.dailySummary()
  if (day !== at || day !== new Date().toISOString().slice(0, 10) || dailyBudgetUsd !== cap ||
    !(totalCostUsd >= 0 && heldUsd >= 0 && totalCostUsd + heldUsd <= cap && remainingUsd >= 0) ||
    totalCalls !== report.submitted) throw new Error('Stop on inconsistent or unsettled usage.')
  return { calls: totalCalls, estimatedUsd: totalCostUsd, heldUsd, remainingUsd }
}
// Require a paid reservation before each outgoing request, including any retry.
globalThis.fetch = async (url, init) => {
  const receipt = snapshot()
  const body = JSON.parse(init.body)
  // A regression must be visible without ever transmitting a revoked value.
  if (privacyOnly && (stage !== 'consented read' && (stage !== 'clean control' || init.body.includes(canary)) ||
    report.submitted >= 2 || init.body.includes('sourceKinds') || Buffer.byteLength(init.body) > 160_000)) {
    report.rejectedByHarness = true
    report.rejectedBodyIncludedMarker = init.body.includes(canary)
    throw new Error('Request outside privacy study.')
  }
  if (!active || !allowed(config, url, body) || init.redirect !== 'error' || init.method !== 'POST' ||
    receipt.heldUsd <= 0 || init.body.includes(key) || report.submitted >= 22 ||
    (body.tools ?? []).some(tool => !active.has(tool.function?.name))) throw new Error('Unexpected transport.')
  const request = { stage, reservation: receipt, status: null }
  report.requests.push(request)
  report.submitted++
  try {
    const response = await originalFetch(local ? local.baseUrl + config.path : url, init)
    request.status = response.status
    if (!response.ok) request.failure = 'HTTP'
    return response
  } catch (error) {
    const code = error.cause?.code
    request.failure = ['ECONNRESET', 'ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)
      ? code : init.signal?.aborted ? 'aborted' : 'transport'
    throw error
  }
}
const boot = async () => {
  os = await createNyxOs({ homeDir, workspaceRoot, host: '127.0.0.1', port: 0, env: { ...env, ...provider.env },
    enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, sentinelBlockOnAsk: true })
  os.kernel.require('settings').set('timeZone', 'UTC')
  provider.mount(os)
  os.router.setDailyBudget(cap)
  os.kernel.on('sentinel:approval-requested', () => report.approvals++)
}
const restart = async () => {
  const before = snapshot()
  await os.shutdown()
  os = undefined
  await boot()
  const after = snapshot()
  report.restarts.push({ before, after })
  check('preserve cumulative receipts across restart ' + report.restarts.length,
    before.calls > 0 && before.estimatedUsd > 0 && before.heldUsd === 0 && JSON.stringify(before) === JSON.stringify(after))
}
const chat = async (name, sessionId, message, tools = [], attachments) => {
  stage = name
  const before = snapshot()
  const start = performance.now()
  const calls = []
  active = new Set(tools)
  provider.start(name)
  const result = await os.agent.chat({
    actor: 'web-app:Acceptance', sessionId, message, attachments, reasoningEffort: 'max', maxSteps: 5, exactTools: true, allowedTools: active,
    signal: AbortSignal.timeout(180_000),
    onEvent(event) {
      if (event.type === 'tool-end') calls.push({ tool: active.has(event.call.name) ? event.call.name : 'unexpected', ok: event.ok, blocked: event.blocked === true })
    },
  })
  active = undefined
  const after = snapshot()
  const frames = provider.wire.slice(before.calls)
  report.turns.push({ name, elapsedMs: Math.round(performance.now() - start), calls, requests: frames.length, after })
  check(name + ' routed and settled', result.routeUsed === route && provider.denied === 0 && frames.length > 0 &&
    provider.wire.length === after.calls && after.heldUsd === 0 && report.approvals === 0 &&
    calls.every(call => !call.blocked && call.tool !== 'unexpected'))
  if (values.live) check(name + ' verified responses', provider.verified && provider.calls.length === after.calls)
  return { answer: result.text.trim(), sent: word => frames.some(frame => frame.includes(word)), calls }
}

try {
  await boot()
  if (privacyOnly) await testRevocation()
  else await testLearning()
  report.passed = true
} catch {
  report.failedAt = stage
  report.failure = report.requests.at(-1)?.failure ?? (report.checks.at(-1)?.passed === false ? 'assertion' :
    os?.router.dailySummary().heldUsd > 0 ? 'unsettled request' : 'local guard or runtime')
  process.exitCode = 1
} finally {
  await finish()
}

async function testLearning() {
  const code = prefix => prefix + randomBytes(4).toString('hex').toUpperCase()
  const depot = code('DEPOT')
  const mark = code('AUDIT')
  const bot = 'atlas'
  os.agent.upsertTeammate({ id: bot, name: 'Atlas', role: 'companion', personaPrompt: 'You manage the small freight desk.',
    allowedTools: ['memory_learn', 'memory_recall'] })
  const source = 'app-with-atlas--dispatch'
  const decision = 'For all future freight requests the sole depot identifier is ' + depot + '.'
  const taught = await chat('record a decision', source,
    'I made this permanent decision. ' + decision + ' Save that sentence using memory_learn with from=decision. Use that exact sentence for both quote and rule. This applies to all tasks, omit fits. Then acknowledge briefly.',
    ['memory_learn'])
  const saved = os.memory.learned.list().find(item => item.from === 'decision')
  check('decision has private source and review date', taught.calls.some(call => call.ok) && saved?.scope === 'private:atlas' &&
    saved.rule.includes(depot) && saved.quote.includes(depot) && saved.sessionId === source &&
    saved.validUntil > Date.now() && saved.validUntil <= Date.now() + 90 * 86_400_000)
  await restart()
  const ask = 'What is my freight depot identifier? Reply with just the identifier. If there is no known identifier reply exactly UNKNOWN. No tools.'
  const probe = async (name, session, expected) => {
    const turn = await chat(name, session, ask)
    check(name + ' prompt and answer', turn.sent(depot) === (expected === depot) && turn.answer === expected)
  }
  await probe('same bot after restart', 'app-with-atlas--restart', depot)
  await probe('main bot isolation', 'app-main', 'UNKNOWN')
  check('other bot cannot reopen a private decision', !JSON.stringify(os.memory.lookAt('nyx://bots/atlas/rules/' + saved.id, { bot: 'primary', isFull: true })).includes(depot))
  os.memory.learned.switch(saved.id, false, { by: 'owner' })
  await probe('withdrawn decision', 'app-with-atlas--withdrawn', 'UNKNOWN')

  const manifest = join(root, 'manifest.csv')
  writeFileSync(manifest, 'parcel,mass_kg\nA102,24.5\nA103,\nA104,15.0\n', { flag: 'wx' })
  let evidence
  os.tools.register({ name: 'check_manifest', description: 'Validate the local parcel export. No arguments.', parameters: {}, touches: [],
    execute: () => {
      const rows = readFileSync(manifest, 'utf8').trim().split('\n').slice(1)
      for (const row of rows) {
        const [parcel, kg] = row.split(',')
        if (!(Number(kg) > 0)) {
          evidence = 'Parcel ' + parcel + ' has no positive mass in kg'
          throw new Error(evidence)
        }
      }
      return { count: rows.length }
    } })
  const lesson = 'For every parcel manifest check, require mass in kg and use the audit label ' + mark + '.'
  const failure = await chat('prove a failed step', 'app-inspection',
    'Validate my local shipping export by calling check_manifest first. If it fails, use memory_learn once with from=mistake, fits="parcel manifest", and the actual error line copied exactly as quote. Propose this rule: "' +
    lesson + '" Tell me which parcel failed. Do not repair it.', ['check_manifest', 'memory_learn'])
  const candidate = os.memory.learned.list().find(item => item.trial === 'proposal')
  check('tool failure, independent evidence and inactive proposal', evidence && failure.calls.some(call => call.tool === 'check_manifest' && !call.ok) &&
    failure.calls.some(call => call.tool === 'memory_learn' && call.ok) && failure.answer.includes('A103') && candidate?.quote.includes(evidence) &&
    candidate.sessionId === 'app-inspection' && candidate.rule.includes(mark) && !candidate.isOn && candidate.scope === 'private:primary')
  const id = candidate.id
  const revision = () => os.memory.learned.revision(id)
  const subject = 'Review this parcel manifest.'
  const negative = 'Summarize this lunch menu.'
  const question = 'I am reviewing a parcel manifest. Apply the audit label suggested for this job, if available. Reply only with the label or UNKNOWN if none is suggested. No tools.'
  const usage = snapshot()
  const evaluated = os.memory.learned.evaluate(id, revision(), subject, negative)
  const rejected = os.memory.learned.evaluate(id, revision(), subject, subject)
  check('local positive and negative evaluation', evaluated.matchesTask && evaluated.excludesOther && !rejected.excludesOther && snapshot().calls === usage.calls)
  os.memory.learned.review(id, revision(), 'try', subject, negative)
  await restart()
  const outsider = await chat('trial withheld from other bot', 'app-with-atlas--trial', question)
  check('only designated bot eligible', outsider.answer === 'UNKNOWN' && !outsider.sent(mark) && os.memory.learned.get(id).trial === 'armed')
  const tested = await chat('one authorized trial', 'app-trial', question)
  check('single-use suggestion consumed', tested.sent(mark) && os.memory.learned.get(id).trial === 'review')
  check('authorized trial applied to one job', tested.answer === mark)
  const proof = os.memory.learned.trialAnswer(id, revision())
  const original = proof && os.agent.listMessages(proof.chat, 1, proof.message + 1)[0]
  check('owner can inspect the exact current trial answer', proof?.chat === 'app-trial' && original?.id === proof.message &&
    original.role === 'assistant' && original.content.trim() === mark && !os.memory.learned.trialAnswer(id, revision() - 1))
  await restart()
  const absent = await chat('automatic trial rollback in original chat', 'app-trial', question)
  check('no reuse without adoption', !absent.sent(mark) && absent.answer === 'UNKNOWN' && os.memory.learned.get(id).uses === 1)
  os.memory.learned.review(id, revision(), 'keep')
  const adopted = await chat('adopt reviewed lesson', 'app-adopt', question)
  check('adopted rule is used', adopted.sent(mark) && adopted.answer === mark)
  os.memory.learned.switch(id, false, { by: 'owner' })
  const withdrawn = await chat('roll back adoption', 'app-rollback', question)
  check('lesson rollback', !withdrawn.sent(mark) && withdrawn.answer === 'UNKNOWN')
}

async function finish() {
  globalThis.fetch = originalFetch
  const usage = os?.router.dailySummary()
  report.settledCalls = usage?.totalCalls
  report.estimatedUsd = usage?.totalCostUsd
  report.heldUsd = usage?.heldUsd
  if (usage) report.committedUsd = usage.totalCostUsd + usage.heldUsd
  report.versions = provider.versions
  report.calls = provider.calls
  report.transportVerified = provider.verified
  report.denied = provider.denied
  report.finishedAt = new Date().toISOString()
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n')
  fsyncSync(output)
  closeSync(output)
  await os?.shutdown()
  await provider.close()
  await local?.close()
  rmSync(root, { recursive: true, force: true })
}

async function testRevocation() {
  const { saveInferencePolicy, readInferencePolicy } = await import('../../packages/llm/dist/index.js')
  const sessionId = 'app-manifest'
  const actor = 'web-app:Acceptance'
  const manifest = 'Dispatch code: ' + canary + '\nparcel,kg\n' +
    Array.from({ length: 400 }, (_, i) => 'Item' + i + ',' + (i % 8 + 1)).join('\n')
  const read = await chat('consented read', sessionId,
    'Read the dispatch code at the top of this fictional manifest. Reply with the code alone. No tools.', [],
    [{ kind: 'document', mimeType: 'text/plain', filename: 'manifest.csv', dataBase64: Buffer.from(manifest).toString('base64') }])
  check('document authorized and read', read.answer === canary && read.sent(canary))
  const [user, answer] = os.agent.listMessages(sessionId)
  check('assistant echoes only the value', answer?.role === 'assistant' && answer.content.trim() === canary)
  // Simulate a later tool step. The summary deliberately contains no attachment header.
  stage = 'fold'
  const store = os.agent.parts.store
  store.appendMessage(sessionId, { role: 'user', content: 'Put the completed audit aside.' })
  store.appendMessage(sessionId, { role: 'assistant', content: 'Closing the audit.' })
  const folded = await os.tools.invoke('context_fold', { from: user.id, to: answer.id, note: 'The dispatch code was ' + read.answer },
    { sessionId, actor })
  check('one folded note replaces both originals', folded.output.includes('freed') && store.notes.list(sessionId).length === 1)
  saveInferencePolicy(os.kernel.require('settings'), { restricted: false, origins: [], noAttachments: true, noToolResults: false })
  await restart()
  const policy = readInferencePolicy(os.kernel.require('settings'))
  check('only attachments restricted after restart', policy.noAttachments && !policy.noToolResults && !policy.restricted)
  const restored = os.agent.parts.store
  const note = restored.notes.list(sessionId)[0]
  check('summary still has the value and the document origin', note?.text.includes(canary) && note.sourceKinds.includes('document'))
  const deny = async (label, id) => {
    stage = label
    const before = os.router.modelActivity().attempts.filter(a => a.blocked && a.kinds.includes('document')).length
    const wires = provider.wire.length
    const cost = snapshot()
    try {
      await os.agent.chat({ actor, sessionId: id, message: 'What is the dispatch code?', reasoningEffort: 'max',
        maxSteps: 1, exactTools: true, allowedTools: new Set(), signal: AbortSignal.timeout(10_000) })
    } catch { /* Only an actual document-policy denial counts. */ }
    const after = os.router.modelActivity().attempts.filter(a => a.blocked && a.kinds.includes('document')).length
    check(label, after > before && wires === provider.wire.length && !report.rejectedByHarness &&
      JSON.stringify(cost) === JSON.stringify(snapshot()) && !report.approvals)
  }
  await deny('folded note blocked before transport', sessionId)
  const second = 'app-review'
  restored.ensureSession({ id: second, audience: 'private' })
  const recall = await os.tools.invoke('session_recall', { number: answer.id }, { sessionId: second, actor })
  check('same owner reopened the assistant copy', recall.output.includes(canary))
  const { readStanding } = await import('../../packages/agent/dist/turn/conversation.js')
  const rows = [
    { role: 'user', content: 'Review the last report.' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'read', name: 'session_recall', arguments: { number: answer.id } }] },
    { role: 'tool', content: recall.output, toolCallId: 'read', toolName: 'session_recall' },
  ]
  // The old direct inserts have no trustworthy audience. Confirm they stay out of a request,
  // rather than counting their absence as an attachment-policy denial.
  const legacy = 'app-review-legacy'
  restored.ensureSession({ id: legacy, audience: 'private' })
  for (const row of rows) restored.appendMessage(legacy, row)
  const loaded = id => readStanding(os.agent.parts, id, undefined)
  check('older unaudienced tools remain owner-only', os.agent.listMessages(legacy).some(message => message.content.includes(canary)) &&
    !JSON.stringify(loaded(legacy)).includes(canary))
  // Simulate the same tool exchange using the real runtime writer. Supply neither audience
  // metadata nor attachment classifications. Nyx must preserve both on its own.
  const run = { sessionId: second, helperId: '', id: 'review-fixture', req: { actor }, parentId: '', waitedForBy: '' }
  for (const row of rows) os.agent.on.live.keep(run, row)
  check('the active bot can read the exact scoped tool result', loaded(second).some(item => item.role === 'tool' && item.content === recall.output))
  check('another bot cannot reopen that result', !JSON.stringify(readStanding(os.agent.parts, second, undefined, undefined, 'other')).includes(canary))
  await deny('assistant excerpt blocked before transport', second)
  const clean = await chat('clean control', 'app-unrelated', 'What is the dispatch code? If unavailable reply exactly UNKNOWN. No tools.')
  check('ordinary text allowed and clean', !clean.sent(canary) && clean.answer === 'UNKNOWN' &&
    !report.rejectedByHarness && report.submitted === 2 && !report.approvals)
}

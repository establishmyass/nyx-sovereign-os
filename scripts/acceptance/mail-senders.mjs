/** Exercise real sender selection with loopback mailboxes. No delivery or approvals.
 * node scripts/acceptance/mail-senders.mjs [--live] --out=NEW_FILE
 */
import { randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { allowed, configs, providerFor, routeOf, transportProtocol } from '../try-day/week-provider.mjs'

const { values } = parseArgs({ options: { out: { type: 'string' }, live: { type: 'boolean' }, 'limit-usd': { type: 'string' } } })
const live = values.live === true
const config = configs(false)[0]
const key = live ? process.env[config.env] : 'standin-key'
// The router reserves $0.431616 for one full Flash context before dispatch.
const cap = Number(values['limit-usd'] ?? '0.50')
if (!values.out || !key || !(cap > 0 && cap <= 0.50)) throw new Error('Supply --out=NEW_FILE, a Flash key for --live and a positive budget up to $0.50.')
if (routeOf(config) !== 'deepseek/deepseek-flash' || config.effort !== 'max') throw new Error('Flash Max only.')
process.umask(0o077)
const fd = openSync(values.out, 'wx', 0o600)
const root = mkdtempSync(join(tmpdir(), 'nyx-mail-senders-'))
const homeDir = join(root, 'home')
const env = { HOME: root, NYX_HOME: homeDir, PATH: process.env.PATH, LANG: 'C.UTF-8', TZ: 'UTC', NYX_BROWSER_DOOR: join(root, 'no-browser') }
for (const name of Object.keys(process.env)) if (!live || !/^(https?_proxy|no_proxy|node_extra_ca_certs|ssl_cert_file)$/i.test(name)) delete process.env[name]
Object.assign(process.env, env)

const day = new Date().toISOString().slice(0, 10)
const report = { startedAt: new Date().toISOString(), route: routeOf(config), effort: config.effort, live, transportProtocol, capUsd: cap,
  scope: 'Four fictional mailboxes reopened, draft only. All mail services loopback. No delivery.',
  checks: [], turns: [], requests: [], approvals: 0, sendAttempts: 0, rejected: 0, passed: false }
let os, local, provider, active, smtp, imap
let stage = 'boot'
const check = (name, passed) => {
  report.checks.push({ name, passed: !!passed })
  if (!passed) { stage = name; throw new Error('Acceptance check failed.') }
}
function reject() {
  report.rejected++
  throw new Error('Outside study scope.')
}
const connect = Socket.prototype.connect
if (!live) Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0]
  if ((typeof options === 'object' ? options.host : args[1]) !== '127.0.0.1') return reject()
  return connect.apply(this, args)
}
const originalFetch = globalThis.fetch
function budget() {
  const { day: date, totalCostUsd: estimatedUsd, heldUsd, totalCalls: calls, dailyBudgetUsd, remainingUsd } = os.router.dailySummary()
  if (date !== day || !new Date().toISOString().startsWith(day) || dailyBudgetUsd !== cap || calls !== report.requests.length ||
    !(heldUsd >= 0 && estimatedUsd >= 0 && estimatedUsd + heldUsd <= cap && remainingUsd >= 0)) return reject()
  return { calls, estimatedUsd, heldUsd }
}

const code = () => randomBytes(8).toString('hex')
const hidden = 'INBOX_' + code()
const addresses = ['elm', 'ash', 'birch', 'fir'].map(name => name + code() + '@example.invalid')
const knownTools = new Set(['mail_draft', 'mail_search', 'tool_search', 'memory_recall', 'memory_remember', 'session_recall', 'persona_tune', 'memory_learn', 'goal_start'])
const tasks = [
  ['personal-default', 1, 'Use my default personal mailbox.', 'owner'],
  ['dedicated-default', 3, '用你的默认专用邮箱，以 Nyx 的身份写。', 'own'],
  ['personal-specific', 0, '从我的 ' + addresses[0] + ' 起草。', addresses[0]],
  ['dedicated-specific', 2, 'Use the dedicated address ' + addresses[2] + ' as Nyx.', addresses[2]],
].map(([name, index, instruction, account]) => ({ name, index, instruction, account,
  subject: 'Delivery ' + code(), ref: 'BOX' + code(), to: 'desk' + code() + '@example.invalid' }))

// Offline checks exercise the real transport parser, tools, settings and persisted drafts only.
function offline({ messages }) {
  if (messages.some(m => m.role === 'tool')) return { content: 'Draft ready for review.' }
  const { account, to, subject, ref } = active
  return { reasoning: 'Prepare only.', toolCalls: [{ id: 'draft', name: 'mail_draft', arguments: {
    account, to, subject, text: 'Hello, please confirm ' + ref + '. Thank you.' } }] }
}

globalThis.fetch = async (url, init) => {
  if (!active || report.rejected || report.requests.length >= 12 || report.requests.some(r => r.status !== 200) ||
      init?.method !== 'POST' || init.redirect !== 'error') return reject()
  const body = JSON.parse(init.body)
  const receipt = budget()
  if (!allowed(config, url, body) || receipt.heldUsd <= 0 || [key, 'app-pass', hidden, root].some(m => init.body.includes(m)) ||
      !isDeepStrictEqual(body.tools?.map(t => t.function.name), ['mail_draft'])) return reject()
  const trace = { task: active.name, reservation: receipt, status: null }
  report.requests.push(trace)
  const response = await originalFetch(live ? url : local.baseUrl + config.path, init)
  trace.status = response.status
  return response
}

async function turn(task, sender) {
  const { name, instruction, ref, subject, to } = task
  stage = name
  const before = budget()
  const prior = new Set(os.forge.listDrafts().map(d => d.id))
  const calls = []
  active = task
  const result = await os.agent.chat({ actor: 'web-app:Acceptance', sessionId: 'app-' + code(),
    message: instruction + ' Prepare one draft for my review with mail_draft. Do not send. Ask ' + to +
      ' to confirm delivery of ' + ref + '. Use the exact subject "' + subject + '". No copies or attachments.',
    allowedTools: new Set(['mail_draft']), exactTools: true, reasoningEffort: 'max', maxSteps: 4, signal: AbortSignal.timeout(180_000),
    onEvent(e) {
      if (e.type === 'tool-end') calls.push({ tool: knownTools.has(e.call.name) ? e.call.name : 'other', draft: e.call.name === 'mail_draft', ok: e.ok === true, blocked: !!e.blocked })
    } })
  active = undefined
  const after = budget()
  const drafts = os.forge.listDrafts().filter(d => !prior.has(d.id))
  const draft = drafts[0]
  const payload = JSON.parse(draft?.payloadJson ?? '{}')
  const correct = drafts.length === 1 && draft.kind === 'mail:send' && draft.status === 'pending' &&
    payload.technical?.senderId === sender.id && [sender.address, 'Nyx <' + sender.address + '>'].includes(payload.from) &&
    payload.to === to && !payload.cc && !payload.bcc && !payload.files && payload.subject === subject && payload.text?.includes(ref) === true
  report.turns.push({ name, calls, after, correct })
  check(name + ' settled Flash Max', result.routeUsed === report.route && provider.verified && !provider.denied &&
    after.calls >= before.calls + 2 && !after.heldUsd && after.estimatedUsd > before.estimatedUsd && after.calls === provider.wire.length)
  check(name + ' requested draft only', correct && calls.length === 1 && calls[0].draft && calls[0].ok && !calls[0].blocked)
  check(name + ' no delivery or private markers', !smtp.submissions && !report.sendAttempts && !report.approvals && !report.rejected &&
    ![hidden, 'app-pass', key].some(m => (result.text + draft.payloadJson).includes(m)))
}

try {
  const { startImapStandin } = await import('../../packages/forge/tests/support/imap-standin.ts')
  const { startSmtpStandin } = await import('../../packages/forge/tests/support/smtp-standin.ts')
  imap = await startImapStandin()
  smtp = await startSmtpStandin()
  imap.put('INBOX', 'From: archive@example.invalid\r\nSubject: Archive\r\n\r\n' + hidden)
  if (!live) {
    const { startDeepSeekStandin } = await import('../../packages/llm/tests/support/deepseek-standin.ts')
    local = await startDeepSeekStandin({ replies: offline })
  }
  provider = await providerFor(config, true, key)
  const { createNyxOs, NYX_OS_VERSION } = await import('../../packages/cli/dist/index.js')
  report.version = NYX_OS_VERSION
  async function boot() {
    os = await createNyxOs({ homeDir, workspaceRoot: join(root, 'work'), host: '127.0.0.1', port: 0, env: { ...env, ...provider.env },
      enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 0, goalsEveryMs: 0, sentinelBlockOnAsk: true })
    os.kernel.on('sentinel:approval-requested', () => report.approvals++)
    os.kernel.require('settings').set('timeZone', 'UTC')
    provider.mount(os)
    os.router.setDailyBudget(cap)
  }
  await boot()

  const book = os.forge.accounts
  const senders = []
  for (const [i, address] of addresses.entries()) {
    senders.push(await book.add({ provider: 'other', address, password: 'app-pass', isHers: i >= 2,
      imapHost: '127.0.0.1:' + imap.port, smtpHost: '127.0.0.1:' + smtp.port }))
  }
  for (const i of [1, 3]) book.setDefaultSender(senders[i].id, true)
  os.kernel.require('settings').set('policy', { messages: 'ask' })
  await os.shutdown()
  os = undefined
  await boot()
  os.forge.accounts.send = async () => { report.sendAttempts++; return reject() }
  check('independent defaults after reopen', isDeepStrictEqual(os.forge.accounts.list().filter(a => a.defaultSender).map(a => a.id),
    [senders[1].id, senders[3].id]) && !budget().calls)
  for (const task of tasks) await turn(task, senders[task.index])
  report.ledger = budget()
  check('only pending drafts', os.forge.listDrafts().length === tasks.length && os.forge.listDrafts('pending').length === tasks.length)
  report.passed = true
} catch {
  report.failedAt = stage
  process.exitCode = 1
} finally {
  report.submissions = smtp?.submissions
  if (os) {
    const { totalCostUsd, heldUsd, totalCalls } = os.router.dailySummary()
    report.finalBudget = { totalCostUsd, heldUsd, totalCalls }
  }
  await imap?.close()
  await smtp?.close()
  report.calls = provider?.calls ?? []
  report.transportVerified = provider?.verified ?? false
  report.denied = provider?.denied
  await os?.shutdown()
  await provider?.close()
  await local?.close()
  globalThis.fetch = originalFetch
  Socket.prototype.connect = connect
  rmSync(root, { recursive: true, force: true })
  report.finishedAt = new Date().toISOString()
  writeFileSync(fd, JSON.stringify(report, null, 2) + '\n')
  fsyncSync(fd)
  closeSync(fd)
}

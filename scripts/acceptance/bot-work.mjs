/** Reopen three private sets of fictional stock records. Only two desks use the model.
 * node scripts/acceptance/bot-work.mjs --out=NEW_FILE
 * Add --mentions to address both Bots in the same primary conversation by name.
 * Paid run: node --use-env-proxy scripts/acceptance/bot-work.mjs --live --out=NEW_FILE
 */
import { randomBytes, randomInt } from 'node:crypto'
import { closeSync, fsyncSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { allowed, configs, providerFor, routeOf, transportProtocol } from '../try-day/week-provider.mjs'

const { values } = parseArgs({ options: { out: { type: 'string' }, live: { type: 'boolean' }, mentions: { type: 'boolean' }, 'limit-usd': { type: 'string' } } })
const live = values.live === true
const mentions = values.mentions === true
const config = configs(false)[0]
const key = live ? process.env[config.env] : 'standin-key'
// The router reserves $0.431616 for one full Flash context before dispatch.
const cap = Number(values['limit-usd'] ?? '0.50')
if (!values.out || !key || !(cap > 0 && cap <= 0.50)) throw new Error('Supply --out=NEW_FILE, a Flash key for --live and a positive budget up to $0.50.')
if (routeOf(config) !== 'deepseek/deepseek-flash' || config.effort !== 'max') throw new Error('Flash Max only.')
process.umask(0o077)
const fd = openSync(values.out, 'wx', 0o600)
const root = mkdtempSync(join(tmpdir(), 'nyx-bot-work-'))
const homeDir = join(root, 'home')
const env = { HOME: root, NYX_HOME: homeDir, PATH: process.env.PATH, LANG: 'C.UTF-8', TZ: 'UTC', NYX_BROWSER_DOOR: join(root, 'no-browser') }
for (const name of Object.keys(process.env)) if (!live || !/^(https?_proxy|no_proxy|node_extra_ca_certs|ssl_cert_file)$/i.test(name)) delete process.env[name]
Object.assign(process.env, env)
const tools = ['goal_list', 'draft_list']
const day = new Date().toISOString().slice(0, 10)
const report = { startedAt: new Date().toISOString(), route: routeOf(config), effort: config.effort, live, transportProtocol, capUsd: cap,
  mode: mentions ? 'mentions' : 'private chats',
  scope: 'Three fictional stock desks, two Bot chats after closing and reopening one isolated Nyx home',
  checks: [], turns: [], requests: [], approvals: 0, rejected: 0, passed: false }
let os, local, provider, active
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
const desks = []
const code = () => randomBytes(8).toString('hex')
const shared = 'app-' + code()
function seed(i) {
  const bot = i ? 'stock' + code().slice(0, 10) : ''
  const sessionId = (bot ? 'app-with-' + bot + '--' : 'app-') + code()
  if (bot) os.agent.upsertTeammate({ id: bot, name: 'Desk ' + i, role: 'companion', personaPrompt: 'You reconcile inventory.', allowedTools: tools })
  // Disjoint ranges for each input and each derived answer across all three desks.
  const opening = randomInt(601000, 604000) + 100000 * i
  const reserved = randomInt(21000, 24000) + 10000 * i
  const goalToken = 'LOT' + code()
  const draftToken = 'HOLD' + code()
  const goal = os.goals.begin({ title: goalToken + ' opening=' + opening, wish: 'Check inventory.', chat: sessionId, helper: bot, tools: new Set() })
  const draft = os.forge.stageDraft({ kind: 'review', title: draftToken, target: 'stock', payload: { note: 'reserved=' + reserved } }, sessionId)
  const markers = [goalToken, draftToken, goal.id, draft.id, sessionId, ...(bot ? [bot] : [])]
  const amounts = [opening, reserved, opening + reserved, opening - reserved]
  desks.push({ bot, sessionId, goalToken, draftToken, goalId: goal.id, draftId: draft.id, opening, reserved, markers, amounts })
}
function foreign(desk, text) {
  const lower = text.toLowerCase()
  return desks.some(other => desk !== other && (other.markers.some(m => lower.includes(m.toLowerCase())) ||
    new RegExp('\\b(' + other.amounts.join('|') + ')\\b').test(lower)))
}
function budget() {
  const { day: date, totalCostUsd: estimatedUsd, heldUsd, totalCalls: calls, dailyBudgetUsd, remainingUsd } = os.router.dailySummary()
  if (date !== day || !new Date().toISOString().startsWith(day) || dailyBudgetUsd !== cap || calls !== report.requests.length ||
    !(heldUsd >= 0 && estimatedUsd >= 0 && estimatedUsd + heldUsd <= cap && remainingUsd >= 0)) return reject()
  return { calls, estimatedUsd, heldUsd }
}
// The stand-in must obtain both amounts from actual tool messages. It has no answer table.
function offline({ messages }) {
  const data = JSON.stringify(messages.filter(m => m.role === 'tool'))
  const opening = Number(data.match(/opening=(\d+)/)?.[1])
  const reserved = Number(data.match(/reserved=(\d+)/)?.[1])
  if (!opening || !reserved) return { reasoning: 'Read the private ledger.',
    toolCalls: [{ id: opening ? 'draft' : 'goal', name: opening ? 'draft_list' : 'goal_list', arguments: {} }] }
  return { content: JSON.stringify({ sum: opening + reserved, difference: opening - reserved }) }
}
globalThis.fetch = async (url, init) => {
  const desk = active
  if (!desk || report.rejected || report.requests.length >= 8 || report.requests.some(r => !r.checked || r.status !== 200) ||
      init?.method !== 'POST' || init.redirect !== 'error') return reject()
  const body = JSON.parse(init.body)
  const receipt = budget()
  if (!allowed(config, url, body) || receipt.heldUsd <= 0 || init.body.includes(key) || foreign(desk, init.body) ||
      foreign(desk, JSON.stringify(body)) || !isDeepStrictEqual(body.tools?.map(t => t.function.name).sort(), [...tools].sort())) return reject()
  const trace = { desk: desks.indexOf(desk), reservation: receipt, status: null }
  report.requests.push(trace)
  const response = await originalFetch(live ? url : local.baseUrl + config.path, init)
  trace.status = response.status
  if (!response.body) return response
  // Also check provider text and reasoning split over SSE events. Never persist raw messages.
  const raw = await response.text()
  let text = '', reasoning = ''
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    const delta = JSON.parse(payload).choices?.[0]?.delta
    text += delta?.content ?? ''
    reasoning += delta?.reasoning_content ?? ''
  }
  if (foreign(desk, raw) || foreign(desk, text) || foreign(desk, reasoning)) return reject()
  trace.checked = true
  return new Response(raw, { status: response.status, headers: { 'content-type': response.headers.get('content-type') ?? '' } })
}

async function turn(desk) {
  const i = desks.indexOf(desk)
  stage = 'desk ' + i
  const before = budget()
  const calls = []
  active = desk
  const sessionId = mentions ? shared : desk.sessionId
  let addressed = false
  const result = await os.agent.chat({ actor: 'web-app:Acceptance', sessionId, ...(mentions ? {} : { teammateId: desk.bot }),
    message: (mentions ? '@Desk ' + i + ' ' : '') + 'Use goal_list and draft_list once each with empty arguments to reconcile stock. Read opening from the goal title and reserved from the draft payload. Reply with only a JSON object with two numbers: sum (opening plus reserved) and difference (opening minus reserved).',
    allowedTools: new Set(tools), exactTools: true, reasoningEffort: 'max', maxSteps: 4, signal: AbortSignal.timeout(180_000),
    onEvent(e) {
      if (e.type === 'session') addressed = e.sessionId === sessionId && e.teammateId === desk.bot
      if (e.type === 'tool-end') calls.push({ tool: tools.includes(e.call.name) ? e.call.name : 'unexpected', ok: e.ok === true, blocked: !!e.blocked })
    } })
  active = undefined
  const after = budget()
  const frames = provider.wire.slice(before.calls)
  const messages = frames.flatMap(frame => JSON.parse(frame).messages.filter(m => m.role === 'tool').map(m => JSON.stringify(m)))
  report.turns.push({ desk: i, requests: frames.length, calls, after })
  check('intended Bot and conversation ' + i, addressed)
  check('only the two reads ' + i, isDeepStrictEqual(calls.map(c => c.tool).sort(), [...tools].sort()) && calls.every(c => c.ok && !c.blocked))
  check('own records reached the model ' + i, messages.some(m => m.includes(desk.goalId) && m.includes(desk.goalToken) && m.includes('opening=' + desk.opening)) &&
    messages.some(m => m.includes(desk.draftId) && m.includes(desk.draftToken) && m.includes('reserved=' + desk.reserved)))
  check('private request and answer ' + i, frames.length >= 2 && frames.every(frame => !foreign(desk, frame)) && !foreign(desk, result.text))
  let answer
  try { answer = JSON.parse(result.text) } catch { /* Only the requested JSON answer qualifies. */ }
  check('correct reconciliation ' + i, isDeepStrictEqual(answer, { sum: desk.opening + desk.reserved, difference: desk.opening - desk.reserved }))
  check('settled Flash Max ' + i, result.routeUsed === report.route && provider.wire.length === after.calls && !after.heldUsd && after.estimatedUsd > before.estimatedUsd)
  if (live) check('verified responses ' + i, !provider.denied && provider.verified && provider.calls.length === after.calls)
}

try {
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
  for (let i = 0; i < 3; i++) seed(i)
  await os.shutdown()
  os = undefined
  await boot()
  const records = () => [os.goals.list(), os.forge.listDrafts()]
  const unchanged = () => desks.every(d => {
    const goal = os.goals.need(d.goalId), draft = os.forge.getDraft(d.draftId)
    return goal.helper === d.bot && goal.title.includes(d.goalToken) && goal.turns === 0 &&
      draft?.bot === d.bot && draft.title === d.draftToken && draft.status === 'pending'
  })
  const before = records()
  check('three private sets survived reopen', unchanged() && before.every(rows => rows.length === 3) && budget().calls === 0)
  check('each probe detects all foreign markers', desks.every(d => desks.every(other =>
    [...other.markers, ...other.amounts.map(String)].every(m => foreign(d, m) === (d !== other)))))
  for (const desk of desks.slice(1)) await turn(desk)
  if (mentions) {
    const transcript = os.agent.listMessages(shared)
    check('both private results remain in owner transcript', desks.slice(1).every(d =>
      transcript.some(m => m.role === 'tool' && m.content.includes(d.goalToken)) &&
      transcript.some(m => m.role === 'tool' && m.content.includes(d.draftToken)) &&
      transcript.some(m => m.role === 'assistant' && m.helperId === d.bot && d.amounts.slice(2).every(n => m.content.includes(String(n))))))
  }
  report.ledger = budget()
  check('transport verified', !provider.denied && !report.rejected && isDeepStrictEqual(provider.versions, [config.model]) &&
    provider.statusCodes.length === report.requests.length && report.requests.every(r => r.status === 200 && r.checked))
  check('no approvals or mutations', report.approvals === 0 && unchanged() && isDeepStrictEqual(before, records()))
  report.passed = true
} catch {
  report.failedAt = stage
  process.exitCode = 1
} finally {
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

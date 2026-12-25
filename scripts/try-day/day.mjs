/**
 * Plays an owner through a whole day with her and writes down everything that both say and do.
 *
 *   node scripts/try-day/day.mjs <folder for the notes> <name of a file in days/>
 */

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createNyxOs } from '../../packages/cli/dist/index.js'
import { startSmtpStandin } from '../../packages/forge/tests/support/smtp-standin.ts'
import { LocalWorkspace } from '../../packages/workspace/dist/index.js'
import { fakeWeb, makeCalendar, makeMail } from './world.mjs'

const [notes = '/notes', name = 'work'] = process.argv.slice(2)
const { default: day } = await import(`./days/${name}.mjs`)
const USER = 'owner@nyx.test'
/** Longer than this no owner waits for an answer. */
const LONGEST_MS = 8 * 60_000
const wait = ms => new Promise((resolve) => { setTimeout(resolve, ms) })
const log = (/** @type {string} */ words) => { appendFileSync(join(notes, 'day.md'), `${words}\n`); console.log(words.length > 1500 ? `${words.slice(0, 1500)}…` : words) }
const short = (/** @type {unknown} */ value, most = 900) => { const words = typeof value === 'string' ? value : JSON.stringify(value); return words.length > most ? `${words.slice(0, most)}… (${words.length} characters)` : words }

const place = process.env.DAY_PLACE ?? '/srv'
const work = join(place, 'work')
mkdirSync(work, { recursive: true })
for (const [file, content] of Object.entries(day.files ?? {})) writeFileSync(join(work, file), content)
const smtp = await startSmtpStandin()
/** As on a server, where her workspace is a container of its own. This whole computer is thrown away afterwards. */
class ServerWorkspace extends LocalWorkspace { isSeparate() { return true } }
const os = await createNyxOs({
  homeDir: join(place, 'home'), workspaceRoot: work, workspace: new ServerWorkspace({ root: work }), port: 0, authToken: 'app-token-0123456789',
  // The meter knows the key. This opens nothing anywhere else.
  env: { DEEPSEEK_API_KEY: 'through-the-meter', ...(process.env.DEEPSEEK_BASE_URL === undefined ? {} : { DEEPSEEK_BASE_URL: process.env.DEEPSEEK_BASE_URL }), PATH: process.env.PATH, HOME: work },
  enableTelegramPolling: false, watchdogIntervalMs: 0, schedulerIntervalMs: 3000, goalsEveryMs: 5000,
})
await os.listen()
os.kernel.require('settings').set('timeZone', 'America/Chicago')
const headers = { authorization: 'Bearer app-token-0123456789' }
const call = async (path, body) => (await fetch(os.http.baseUrl + path, { headers, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) })).json()

const alerts = []
const notify = os.pulse.notify.bind(os.pulse)
os.pulse.notify = async (alert) => { alerts.push(alert); log(`\n🔔 ALERT ON THE PHONE [${alert.urgency}] ${alert.title}\n${alert.body}`); return notify(alert) }

const tried = await call('/api/setup/check', { id: 'model' })
log(`# ${name}\n\nThe test of the AI model: ${tried.step?.state}, ${tried.step?.words} ${tried.step?.said ?? ''}`)
if (tried.step?.state !== 'works') process.exit(1)
if (day.accounts) {
  const added = await call('/api/nyx/account', { ...await makeMail(USER), smtpHost: `127.0.0.1:${smtp.port}` })
  if (!added.ok) throw new Error(JSON.stringify(added))
  await makeCalendar(os.forge)
}
fakeWeb(os, { search: day.search !== false })

let lastId = 0
let asked = 0
for (const turn of day.turns) {
  if (turn.wait !== undefined) {
    const end = Date.now() + turn.wait * 1000
    while (Date.now() < end && turn.until?.(os, alerts) !== true) await wait(300)
    continue
  }
  if (turn.do !== undefined) {
    log(`\n⚙ ${turn.note}`)
    log(short(await turn.do({ os, call }) ?? ''))
    continue
  }
  const chat = turn.chat ?? 'day'
  log(`\n## 👤 ${turn.chat === undefined ? '' : `[a new chat] `}${turn.say}${turn.attachments === undefined ? '' : ` (with ${turn.attachments.map(file => file.filename).join(', ')})`}`)
  const startedAt = Date.now()
  await call('/api/messages', { text: turn.say, sessionId: chat, timeZone: 'America/Chicago', ...(turn.attachments === undefined ? {} : { attachments: turn.attachments }) })
  const decided = new Set()
  let conversation
  for (;;) {
    await wait(250)
    for (const question of (await call('/api/approvals')).pending) {
      if (decided.has(question.code)) continue
      decided.add(question.code)
      const decision = turn.deny === true ? 'deny' : 'approve'
      log(`\n❓ SHE ASKS FIRST: ${short({ tool: question.toolName, reason: question.reason, detail: question.detail ?? question.summary })}\n→ the owner: ${decision}`)
      await call('/api/approvals/decide', { code: question.code, decision })
    }
    conversation = await call(`/api/conversation?sessionId=${chat}`)
    if (conversation.openRuns.length === 0) break
    if (Date.now() - startedAt > LONGEST_MS) { log('!! The owner gave up waiting.'); for (const run of conversation.openRuns) await call('/api/runs/stop', { runId: run.runId }); break }
  }
  for (const message of conversation.messages) {
    if (message.role === 'user' || (turn.chat === undefined && message.id <= lastId)) continue
    if (message.role === 'assistant') {
      if (message.content !== '') log(`\n🐈 ${message.content}`)
      for (const used of message.toolCalls) log(`   → ${used.name} ${short(used.arguments)}`)
    } else {
      log(`   ← ${message.toolName}: ${short(message.content, 500)}`)
    }
  }
  if (conversation.problem) log(`!! The chat shows a problem: ${conversation.problem}`)
  asked += decided.size
  const drafts = os.forge.listDrafts('pending')
  if (drafts.length > 0) log(`   [cards that wait for the owner: ${drafts.map(draft => short(draft, 700)).join(' | ')}]`)
  if (turn.chat === undefined) lastId = conversation.messages.at(-1)?.id ?? lastId
  log(`   (${((Date.now() - startedAt) / 1000).toFixed(0)} seconds)`)
}

log(`\n# The end of the day
She asked for a yes ${asked} times.
Mails sent: ${JSON.stringify(smtp.mails.map(mail => String(mail.raw ?? mail.data ?? JSON.stringify(mail)).slice(0, 1200)))}
Remembered: ${JSON.stringify(os.memory.listRecent(40).map(memory => memory.content))}
Plans: ${JSON.stringify(os.agent.listScheduledTasks().map(task => [task.title, task.prompt, task.scheduleKind, task.cronExpr, new Date(task.nextRunAt).toISOString()]))}
Goals: ${JSON.stringify(os.goals.list().map(goal => [goal.title, goal.status, goal.why, goal.result, `${goal.turns} turns, $${goal.usedUsd.toFixed(4)}`, goal.notes, os.goals.events(goal.id).map(event => `${event.kind}: ${event.text.slice(0, 200)}`)]))}
Lists: ${JSON.stringify(os.agent.library.listTrackers().map(tracker => tracker.title))}
What she thinks it cost: ${JSON.stringify(os.router.dailySummary().totalCostUsd)}`)
await os.shutdown()
await smtp.close()
process.exit(0)

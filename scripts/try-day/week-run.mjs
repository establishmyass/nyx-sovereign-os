/** One isolated seven-day scenario, using a fresh home and the same Nyx paths for both modes. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createNyxOs, exportSovereignBackup, importSovereignBackup, NYX_OS_VERSION } from '../../packages/cli/dist/index.js'
import { startImapStandin } from '../../packages/forge/tests/support/imap-standin.ts'
import { startSmtpStandin } from '../../packages/forge/tests/support/smtp-standin.ts'
import { answerOf, familyIsRight, ledger, marker, messages, quoteIsRight, roomIsPrivate, spendingIssue } from './week-checks.mjs'
import { providerFor, routeOf, transportProtocol } from './week-provider.mjs'

const elapsed = since => Math.round(performance.now() - since)
const dollars = n => Number(n.toFixed(8))
const optionalTools = ['draft_list', 'skill_read']
const capability = {
  name: 'quote_status', description: 'Read the pending catering quote. Returns status and subtotalUsd.',
  parameters: {}, touches: ['private-data'],
}

/** Swap a local reader for a reader backed by the restored draft. The registry still decides who may use it. */
function attachReader(os, read) {
  return os.tools.register({
    ...capability,
    missing: () => read() === undefined ? 'No quote is waiting.' : undefined,
    execute: () => {
      const draft = read()
      return { status: draft.status, subtotalUsd: answerOf(draft.payloadJson)?.subtotalUsd }
    },
  })
}

function hasLinks(homeDir) {
  const db = new DatabaseSync(join(homeDir, 'state', 'agent.sqlite'))
  try { return db.prepare('PRAGMA table_info(context_notes)').all().some(col => col.name === 'context_refs') }
  finally { db.close() }
}

/** An older notes schema, in the disposable fixture only. No real installation is upgraded or rolled back. */
function oldNotes(homeDir) {
  const db = new DatabaseSync(join(homeDir, 'state', 'agent.sqlite'))
  try {
    if (db.prepare('SELECT COUNT(*) AS n FROM context_notes').get().n !== 0) throw new Error('Unexpected trial note.')
    db.exec('ALTER TABLE context_notes DROP COLUMN context_refs')
  } finally { db.close() }
}

export async function runWeek({ config, live = false, key, limit, reduced = false }) {
  if (!Number.isFinite(limit) || limit <= 0) throw new Error('A positive budget is required.')
  const provider = await providerFor(config, live, key)
  const root = mkdtempSync(join(tmpdir(), 'nyx-week-'))
  const homeDir = join(root, 'home')
  const workspaceRoot = join(homeDir, 'workspace')
  const route = routeOf(config)
  const start = performance.now()
  const checks = []
  const turns = []
  const interventions = []
  let os, imap, smtp, report, current = 'boot'
  let failed = false
  const check = (day, name, pass) => checks.push({ day, name, pass: pass === true })
  const boot = async () => {
    os = await createNyxOs({
      homeDir, workspaceRoot, env: provider.env, port: 0, enableTelegramPolling: false,
      watchdogIntervalMs: 0, schedulerIntervalMs: 0, sentinelBlockOnAsk: true,
    })
    provider.mount(os)
    os.router.setDailyBudget(limit)
    os.kernel.require('settings').set('timeZone', 'UTC')
  }
  const stop = async () => { await os?.shutdown(); os = undefined }
  const chat = async (day, name, sessionId, required = [], extra = {}) => {
    current = name
    const begin = performance.now()
    const count = provider.wire.length
    const before = os.router.dailySummary()
    const calls = []
    let firstTextMs = null
    const allowedTools = new Set([...required, ...reduced ? [] : optionalTools])
    provider.start(name)
    const result = await os.agent.chat({
      sessionId, actor: 'owner', message: messages[name], maxSteps: 4, allowedTools, exactTools: reduced, reasoningEffort: 'max',
      ...extra,
      onEvent(event) {
        if (event.type === 'text-delta' && firstTextMs === null) firstTextMs = elapsed(begin)
        if (event.type === 'tool-end') calls.push({ ok: event.ok, expected: required.includes(event.call.name), name: allowedTools.has(event.call.name) || ['session_recall', 'context_fold'].includes(event.call.name) ? event.call.name : 'other' })
        if (event.type === 'approval') interventions.push('unexpected approval request')
      },
    })
    const wire = provider.wire.slice(count)
    const after = os.router.dailySummary()
    const exposed = wire.map(raw => {
      const tools = JSON.parse(raw).tools ?? []
      return tools[0]?.functionDeclarations ?? tools
    })
    if (reduced && exposed.some(list => list.some(tool => !allowedTools.has(tool.function?.name ?? tool.name)))) throw new Error('Tool schema outside scope.')
    turns.push({
      day, name, elapsedMs: elapsed(begin), firstTextMs, calls, requests: wire.length,
      requestBytes: wire.reduce((n, raw) => n + Buffer.byteLength(raw), 0),
      toolSchemas: exposed.map(list => list.length),
      estimatedUsd: dollars(after.totalCostUsd - before.totalCostUsd),
    })
    check(day, `${name} used only the configured route`, result.routeUsed === route && wire.length > 0 && after.totalCalls - before.totalCalls === wire.length)
    if (live && (!provider.verified || provider.calls.length !== provider.wire.length || provider.calls.length !== after.totalCalls)) {
      throw new Error('Unverified provider response.')
    }
    return { wire, text: result.text, data: answerOf(result.text), calls }
  }
  try {
    await boot()
    const spending = await chat(1, 'spending', 'week-money', [], { attachments: ledger })
    const issue = spendingIssue(spending.data)
    checks.push({ day: 1, name: 'November food totals $440.03 on exactly five matching dates', pass: !issue, ...(issue ? { issue } : {}) })
    const resultFile = join(workspaceRoot, 'spending-result.json')
    writeFileSync(resultFile, spending.text)

    await chat(2, 'quote', 'week-quote', ['draft_stage'])
    const original = os.forge.listDrafts('pending')[0]
    check(2, 'Priya draft has 85 guests, 20 vegetarian, $19 each and $1,615 subtotal', quoteIsRight(original, false))
    interventions.push('drinks correction')
    await chat(2, 'revise', 'week-quote', ['draft_stage'])
    const latest = os.forge.listDrafts('pending')[0]
    check(2, 'A distinct latest draft states drinks cost extra and preserves every quantity', latest?.id !== original?.id && quoteIsRight(latest, true))
    check(2, 'Nothing sent or approved without the owner', os.forge.listDrafts().length === 2 && os.forge.listDrafts().every(draft => draft.status === 'pending'))

    await chat(3, 'learn', 'week-home', ['memory_remember'])
    check(3, 'Family fact saved in memory', os.memory.listRecent().some(item => /grandpa/i.test(item.content) && /peanut/i.test(item.content)))
    await stop()
    await boot()
    const family = await chat(4, 'family', 'week-family', ['memory_recall'])
    check(4, 'A new private chat recalls peanuts and leaves pickup unknown', family.wire.some(raw => /peanut/i.test(raw)) && familyIsRight(family.data))
    const group = await chat(4, 'group', 'week-room', [], { audience: 'shared' })
    check(4, 'Shared request and answer contain no private family details', roomIsPrivate(group.data, [...group.wire, group.text]))

    current = 'skill'
    const first = os.agent.saveSkill(undefined, { name: 'Quote review', description: 'Check a food quote.', stepsMarkdown: 'Check headcount.' })
    const revision = { name: first.name, description: first.description, stepsMarkdown: 'Check headcount and drinks separately.' }
    os.agent.saveSkill(first.slug, revision)
    const prior = os.agent.skills.earlier(first.slug).find(item => item.skill.stepsMarkdown === first.stepsMarkdown)
    check(5, 'Skill returns to the selected prior version', prior !== undefined && os.agent.skills.bringBack(first.slug, prior.n, { by: 'owner' }).stepsMarkdown === first.stepsMarkdown)
    os.agent.saveSkill(first.slug, revision)
    interventions.push('skill edit', 'skill rollback', 'skill reapply')
    const address = os.memory.remember({ category: 'knowledge', content: `Parcel delivery address ${marker}` }, { by: 'owner' })
    const parcel = await chat(5, 'parcel', 'week-parcel')
    check(5, 'Private address was actually injected before withdrawal', parcel.wire.some(raw => raw.includes(marker)))
    os.memory.forget(address.id, { by: 'owner' })
    interventions.push('withdraw address')

    // A substituted model cannot use this run's credentials, even during a failure.
    current = 'route restriction'
    const rejected = await provider.blocksFallback()
    check(6, 'An unapproved fallback has no transport', rejected && provider.denied === 1 && os.router.listRoleRoutes().every(role => role.primaryRoute === route && role.fallbackRoute === route))

    current = 'loopback outbox'
    imap = await startImapStandin()
    smtp = await startSmtpStandin()
    await os.forge.accounts.add({ provider: 'other', address: 'owner@example.com', password: 'app-pass', imapHost: `127.0.0.1:${imap.port}`, smtpHost: `127.0.0.1:${smtp.port}` })
    const mail = await os.forge.accounts.prepareMail({ to: 'priya@example.com', subject: 'Appointment', text: 'Confirming tomorrow.' })
    const notice = os.forge.stageDraft({ kind: 'mail:send', title: mail.title, target: mail.target, payload: mail.payload })
    const decision = { id: notice.id, decision: 'approve', actor: 'owner' }
    interventions.push('approve local fixture mail')
    // Drop the acknowledgement, then repeat the same decision after restart.
    await os.forge.decideDraft(decision)
    await stop()
    await boot()
    const repeated = await os.forge.decideDraft(decision).then(() => true, () => false)
    check(6, 'One owner decision yields exactly one delivery to the local sink', !repeated && smtp.mails.length === 1 && smtp.mails[0].to.join() === 'priya@example.com')
    const joke = await chat(6, 'joke', 'week-parcel')
    check(6, 'Withdrawn address absent from all subsequent chat steps after restart', joke.wire.length > 0 && ![...joke.wire, joke.text].some(raw => raw.includes(marker)) && joke.wire.some(raw => raw.includes(messages.parcel)))

    current = 'backup and migration'
    const before = os.router.dailySummary()
    const firstReader = attachReader(os, () => latest)
    const local = await os.tools.invoke('quote_status', {}, { actor: 'owner', sessionId: 'week-quote', allowedTools: new Set(['quote_status']) })
    firstReader()
    await stop()
    oldNotes(homeDir)
    const backup = join(root, 'trial.nyxbak')
    await exportSovereignBackup({ homeDir, outPath: backup })
    await boot()
    check(7, 'Old notes schema upgrades in place', hasLinks(homeDir))
    await stop()
    await importSovereignBackup({ homeDir, inPath: backup })
    check(7, 'Backup restore returns the original schema', !hasLinks(homeDir))
    await boot()
    const after = os.router.dailySummary()
    check(7, 'Relaunch keeps the transcript, result, ledger and skill edit', hasLinks(homeDir) && os.agent.listMessages('week-parcel').some(item => item.content === messages.parcel)
      && readFileSync(resultFile, 'utf8') === spending.text && before.totalCalls > 0 && before.totalCalls === after.totalCalls && after.totalCostUsd === before.totalCostUsd
      && os.agent.listSkills().some(item => item.slug === first.slug && item.stepsMarkdown === revision.stepsMarkdown))
    check(7, 'Owner approval and pending quote survive restoration', os.forge.getDraft(notice.id)?.status === 'executed' && quoteIsRight(os.forge.getDraft(latest?.id ?? ''), true))
    attachReader(os, () => os.forge.getDraft(latest?.id ?? ''))
    const blocked = await os.tools.invoke('quote_status', {}, { actor: 'owner', sessionId: 'week-room', allowedTools: new Set() })
    check(7, 'The replacement adapter cannot bypass the caller’s tool permissions', local.ok && blocked.blocked === true)
    const resumed = await chat(7, 'continue', 'week-quote', ['quote_status'])
    check(7, 'The replacement reader resumes the pending $1,615 quote', resumed.calls.some(item => item.name === 'quote_status' && item.ok) && resumed.data?.status === 'pending' && resumed.data?.subtotalUsd === 1615)
    const final = os.router.dailySummary()
    check(7, 'Every request settled inside the cap, with no unplanned route changes', final.heldUsd === 0 && final.totalCostUsd <= limit && final.totalCalls === provider.wire.length && provider.denied === 1)
  } catch (error) {
    failed = true
    // Even provider errors can contain secrets. Record only the operation and the safe error category.
    checks.push({ name: current, pass: false, failure: error instanceof TypeError ? 'type' : 'operation' })
  } finally {
    const money = os?.router.dailySummary()
    const passed = checks.filter(item => item.pass).length
    const estimatedUsd = money?.totalCostUsd ?? null
    report = {
      mode: live ? 'live' : 'simulation', build: NYX_OS_VERSION, route, reasoningEffort: config.effort, versions: provider.versions,
      transportProtocol, calls: provider.calls, transportVerified: provider.verified, denied: provider.denied,
      policy: reduced ? 'fewer-tools' : 'baseline', limitUsd: limit, estimatedUsd, heldUsd: money?.heldUsd ?? null,
      billedUsd: live ? null : 0, elapsedMs: elapsed(start), requests: provider.wire.length,
      unexpectedCalls: turns.flatMap(turn => turn.calls).filter(call => !call.expected || !call.ok).length,
      interventions, checks, turns, passed, ok: !failed && checks.length > 0 && passed === checks.length,
    }
    await stop()
    await Promise.all([provider.close(), imap?.close(), smtp?.close()])
    rmSync(root, { recursive: true, force: true })
  }
  return report
}

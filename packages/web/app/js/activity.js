/** The Activity screen: what waits for the owner, what she is doing, and what is planned. */

import { OfflineError, act, call, load } from './api.js'
import { placeOf } from './chat.js'
import { ask, h, icon, iconButton, toast, when } from './dom.js'
import * as live from './live.js'
import { questionCard } from './questions.js'

/** @type {Record<string, [string, string]>} status, dot */
const RUNS = {
  queued: ['Waiting for its turn', ''],
  running: ['Working', 'busy'],
  waiting: ['Waiting for your answer', 'busy'],
  done: ['Done', 'good'],
  failed: ['Didn\'t work', 'bad'],
  stopped: ['Stopped', ''],
  interrupted: ['Cut off by a restart', 'bad'],
}
const DRAFTS = /** @type {Record<string, string>} */ ({ email: 'Email', message: 'Message', post: 'Post', payment: 'Payment', checkout: 'Order', calendar: 'Calendar' })

const problem = (/** @type {unknown} */ error) => toast(error instanceof Error ? error.message : String(error))

/** @param {any} schedule */
function describeSchedule(schedule) {
  const next = `Next: ${when(schedule.nextRunAt)}`
  if (schedule.scheduleKind === 'once') return `Once, ${when(schedule.nextRunAt)}`
  if (schedule.scheduleKind === 'interval') {
    const minutes = Math.round(schedule.intervalMs / 60_000)
    return `Every ${minutes % 1440 === 0 ? `${minutes / 1440} days` : minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} minutes`}. ${next}`.replace(/\b1 days/, 'day').replace(/\b1 hours/, 'hour')
  }
  const [minute, hour, day, month, week] = (schedule.cronExpr ?? '').split(/\s+/)
  if (/^\d+$/.test(minute) && /^\d+$/.test(hour) && day === '*' && month === '*') {
    const time = new Date(2000, 0, 1, Number(hour), Number(minute)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    if (week === '*') return `Every day at ${time}. ${next}`
    if (week === '1-5') return `Every weekday at ${time}. ${next}`
  }
  return `Repeats. ${next}`
}

/** @param {string} title What her own jobs are about, without the words that start them. */
function runTitle(title) {
  const step = /^Execute mission step (\d+) of \d+ for "(.+?)"/.exec(title)
  if (step !== null) return `${step[2]}, step ${step[1]}`
  return title.replace(/^\[Scheduled Task[^\]]*\] (?:You planned this with the owner for .*?: )?/, '').replace(/\s*Do it now\.[\s\S]*$/, '') || 'A task'
}

export function activityScreen() {
  let closed = false
  /** @type {any} */
  let data
  let showAll = false
  const body = h('div.page', {}, h('header', {}, h('h1', {}, 'Activity')))
  const el = h('div.scroll', {}, body)

  /** @param {unknown} title @param {unknown[]} rows @param {string} [about] */
  const group = (title, rows, about) => rows.length === 0 ? '' : h('section', {}, h('h2', {}, title), about ? h('p.about', {}, about) : '', h('div.card', {}, rows))

  /** @param {any} run */
  const runRow = (run) => {
    const [label = run.status, dot = ''] = RUNS[run.status] ?? []
    const isOpen = ['queued', 'running', 'waiting'].includes(run.status)
    const place = placeOf(run.sessionId)
    return h('div.item', {},
      h(`span.dotted${dot === '' ? '' : `.${dot}`}`),
      h('a.main', { href: `/?chat=${encodeURIComponent(run.sessionId)}`, data: { nav: '1' } }, h('b.short', {}, runTitle(run.title)),
        h('small', {}, [label, place === '' ? '' : `from ${place}`, when(run.updatedAt), run.toolCalls > 0 ? `${run.toolCalls} ${run.toolCalls === 1 ? 'step' : 'steps'}` : ''].filter(Boolean).join(' · '))),
      isOpen ? iconButton('stop', 'Stop this', async () => { try { await call('/api/runs/stop', { runId: run.id }); await refresh() } catch (error) { problem(error) } }) : icon('arrow'))
  }

  /** @param {any} draft */
  const draftCard = (draft) => {
    /** @type {any} */
    let payload = {}
    try { payload = JSON.parse(draft.payloadJson) } catch { /* Shown as it is. */ }
    const lines = Object.entries(payload).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join('\n')
    const decide = async (/** @type {string} */ decision) => {
      for (const button of card.querySelectorAll('button')) button.disabled = true
      try {
        const { result } = await act('draft.decide', { id: draft.id, decision })
        if (result?.status === 'failed') toast('It was approved, but it didn\'t work.')
        await refresh()
      } catch (error) {
        for (const button of card.querySelectorAll('button')) button.disabled = false
        problem(error)
      }
    }
    const card = h('div.question', {},
      h('h3', {}, draft.title),
      h('small', {}, `${DRAFTS[draft.kind] ?? draft.kind}${draft.target ? ` to ${draft.target}` : ''}`),
      h('pre', { tabindex: 0 }, lines || draft.payloadJson),
      h('div.buttons', {}, h('button.primary', { type: 'button', onclick: () => decide('approve') }, 'Approve'), h('button', { type: 'button', onclick: () => decide('reject') }, 'Reject')))
    return card
  }

  function show() {
    const open = data.runs.filter((/** @type {any} */ run) => ['queued', 'running', 'waiting'].includes(run.status))
    const past = data.runs.filter((/** @type {any} */ run) => !open.includes(run))
    const recent = showAll ? past : past.slice(0, 8)
    const waiting = [...data.approvals.map(questionCard), ...data.drafts.map(draftCard)]
    const { todayUsd, limitUsd } = data.spend
    const sections = [
      h('section', {}, h('h2', {}, 'Waiting for you'), waiting.length > 0 ? waiting : h('div.card', {}, h('p.none', {}, 'Nothing needs you right now.'))),
      group('Working on', open.map(runRow)),
      group('Projects', data.missions.map((/** @type {any} */ mission) => {
        const answer = async () => {
          if (await ask({ title: mission.title, about: mission.blockerReason, fields: [h('textarea', { name: 'answer', rows: 3, maxlength: 4000, 'aria-label': 'Your answer', placeholder: 'Your answer, or leave it empty to let her try again' })], action: 'Go on', submit: form => call('/api/activity/mission', { id: mission.id, answer: form.get('answer') }) })) await refresh()
        }
        const drop = async () => {
          if (await ask({ title: 'Give this project up?', about: `"${mission.title}" stops. What is done already stays.`, action: 'Give up', danger: true, submit: () => call('/api/activity/mission', { id: mission.id, drop: true }) })) await refresh()
        }
        const finished = mission.steps.filter((/** @type {any} */ step) => step.status === 'verified').length
        return h('details', { open: mission.status === 'blocked' }, h('summary.item', {}, h(`span.dotted.${mission.status === 'active' ? 'busy' : 'bad'}`),
          h('span.main', {}, h('b', {}, mission.title), h('small', {}, mission.blockerReason || `${finished} of ${mission.steps.length} steps done`)), icon('arrow')),
        mission.steps.map((/** @type {any} */ step) => h('div.item', {}, h(`span.dotted${step.status === 'verified' ? '.good' : step.status === 'blocked' ? '.bad' : step.status === 'in_progress' ? '.busy' : ''}`), h('span.main', {}, step.title, step.evidence ? h('small', {}, step.evidence) : ''))),
        h('div.item', {}, mission.status === 'blocked' ? h('button.small.primary', { type: 'button', onclick: answer }, 'Answer') : '', h('button.small', { type: 'button', onclick: drop }, 'Give up')))
      })),
      group('Planned', data.schedules.map((/** @type {any} */ schedule) => h('div.item', {}, h('div.main', {}, h('b', {}, schedule.prompt), h('small', {}, describeSchedule(schedule))),
        iconButton('trash', 'Cancel this plan', async () => { try { await call('/api/activity/cancel-schedule', { id: schedule.id }); await refresh() } catch (error) { problem(error) } })))),
      group('Promised', data.commitments.map((/** @type {any} */ item) => h('div.item', {}, h('div.main', {}, h('b', {}, item.title), h('small', {}, [item.dueAt ? `Due ${when(item.dueAt)}` : '', item.note].filter(Boolean).join(' · '))),
        iconButton('check', 'Mark as done', async () => { try { await call('/api/activity/finish-commitment', { id: item.id }); await refresh() } catch (error) { problem(error) } })))),
      group('Recently', [...recent.map(runRow), past.length > recent.length ? h('div.item', {}, h('button.plain', { type: 'button', onclick: () => { showAll = true; show() } }, 'Show more')) : ''].filter(Boolean)),
      h('section', {}, h('h2', {}, 'Spent on AI today'), h('div.card', {}, h('div.item', {}, h('div.main', {}, h('b', {}, `$${todayUsd.toFixed(todayUsd < 0.1 ? 4 : 2)}`), h('small', {}, limitUsd > 0 ? `She stops at $${limitUsd.toFixed(2)} a day.` : 'There is no daily limit.'))))),
    ]
    const scroll = el.scrollTop
    body.replaceChildren(body.firstElementChild, ...sections.filter(Boolean))
    el.scrollTop = scroll
  }

  async function refresh() {
    try {
      await load('/api/activity', (next) => { if (!closed) { data = next; show() } })
    } catch (error) {
      if (closed) return
      if (data === undefined) body.append(h('p.none', {}, error instanceof OfflineError ? 'Activity needs a connection the first time.' : String(error)))
      else problem(error)
    }
  }
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const soon = () => { clearTimeout(timer); timer = setTimeout(refresh, 250) }
  const offs = ['agent:run', 'sentinel:approval-requested', 'sentinel:approval-resolved', 'forge:draft-staged'].map(name => live.on(name, soon))
  offs.push(live.on('online', soon))
  void refresh()
  return { el, close() { closed = true; clearTimeout(timer); for (const off of offs) off() } }
}

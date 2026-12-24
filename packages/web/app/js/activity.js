/** What waits for the owner, what she is doing, and what she did, day by day. */

import { OfflineError, call, load } from './api.js'
import { placeOf, plain } from './chats.js'
import { draftCard } from './drafts.js'
import { ask, h, icon, iconButton, say, when } from './dom.js'
import { locale, t } from './i18n.js'
import * as live from './live.js'
import { group, nothing, row } from './parts.js'
import { questionCard } from './questions.js'
import { planOf } from './turn.js'

/** @type {Record<string, [string, any, string]>} what it says, its icon, its tone */
const RUNS = {
  queued: ['Waiting for its turn', 'clock', ''],
  running: ['Working', 'spark', 'busy'],
  waiting: ['Waiting for your answer', 'alert', 'busy'],
  done: ['Done', 'check', ''],
  failed: ['Didn\'t work', 'alert', 'bad'],
  stopped: ['Stopped', 'stop', ''],
  interrupted: ['Cut off by a restart', 'alert', 'bad'],
}
const OPEN = ['queued', 'running', 'waiting']

/** @param {string} title What her own jobs are about, without the words that start them. */
function runTitle(title) {
  const step = /^Execute mission step (\d+) of \d+ for "(.+?)"/.exec(title)
  if (step !== null) return `${step[2]}, ${t(`step ${step[1]}`)}`
  return (planOf(title) ?? title) || 'A task'
}

/** @param {number} at */
export function dayName(at) {
  const day = new Date(at).toDateString()
  const yesterday = new Date()
  yesterday.setDate(yesterday.getDate() - 1)
  if (day === new Date().toDateString()) return 'Today'
  if (day === yesterday.toDateString()) return 'Yesterday'
  return new Date(at).toLocaleDateString(locale(), { weekday: 'long', month: 'long', day: 'numeric' })
}

export function activitySide() {
  let closed = false
  /** @type {any} */
  let data
  /** How many days stand open. The owner's own choice stays when something new comes. @type {Map<string, boolean>} */
  const opened = new Map()
  const el = h('div.stack')

  /** @param {any} run */
  const runRow = (run) => {
    const [label = run.status, image = 'check', tone = ''] = RUNS[run.status] ?? []
    const isOpen = OPEN.includes(run.status)
    const place = placeOf(run.sessionId)
    const isPlan = planOf(run.title) !== undefined
    const asked = runTitle(run.title)
    // The start of her answer says what came out. One that only leads up to a list needs the list too.
    const said = run.outcome ?? ''
    const start = said.split(/\n\s*\n/)[0]
    const outcome = plain(/:\W*$/.test(start) ? said : start).replace(/:$/, '')
    const about = [outcome === '' || isPlan ? '' : asked, run.status === 'done' ? '' : t(label), place === '' ? '' : t(`from ${place}`), isPlan ? outcome === '' ? t('Planned') : asked : '', run.toolCalls > 0 ? t(`${run.toolCalls} ${run.toolCalls === 1 ? 'step' : 'steps'}`) : ''].filter(Boolean).join(' · ')
    const link = h('a.row.run', { href: `/?chat=${encodeURIComponent(run.sessionId)}`, data: { nav: '1' } },
      h(`span.mark${tone === '' ? '' : `.${tone}`}`, {}, icon(isPlan && run.status === 'done' ? 'clock' : image)),
      h('span.main', {}, h('b.short', { dir: 'auto' }, outcome || asked), about === '' ? '' : h('small.one-line', { dir: 'auto' }, about)),
      h('span.value', {}, new Date(run.updatedAt).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' })))
    return isOpen ? h('div.with-end', {}, link, iconButton('stop', 'Stop this', async () => { try { await call('/api/runs/stop', { runId: run.id }); await refresh() } catch (error) { say(error) } })) : link
  }

  /** @param {any} mission */
  const project = (mission) => {
    const answer = async () => {
      if (await ask({ title: mission.title, about: mission.blockerReason, fields: [h('textarea', { name: 'answer', rows: 3, maxlength: 4000, 'aria-label': 'Your answer', placeholder: 'Your answer, or leave it empty to let her try again' })], action: 'Go on', submit: form => call('/api/activity/mission', { id: mission.id, answer: form.get('answer') }) })) await refresh()
    }
    const drop = async () => {
      if (await ask({ title: 'Give this project up?', about: `"${mission.title}" stops. What is done already stays.`, action: 'Give up', danger: true, submit: () => call('/api/activity/mission', { id: mission.id, drop: true }) })) await refresh()
    }
    const finished = mission.steps.filter((/** @type {any} */ step) => step.status === 'verified').length
    return h('details.fold', { open: mission.status === 'blocked' },
      h('summary.row', {}, h(`span.mark.${mission.status === 'active' ? 'busy' : 'bad'}`, {}, icon(mission.status === 'active' ? 'spark' : 'alert')),
        h('span.main', {}, h('b', {}, mission.title), h('small', {}, mission.blockerReason || `${finished} of ${mission.steps.length} steps done`)), icon('arrow')),
      mission.steps.map((/** @type {any} */ step) => h('div.row.sub', {}, h(`span.dotted${step.status === 'verified' ? '.good' : step.status === 'blocked' ? '.bad' : step.status === 'in_progress' ? '.busy' : ''}`), h('span.main', {}, h('b', {}, step.title), step.evidence ? h('small', {}, step.evidence) : ''))),
      h('div.row.sub', {}, mission.status === 'blocked' ? h('button.small.primary', { type: 'button', onclick: answer }, 'Answer') : '', h('button.small', { type: 'button', onclick: drop }, 'Give up')))
  }

  function show() {
    const open = data.runs.filter((/** @type {any} */ run) => OPEN.includes(run.status))
    /** @type {Map<string, any[]>} */
    const days = new Map()
    for (const run of data.runs) {
      if (open.includes(run)) continue
      const day = new Date(run.updatedAt).toDateString()
      days.set(day, [...days.get(day) ?? [], run])
    }
    const waiting = [...data.approvals.map(questionCard), ...data.drafts.map((/** @type {any} */ draft) => draftCard(draft, refresh))]
    const { todayUsd, limitUsd } = data.spend
    const spent = `$${todayUsd.toFixed(todayUsd > 0 && todayUsd < 0.1 ? 4 : 2)}`
    el.replaceChildren(...[
      waiting.length === 0 ? '' : h('section.group.asks', {}, h('div.label', {}, h('h2', {}, 'Waiting for you')), waiting),
      open.length === 0 ? '' : group('Working on', open.map(runRow)),
      data.missions.length === 0 ? '' : group('Projects', data.missions.map(project)),
      data.commitments.length === 0 ? '' : group('Promised', data.commitments.map((/** @type {any} */ item) => row({
        title: item.title, sub: [item.dueAt ? t(`Due ${when(item.dueAt)}`) : '', item.note].filter(Boolean).join(' · '),
        end: iconButton('check', 'Mark as done', async () => { try { await call('/api/activity/finish-commitment', { id: item.id }); await refresh() } catch (error) { say(error) } }),
      }))),
      ...[...days].map(([day, runs], i) => h('details.day', { open: opened.get(day) ?? i < 2, ontoggle: (/** @type {any} */ event) => { opened.set(day, event.target.open) } },
        h('summary', {}, h('h2', {}, dayName(runs[0].updatedAt)), icon('arrow')), h('div.card', {}, runs.map(runRow)))),
      days.size === 0 && open.length === 0 && waiting.length === 0 ? h('div.card', {}, nothing('Nothing yet. What she does for you shows up here, day by day.')) : '',
      h('p.note.center', {}, limitUsd > 0 ? `${spent} spent on AI today. She stops at $${limitUsd.toFixed(2)}.` : `${spent} spent on AI today.`),
    ].filter(Boolean))
  }

  async function refresh() {
    try {
      await load('/api/activity', (next) => { if (!closed) { data = next; show() } })
    } catch (error) {
      if (closed) return
      if (data === undefined) el.replaceChildren(nothing(error instanceof OfflineError ? 'Activity needs a connection the first time.' : String(error)))
      else say(error)
    }
  }
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const soon = () => { clearTimeout(timer); timer = setTimeout(refresh, 250) }
  const offs = ['agent:run', 'sentinel:approval-requested', 'sentinel:approval-resolved', 'forge:draft-staged', 'forge:draft-decided', 'online'].map(name => live.on(name, soon))
  void refresh()
  return { el, close() { closed = true; clearTimeout(timer); for (const off of offs) off() } }
}

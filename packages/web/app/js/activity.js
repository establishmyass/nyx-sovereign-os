/** What waits for the owner, what she is doing, and what she did, day by day. */

import { OfflineError, call, load } from './api.js'
import { placeOf, plain } from './chats.js'
import { draftCard } from './drafts.js'
import { h, icon, iconButton, say, when } from './dom.js'
import { goalFold } from './goals.js'
import { isZh, locale, t } from './i18n.js'
import * as live from './live.js'
import { group, nothing, row } from './parts.js'
import { questionCard } from './questions.js'
import { planOf } from './turn.js'

/** @type {Record<string, [string, any, string]>} what it says, its icon, its tone */
const RUNS = {
  queued: ['Waiting for its turn', 'clock', ''],
  running: ['Working', 'spark', 'busy'],
  waiting: ['Waiting for your answer', 'alert', 'busy'],
  blocked: ['Unfinished', 'alert', 'bad'],
  needs_input: ['Needs your input', 'alert', 'busy'],
  needs_review: ['Review incomplete', 'alert', 'busy'],
  done: ['Done', 'check', ''],
  failed: ['Didn\'t work', 'alert', 'bad'],
  stopped: ['Stopped', 'stop', ''],
  interrupted: ['Cut off by a restart', 'alert', 'bad'],
}
const OPEN = ['queued', 'running', 'waiting']

/** @param {string} title What her own jobs are about, without the words that start them. */
export function runTitle(title) {
  // The first of these is from before there were goals.
  const step = /^Execute mission step (?<n>\d+) of \d+ for "(?<name>.+?)"/.exec(title) ?? /^\[Goal\] "(?<name>.+?)", turn \d+/.exec(title)
  if (step?.groups?.n !== undefined) return `${step.groups.name}, ${t(`step ${step.groups.n}`)}`
  if (step?.groups !== undefined) return step.groups.name
  if (title.startsWith('[Goal check]')) return t('Looks a goal over')
  return (planOf(title) ?? title) || t('A task')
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
  /** The same for the goals. @type {Map<string, boolean>} */
  const goalsOpened = new Map()
  const wanted = new URLSearchParams(location.search).get('goal')
  if (wanted !== null) goalsOpened.set(wanted, true)
  const el = h('div.stack')

  /** @param {any} run */
  const runRow = (run) => {
    const [stateLabel = run.status, image = 'check', tone = ''] = RUNS[run.status] ?? []
    const label = run.status === 'running' && run.phase ? (run.phase==='planning' ? 'Planning work' : run.phase==='reviewing' ? 'Checking delivery' : 'Executing work') : stateLabel
    const isOpen = OPEN.includes(run.status)
    const place = placeOf(run.sessionId)
    const isPlan = planOf(run.title) !== undefined
    const asked = runTitle(run.title)
    // The start of her answer says what came out. One that only leads up to a list needs the list too.
    const said = run.outcome ?? ''
    const start = said.split(/\n\s*\n/)[0]
    const outcome = plain(/:\W*$/.test(start) ? said : start).replace(/:$/, '')
    const trace = run.coordination
    const summary = trace ? [trace.planner ? t('Planner') + ' ' + trace.planner + ' ×' + (trace.plans + trace.reviews) : '',
      trace.consultations ? t('Worker questions') + ' ' + trace.consultations + ' · ' + t('Referred to Nyx for review') + ' ' + (trace.referred || 0) : '',
      trace.executor ? t('Executor') + ' ' + trace.executor : '', trace.invalid ? t('Incomplete reviews') + ' ' + trace.invalid : ''].filter(Boolean).join(' · ') : ''
    const about = [summary, outcome === '' || isPlan ? '' : asked, run.status === 'done' ? '' : t(label), place === '' ? '' : t(`from ${place}`), isPlan ? outcome === '' ? t('Planned') : asked : '', run.toolCalls > 0 ? t(`${run.toolCalls} ${run.toolCalls === 1 ? 'step' : 'steps'}`) : ''].filter(Boolean).join(' · ')
    const link = h('a.row.run', { href: `/?chat=${encodeURIComponent(run.sessionId)}`, data: { nav: '1' } },
      h(`span.mark${tone === '' ? '' : `.${tone}`}`, {}, icon(isPlan && run.status === 'done' ? 'clock' : image)),
      h('span.main', {}, h('b.short', { dir: 'auto' }, outcome || asked), about === '' ? '' : h('small.one-line', { dir: 'auto' }, about)),
      h('span.value', {}, new Date(run.updatedAt).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' })))
    return isOpen ? h('div.with-end', {}, link, iconButton('stop', 'Stop this', async () => { try { await call('/api/runs/stop', { runId: run.id }); await refresh() } catch (error) { say(error) } })) : link
  }

  const fold = goal => goalFold(goal, goalsOpened, refresh)
  let search = ''
  function results() {
    if (!data.results?.length) return ''
    const list = h('div.card')
    const draw = () => {
      const hits = data.results.filter(goal => [goal.title, goal.wish, goal.result, ...goal.receipt?.files.map(file => file.path) ?? []].join(' ').toLowerCase().includes(search.toLowerCase()))
      const archived = hits.filter(goal => goal.archivedAt)
      list.replaceChildren(...hits.filter(goal => !goal.archivedAt).map(fold))
      if (archived.length) list.append(h('details.fold', { open: archived.some(goal => goal.id === wanted) || search !== '' }, h('summary.row', {}, isZh() ? '已归档' : 'Archived', icon('arrow')), archived.map(fold)))
    }
    draw()
    return h('section.group', {}, h('div.label', {}, h('h2', {}, isZh() ? '成果' : 'Results')),
      h('input', { type: 'search', value: search, placeholder: isZh() ? '查找任务或文件' : 'Find a goal or file', oninput: event => { search = event.target.value; draw() } }), list)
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
      data.goals.length === 0 ? '' : group('Goals', data.goals.map(fold)),
      results(),
      data.commitments.length === 0 ? '' : group('Promised', data.commitments.map((/** @type {any} */ item) => row({
        title: item.title, sub: [item.dueAt ? t(`Due ${when(item.dueAt)}`) : '', item.note].filter(Boolean).join(' · '),
        end: iconButton('check', 'Mark as done', async () => { try { await call('/api/activity/finish-commitment', { id: item.id }); await refresh() } catch (error) { say(error) } }),
      }))),
      ...[...days].map(([day, runs], i) => h('details.day', { open: opened.get(day) ?? i < 2, ontoggle: (/** @type {any} */ event) => { opened.set(day, event.target.open) } },
        h('summary', {}, h('h2', {}, dayName(runs[0].updatedAt)), icon('arrow')), h('div.card', {}, runs.map(runRow)))),
      days.size === 0 && open.length === 0 && waiting.length === 0 && !data.goals.length && !data.results?.length ? h('div.card', {}, nothing('No activity yet.')) : '',
      data.spend.heldUsd ? h('p.note.center', {}, isZh() ? `待结算 $${data.spend.heldUsd}` : `$${data.spend.heldUsd} pending`) : '',
      h('p.note.center', {}, limitUsd > 0 ? `${spent} spent on AI today. Nyx stops at $${limitUsd.toFixed(2)}.` : `${spent} spent on AI today.`),
    ].filter(Boolean))
  }

  async function refresh() {
    try {
      await load('/api/activity', (next) => {
        if (closed) return
        data = next
        // This may have been on its way already when the owner answered.
        if (stillRead() > 0) soon()
        else show()
      })
    } catch (error) {
      if (closed) return
      if (data === undefined) el.replaceChildren(nothing(error instanceof OfflineError ? 'Activity needs a connection the first time.' : String(error)))
      else say(error)
    }
  }
  /** What the owner just answered stays long enough to read how it ended. */
  const stillRead = () => Math.max(0, ...[...el.querySelectorAll('.question[data-at]')].map(card => Number(card.dataset.at))) + 2500 - Date.now()
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const soon = (ms = 250) => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      const left = stillRead()
      if (left > 0) soon(left)
      else void refresh()
    }, ms)
  }
  const offs = ['agent:run', 'sentinel:approval-requested', 'sentinel:approval-resolved', 'forge:draft-staged', 'forge:draft-decided', 'goals:changed', 'online'].map(name => live.on(name, () => soon()))
  void refresh()
  return { el, close() { closed = true; clearTimeout(timer); for (const off of offs) off() } }
}

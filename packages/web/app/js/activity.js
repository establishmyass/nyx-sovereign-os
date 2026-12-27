/** What waits for the owner, what she is doing, and what she did, day by day. */

import { OfflineError, call, load } from './api.js'
import { placeOf, plain } from './chats.js'
import { draftCard } from './drafts.js'
import { ask, h, icon, iconButton, say, when } from './dom.js'
import { locale, t } from './i18n.js'
import * as live from './live.js'
import { markdown } from './markdown.js'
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
export function runTitle(title) {
  // The first of these is from before there were goals.
  const step = /^Execute mission step (?<n>\d+) of \d+ for "(?<name>.+?)"/.exec(title) ?? /^\[Goal\] "(?<name>.+?)", turn \d+/.exec(title)
  if (step?.groups?.n !== undefined) return `${step.groups.name}, ${t(`step ${step.groups.n}`)}`
  if (step?.groups !== undefined) return step.groups.name
  if (title.startsWith('[Goal check]')) return t('Looks a goal over')
  return (planOf(title) ?? title) || t('A task')
}

/** Say something about a goal that she goes on with. @param {any} goal @returns {Promise<boolean>} */
export const tellGoal = goal => ask({
  title: goal.title, about: goal.why, action: 'Go on', submit: form => call('/api/activity/goal', { id: goal.id, decision: 'go-on', answer: form.get('answer') }),
  fields: [h('textarea', { name: 'answer', rows: 3, maxlength: 4000, 'aria-label': 'Your answer', placeholder: goal.question === 'limit' || goal.status === 'active' ? 'Anything to add?' : 'Your answer, or leave it empty to let her try again' })],
})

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

  /** @type {Record<string, [string, string]>} its icon and its tone */
  const GOALS = { active: ['spark', 'busy'], waiting: ['clock', ''], asking: ['alert', 'bad'], paused: ['stop', ''] }
  /** @type {Record<string, string>} */
  const HAPPENED = { refused: 'Looked it over, and it isn\'t done:', answer: 'You:', limits: 'Your new limit:' }

  /** @param {any} goal */
  const goalFold = (goal) => {
    const decide = (/** @type {object} */ body) => call('/api/activity/goal', { id: goal.id, ...body })
    const now = async (/** @type {object} */ body) => { try { await decide(body); await refresh() } catch (error) { say(error) } }
    const then = async (/** @type {any} */ question) => { if (await ask({ title: goal.title, ...question })) await refresh() }
    const goOn = async () => { if (await tellGoal(goal)) await refresh() }
    const setLimit = () => then({
      about: 'When it has cost this much, she stops and asks you.', action: 'Save', submit: (/** @type {FormData} */ form) => decide({ decision: 'limit', limitUsd: form.get('limitUsd') }),
      fields: [h('div', {}, h('label', { for: 'goal-limit' }, 'Dollars for this goal'), h('input', { id: 'goal-limit', type: 'text', name: 'limitUsd', inputmode: 'decimal', value: goal.limitUsd.toFixed(2), required: true }))],
    })
    const drop = () => then({ title: 'Give this goal up?', about: `"${goal.title}" stops. What is done already stays.`, action: 'Give up', danger: true, submit: () => decide({ decision: 'drop' }) })
    const [image = 'spark', tone = ''] = GOALS[goal.status] ?? []
    const how = goal.status === 'asking' ? goal.why
      : goal.status === 'waiting' ? [t(`Looks again ${when(goal.waitUntil)}.`), goal.why].filter(Boolean).join(' ')
        : t(goal.status === 'paused' ? 'Put aside' : goal.isWorking ? 'She works on it now' : 'Goes on soon')
    const button = (/** @type {string} */ words, /** @type {() => unknown} */ onclick, isFirst = false) => h(`button.small${isFirst ? '.primary' : ''}`, { type: 'button', onclick }, words)
    const isStill = goal.status === 'asking' || goal.status === 'paused'
    return h('details.fold', { open: goalsOpened.get(goal.id) ?? goal.status === 'asking', ontoggle: (/** @type {any} */ event) => { goalsOpened.set(goal.id, event.target.open) } },
      h('summary.row', {}, h(`span.mark${tone === '' ? '' : `.${tone}`}`, {}, icon(/** @type {any} */ (image))), h('span.main', {}, h('b', { dir: 'auto' }, goal.title), h('small', { dir: 'auto' }, how)), icon('arrow')),
      h('div.fold-body', {},
        h('h3', {}, 'What you want'), h('p.as-written', { dir: 'auto' }, goal.wish),
        ...goal.notes === '' ? [] : [h('h3', {}, 'Her notes'), markdown(goal.notes)],
        ...goal.happened.length === 0 ? [] : [h('h3', {}, 'What happened'), ...goal.happened.map((/** @type {any} */ item) => h('p', { dir: 'auto' }, h('small', {}, `${when(item.at)} `), [t(HAPPENED[item.kind] ?? ''), item.kind === 'answer' && item.text === '' ? t('Go on') : item.text].filter(Boolean).join(' ')))],
        h('p.note', {}, `$${goal.usedUsd.toFixed(2)} of $${goal.limitUsd.toFixed(2)} used.`),
        h('div.buttons', {},
          button(goal.status === 'asking' && goal.question !== 'limit' ? 'Answer' : isStill ? 'Go on' : 'Add something', goOn, isStill),
          goal.status === 'asking' ? button('It\'s done', () => now({ decision: 'done' })) : '',
          isStill ? '' : button('Put aside', () => now({ decision: 'pause' })),
          button('Limit', setLimit), button('Give up', drop))))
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
      data.goals.length === 0 ? '' : group('Goals', data.goals.map(goalFold)),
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

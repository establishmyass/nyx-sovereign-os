/** Plans: what she does by herself at a time, when mail comes, or when an address is called. */

import { OfflineError, call, load, timeZone } from './api.js'
import { ask, chooseFrom, h, icon, iconButton, toast, when } from './dom.js'
import { locale } from './i18n.js'
import * as live from './live.js'
import { copy } from './markdown.js'
import { nothing } from './parts.js'

const problem = (/** @type {unknown} */ error) => toast(error instanceof Error ? error.message : String(error))
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]
const WEEKDAYS = [1, 2, 3, 4, 5]
/** Weeks begin on Monday in this form. 2024-01-01 was one. */
const dayName = (/** @type {number} */ day, /** @type {'short' | 'long'} */ size) => new Date(2024, 0, day === 0 ? 7 : day).toLocaleDateString(locale(), { weekday: size })
const showClock = (/** @type {string} */ time) => new Date(2000, 0, 1, Number(time.slice(0, 2)), Number(time.slice(3))).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' })
const showHour = (/** @type {number} */ hour) => new Date(2000, 0, 1, hour).toLocaleTimeString(locale(), { hour: 'numeric' })
const sameDays = (/** @type {number[]} */ a, /** @type {number[]} */ b) => a.length === b.length && a.every(day => b.includes(day))

/** @type {[string, string, string, string, any][]} an icon, a name, what it is, what she does, when */
export const IDEAS = [
  ['moon', 'Morning brief', 'Your day, before it starts', 'Write my morning brief. Look at today\'s events in my calendar and where they overlap, new mail that needs an answer from me, promises and plans that are due today, and the weather where I am if you know the place. Start with what matters most. Leave out what doesn\'t need me, and don\'t mention what isn\'t connected. Short lines, no greeting.', { kind: 'days', time: '07:30', days: EVERY_DAY }],
  ['activity', 'Check-ins', 'Only when something needs you', 'Check whether I should know something right now: mail that can\'t wait, an event in the next few hours that I have to prepare for, something that is due, or a project that is stuck. Tell me only what is new since your last check-in and changes what I do next, in at most three short lines.', { kind: 'hours', from: 9, to: 18, every: 3, days: WEEKDAYS }],
  ['mail', 'When mail comes', 'She reads it first', 'Read this mail. If it needs something from me, tell me in one or two lines what and until when, and prepare an answer when one is due.', { kind: 'mail', from: '', subject: '' }],
  ['calendar', 'Look at tomorrow', 'In the evening, so the morning is easy', 'Look at tomorrow in my calendar. Tell me when it starts, what I should prepare tonight, and where events overlap or leave no time to get there. If the day is empty, tell me only that.', { kind: 'days', time: '20:00', days: [0, 1, 2, 3, 4] }],
  ['check', 'Weekly review', 'What got done, what is next', 'Write my weekly review: what we got done this week, what is still open or promised, and the three things that matter most next week. Use our chats, my calendar and the open projects.', { kind: 'days', time: '16:00', days: [5] }],
  ['edit', 'Something else', 'Your own words, your own time', '', { kind: 'days', time: '09:00', days: EVERY_DAY }],
]

/** @param {any} plan */
export function describePlan(plan) {
  const { when: time } = plan
  const next = plan.enabled && plan.nextRunAt < 8e15 && time.kind !== 'mail' ? `. Next: ${when(plan.nextRunAt)}` : ''
  const days = (/** @type {number[]} */ list) => sameDays(list, EVERY_DAY) ? 'Every day' : sameDays(list, WEEKDAYS) ? 'Every weekday' : `Every ${[...list].sort((a, b) => (a || 7) - (b || 7)).map(day => dayName(day, list.length === 1 ? 'long' : 'short')).join(', ')}`
  switch (time.kind) {
    case 'once': return `Once, ${when(plan.nextRunAt)}`
    case 'days': return `${days(time.days)} at ${showClock(time.time)}${next}`
    case 'hours': return `${days(time.days)}, ${time.every === 1 ? 'every hour' : `every ${time.every} hours`} from ${showHour(time.from)} to ${showHour(time.to)}${next}`
    case 'month': return `On day ${time.day} of every month at ${showClock(time.time)}${next}`
    case 'every': return `Every ${time.minutes % 1440 === 0 ? time.minutes === 1440 ? 'day' : `${time.minutes / 1440} days` : time.minutes % 60 === 0 ? time.minutes === 60 ? 'hour' : `${time.minutes / 60} hours` : `${time.minutes} minutes`}${next}`
    case 'mail': return `When mail comes${time.from ? ` from ${time.from}` : ''}${time.subject ? ` about ${time.subject}` : ''}`
    case 'hook': return 'When its address is called'
    default: return `Repeats${next}`
  }
}

/** As a field for a day and a time wants it. */
const local = (/** @type {Date} */ date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)

/** The part of the form that says when. @param {any} start @param {{ hasMail: boolean, isNew: boolean }} options */
function timeFields(start, { hasMail, isNew }) {
  const at = new Date(Date.now() + 3_600_000)
  const box = h('div.fields')
  const field = (/** @type {string} */ label, /** @type {any} */ input) => h('div', {}, h('label', { for: input.id }, label), input)
  const days = (/** @type {number[]} */ chosen) => h('div.day-row', { role: 'group', 'aria-label': 'Days' }, [1, 2, 3, 4, 5, 6, 0].map(day => h('label', { title: dayName(day, 'long') }, h('input', { type: 'checkbox', name: `day-${day}`, checked: chosen.includes(day), 'aria-label': dayName(day, 'long') }), h('span', {}, dayName(day, 'short').slice(0, 2)))))
  const hours = (/** @type {string} */ name, /** @type {number} */ chosen) => h('select', { id: `plan-${name}`, name }, Array.from({ length: 24 }, (_none, hour) => h('option', { value: hour, selected: hour === chosen }, showHour(hour))))
  const show = (/** @type {any} */ time) => {
    const daysNow = time.days ?? EVERY_DAY
    box.replaceChildren(...{
      once: () => [field('Day and time', h('input', { id: 'plan-at', type: 'datetime-local', name: 'at', required: true, value: time.at || local(at) }))],
      days: () => [field('Time', h('input', { id: 'plan-time', type: 'time', name: 'time', required: true, value: time.time ?? '09:00' })), days(daysNow)],
      hours: () => [h('div.three', {}, field('Start', hours('from', time.from ?? 9)), field('End', hours('to', time.to ?? 18)), field('Every', h('select', { id: 'plan-every', name: 'every' }, [...new Set([1, 2, 3, 4, 6, time.every ?? 3])].sort((a, b) => a - b).map(count => h('option', { value: count, selected: count === (time.every ?? 3) }, count === 1 ? 'hour' : `${count} hours`))))), days(daysNow)],
      month: () => [h('div.three', {}, field('Day', h('input', { id: 'plan-day', type: 'number', name: 'day', min: 1, max: 31, required: true, value: time.day ?? 1 })), field('Time', h('input', { id: 'plan-time', type: 'time', name: 'time', required: true, value: time.time ?? '09:00' }))), h('small', {}, 'A month that doesn\'t have this day is left out.')],
      every: () => [field('Minutes', h('input', { id: 'plan-minutes', type: 'number', name: 'minutes', min: 5, required: true, value: time.minutes ?? 60 }))],
      mail: () => [
        hasMail ? '' : h('p', {}, 'She sees no mail yet. ', h('a', { href: '/nyx?go=accounts', data: { nav: '1' }, onclick: (/** @type {any} */ event) => event.target.closest('dialog').close() }, 'Connect your mail'), ' first.'),
        field('Only from', h('input', { id: 'plan-from', type: 'text', name: 'from', placeholder: 'Anyone. Or: school, lan@example.com', value: time.from ?? '' })),
        field('Only about', h('input', { id: 'plan-subject', type: 'text', name: 'subject', placeholder: 'Anything. Or: invoice, contract', value: time.subject ?? '' })),
      ],
      hook: () => [h('p', {}, isNew ? 'After saving you get a secret address. When another service sends something there, she works on it. She does that without your memory, files and accounts, because the text can come from anyone.' : 'She works on what is sent there without your memory, files and accounts, because it can come from anyone.')],
      custom: () => [h('p', {}, 'She set a time of its own kind for this plan. It stays as it is.')],
    }[/** @type {'once'} */ (time.kind)]().filter(Boolean))
  }
  /** @type {[string, string][]} */
  const kinds = [['once', 'Once'], ['days', 'On some days, at a time'], ['hours', 'Several times a day'], ['month', 'Every month'], ['every', 'Every few minutes or hours'], ['mail', 'When mail comes'], ['hook', 'When another service calls'], ...(start.kind === 'custom' ? /** @type {[string, string][]} */ ([['custom', 'Its own rhythm']]) : [])]
  const kind = h('select', { id: 'plan-kind', name: 'kind', onchange: () => show(kind.value === start.kind ? start : { kind: kind.value }) }, kinds.map(([id, label]) => h('option', { value: id, selected: id === start.kind }, label)))
  show(start)
  return [field('When', kind), box]
}

/** @param {FormData} form */
function readTime(form) {
  const days = EVERY_DAY.filter(day => form.get(`day-${day}`) !== null)
  return { ...Object.fromEntries([...form.entries()].filter(([name]) => !name.startsWith('day-') && name !== 'title' && name !== 'prompt')), days }
}

/** @param {any} plan @param {{ hasMail: boolean, refresh: () => unknown }} options */
export async function editPlan(plan, { hasMail, refresh }) {
  const isNew = plan.id === undefined
  /** @type {any} */
  let saved
  /** @type {(() => Promise<unknown>) | undefined} */
  let next
  const then = (/** @type {() => Promise<unknown>} */ work) => (/** @type {any} */ event) => { next = work; event.target.closest('dialog').close() }
  const done = await ask({
    title: isNew ? 'New plan' : 'This plan',
    fields: [
      h('div', {}, h('label', { for: 'plan-title' }, 'Name'), h('input', { id: 'plan-title', type: 'text', name: 'title', maxlength: 100, value: plan.title ?? '' })),
      h('div', {}, h('label', { for: 'plan-prompt' }, 'What she does'), h('textarea', { id: 'plan-prompt', name: 'prompt', rows: 5, maxlength: 8000, required: true, value: plan.prompt ?? '' })),
      ...timeFields(plan.when.kind === 'once' && plan.nextRunAt !== undefined ? { ...plan.when, at: local(new Date(plan.nextRunAt)) } : plan.when, { hasMail, isNew }),
      isNew ? '' : h('p', {}, plan.lastRunAt === undefined ? 'It has not run yet.' : `Last time: ${when(plan.lastRunAt)}${plan.lastStatus.startsWith('error') ? `. It didn't work: ${plan.lastStatus.slice(7)}` : ''}`),
      plan.address === undefined ? '' : h('div', {}, h('label', {}, 'Its secret address'), h('div.address', {}, h('code', {}, plan.address), iconButton('copy', 'Copy the address', () => copy(plan.address))), h('small', {}, 'Send a POST request there. Whoever knows it can wake her, so share it only with that service.', /^https?:\/\/(?:127\.|localhost|\[::1\])/.test(plan.address) ? ' For now only programs on her own computer reach it, because she has no web address yet.' : '')),
      isNew ? '' : h('div.choices', {},
        h('button', { type: 'button', onclick: then(() => call('/api/plans/run', { id: plan.id }).then(({ started }) => toast(started ? 'She is on it.' : 'She is working on it already.'))) }, 'Do it now'),
        plan.enabled ? h('button', { type: 'button', onclick: then(() => call('/api/plans/pause', { id: plan.id, paused: true })) }, 'Pause') : h('button', { type: 'button', onclick: then(() => call('/api/plans/pause', { id: plan.id, paused: false })) }, 'Go on'),
        h('button.warn', { type: 'button', onclick: then(() => call('/api/plans/delete', { id: plan.id })) }, 'Delete')),
    ],
    action: 'Save',
    submit: async (form) => { saved = (await call('/api/plans/save', { id: plan.id, title: form.get('title'), prompt: form.get('prompt'), when: readTime(form), timeZone: timeZone() })).plan },
  })
  try {
    if (!done) await next?.()
    await refresh()
    if (done && isNew && saved?.address !== undefined) await editPlan(saved, { hasMail, refresh })
  } catch (error) {
    problem(error)
  }
}

/** The plans, for her page. */
export function plansSide() {
  let closed = false
  let data = { plans: /** @type {any[]} */ ([]), hasMail: false }
  const list = h('div.card')
  const refresh = async () => {
    try {
      await load('/api/plans', (next) => { if (!closed) { data = next; show() } })
    } catch (error) {
      if (!(error instanceof OfflineError)) problem(error)
      else if (list.childElementCount === 0) list.append(nothing('Her plans need a connection the first time.'))
    }
  }
  const edit = (/** @type {any} */ plan) => editPlan(plan, { hasMail: data.hasMail, refresh })
  const add = () => chooseFrom({
    title: 'What should she do by herself?',
    options: IDEAS.map(([image, name, sub, prompt, time]) => [image, name, () => edit({ title: prompt === '' ? '' : name, prompt, when: time }), { sub }]),
  })
  function show() {
    list.replaceChildren(...data.plans.map(plan => h(`button.row${plan.enabled ? '' : '.paused'}`, { type: 'button', onclick: () => edit(plan) },
      h('span.main', {}, h('b.short', { dir: 'auto' }, plan.title || plan.prompt), h('small', {}, `${plan.enabled ? '' : 'Paused. '}${plan.lastStatus.startsWith('error') ? 'Didn\'t work last time. ' : ''}${describePlan(plan)}`)), icon('arrow'))))
    if (data.plans.length === 0) list.append(nothing('Nothing yet. She can brief you every morning, watch your mail, or do whatever you tell her.'))
  }
  const offs = [live.on('agent:run', refresh), live.on('online', refresh)]
  void refresh()
  if (new URLSearchParams(location.search).has('new')) { history.replaceState(history.state, '', '/plans'); void add() }
  return {
    el: h('div.stack', {}, h('section.group', {}, h('div.label', {}, h('h2', {}, 'What she does by herself'), h('button.small', { type: 'button', onclick: add }, 'New plan')), list,
      h('p.note', {}, 'You can also tell her in a chat, like "every Sunday, plan my week".'))),
    close() { closed = true; for (const off of offs) off() },
  }
}

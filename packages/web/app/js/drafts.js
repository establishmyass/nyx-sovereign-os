/** Something she prepared: a mail, an event or a post. It happens only when the owner says yes. */

import { call } from './api.js'
import { ask, h, icon, toast } from './dom.js'
import { helperOf } from './chats.js'
import { herName } from './face.js'
import { isZh, locale } from './i18n.js'
import * as live from './live.js'

/** What it is, the button for yes, and what stands there afterwards. */
/** @type {Record<string, [string, string, string]>} */
const KINDS = {
  'mail:send': ['Mail', 'Send', 'Sent.'],
  'gmail:send_email': ['Mail', 'Send', 'Sent.'],
  'calendar:add': ['New event', 'Add it', 'It is in your calendar.'],
  'google_calendar:create_event': ['New event', 'Add it', 'It is in your calendar.'],
  'x:post_tweet': ['Post on X', 'Post it', 'Posted.'],
  'x:send_message': ['Message on X', 'Send', 'Sent.'],
  'calendar:remove': ['Remove an event', 'Remove it', 'Removed.'],
}
/** @type {Record<string, string>} */
const LABELS = { from: 'From', to: 'To', cc: 'Cc', bcc: 'Hidden copy', subject: 'Subject', body: 'Text', when: 'When', location: 'Where', notes: 'Notes', repeat: 'Repeats', calendar: 'Calendar', event: 'Event', careful: 'Careful', title: 'Title', replyTo: 'Answer to', person: 'Person' }
/** What the owner can change here. */
const EDITABLE = ['to', 'cc', 'bcc', 'subject', 'title', 'location', 'notes', 'text']
const OWN_HIDDEN = new Set(['technical', 'inReplyTo', 'references', 'text', 'files'])
/** Everything else shows whole, because its fields come from her. */
const HIDDEN = new Set(['text'])

/** @param {number} size */
const showSize = size => size > 1_000_000 ? `${(size / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1000))} KB`

/** @param {{ start: number, end: number, isAllDay: boolean }} event */
function showWhen({ start, end, isAllDay }) {
  // Only a day has no time, and it ends when the next one begins.
  const last = isAllDay ? end - 3_600_000 : end
  const day = (/** @type {number} */ at) => new Date(at).toLocaleDateString(locale(), { weekday: 'long', month: 'long', day: 'numeric' })
  const time = (/** @type {number} */ at) => new Date(at).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' })
  if (isAllDay) return day(start) === day(last) ? `${day(start)}, all day` : `${day(start)} to ${day(last)}`
  return day(start) === day(last) ? `${day(start)}, ${time(start)} to ${time(last)}` : `${day(start)}, ${time(start)} to ${day(last)}, ${time(last)}`
}

/** @param {any} draft @param {() => unknown} [onDone] */
export function draftCard(draft, onDone) {
  const [kind, yes, done] = KINDS[draft.kind] ?? ['Prepared for you', 'Approve', 'Approved.']
  const bot = draft.bot === '' ? herName() : draft.bot ? helperOf(draft.bot)?.name ?? draft.bot : (isZh() ? '旧草稿，归属未知' : 'Earlier draft · bot unknown')
  const caution = isZh() ? '上次操作可能已生效。请先核对目标端，再决定是否继续，以免重复操作。' : 'The earlier action may have taken effect. Check the destination first to avoid a duplicate.'
  const isOwnKind = /^(?:mail|calendar):/.test(draft.kind)
  /** @type {any} */
  let payload = {}
  try { payload = JSON.parse(draft.editedPayloadJson || draft.payloadJson) } catch { /* Shown as it is. */ }
  const card = h('div.question.draft', { role: 'group', 'aria-label': `${kind}: ${draft.title}` })
  /** @type {any} */
  let form

  /** @param {any} result */
  const close = (result) => {
    const ending = result.status === 'executed' ? done : result.status === 'rejected' ? 'You said no.' : result.status === 'failed' ? (isZh() ? '无法确认结果，请核对目标端。' : 'Result unconfirmed. Check the destination.') : 'Approved.'
    card.className = 'question draft answered'
    card.replaceChildren(h('small', {}, kind, `: ${draft.title} `, h('b', {}, ending)))
  }
  /** @param {string} decision */
  const answer = async (decision) => {
    const reviewed = decision === 'approve' && draft.requiresReview === true
    if (reviewed && !await ask({
      title: isZh() ? '已核对上次操作？' : 'Did you check the earlier action?',
      about: caution, danger: true, action: isZh() ? '已核对，仍要执行' : 'I checked · Proceed', submit: () => {},
    })) return
    const changes = form === undefined ? undefined : Object.fromEntries([...form.querySelectorAll('input, textarea')].map(field => [field.name, field.value]))
    for (const button of card.querySelectorAll('button')) button.disabled = true
    try {
      const { draft: result } = await call('/api/drafts/decide', { id: draft.id, decision, changes, reviewed })
      if (result.status === 'pending') {
        show(changes === undefined ? payload : { ...payload, ...changes }, result.resultOutput)
        return
      }
      close(result)
      await onDone?.()
    } catch (error) {
      for (const button of card.querySelectorAll('button')) button.disabled = false
      toast(error instanceof Error ? error.message : String(error))
    }
  }

  /** @param {any} now @param {string} [problem] */
  const show = (now, problem) => {
    payload = now
    const words = now.text
    form = undefined
    const rows = Object.entries({ ...now, ...(isOwnKind && typeof now.technical?.start === 'number' ? { when: showWhen(now.technical) } : {}) }).filter(([name, value]) => !(isOwnKind ? OWN_HIDDEN : HIDDEN).has(name) && value !== '' && name !== 'title' && !(name === 'subject' && draft.kind.startsWith('mail:')))
      .map(([name, value]) => h('div', {}, h('dt', {}, LABELS[name] ?? name), h('dd', { dir: 'auto' }, typeof value === 'string' ? value : JSON.stringify(value))))
    card.replaceChildren(
      h('small.kind', {}, icon(/^calendar|calendar:/.test(draft.kind) ? 'calendar' : /mail/.test(draft.kind) ? 'mail' : 'edit'), kind, ' · ', h('bdi', {}, bot)),
      draft.requiresReview ? h('p.problem', { role: 'alert' }, caution) : '',
      h('h3', {}, draft.kind.startsWith('mail:') ? now.subject || 'No subject' : now.title ?? draft.title),
      rows.length === 0 ? '' : h('dl', {}, rows),
      typeof words === 'string' ? h('pre.letter', { tabindex: 0, dir: 'auto' }, words) : '',
      isOwnKind && Array.isArray(now.files) ? h('div.files', {}, now.files.map((/** @type {any} */ file) => h('span.file', {}, `${file.name}, ${showSize(file.size)}`))) : '',
      problem ? h('p.problem', { role: 'alert' }, 'Nothing went out.', ' ', problem) : '',
      h('div.buttons', {},
        h('button.primary', { type: 'button', onclick: () => answer('approve') }, yes),
        isOwnKind && draft.kind !== 'calendar:remove' ? h('button', { type: 'button', onclick: change }, 'Change') : '',
        h('button', { type: 'button', onclick: () => answer('reject') }, draft.kind.startsWith('mail:') ? 'Don\'t send' : draft.kind === 'calendar:add' ? 'Don\'t add' : 'No')),
    )
  }

  function change() {
    const fields = EDITABLE.filter(name => payload[name] !== undefined || (draft.kind === 'mail:send' && name === 'cc'))
    form = h('div.fields', {}, fields.map((name) => {
      const id = `${draft.id}-${name}`
      const isLong = name === 'text' || name === 'notes'
      return h('div', {}, h('label', { for: id }, name === 'text' ? 'Mail' : LABELS[name] ?? name), h(isLong ? 'textarea' : 'input', { id, name, ...(isLong ? { rows: name === 'text' ? 9 : 3 } : { type: 'text' }), dir: 'auto', value: payload[name] ?? '' }))
    }))
    card.replaceChildren(h('small.kind', {}, kind, ' · ', h('bdi', {}, bot)),
      ...(draft.kind === 'mail:send' && payload.from ? [h('dl', {}, h('div', {}, h('dt', {}, 'From'), h('dd', { dir: 'auto' }, payload.from)))] : []),
      form, h('div.buttons', {},
      h('button.primary', { type: 'button', onclick: () => answer('approve') }, yes),
      h('button', { type: 'button', onclick: () => show(payload) }, 'Back')))
    form.querySelector('textarea')?.focus()
  }

  if (draft.status === 'pending') show(payload, draft.resultOutput)
  else close(draft)
  return Object.assign(card, { answer, shownAt: Date.now(), draftStatus: draft.status })
}

/** Cards that stand on the screen already, so that a new look at the chat doesn't throw away what is being written. @type {Map<string, any>} */
const slots = new Map()

/** A place in a chat for something she prepared. @param {string} id */
export function draftSlot(id) {
  const known = slots.get(id)
  if (known !== undefined && known.querySelector('.fields, .question:not(.answered)') !== null) return known
  const slot = h('div')
  slots.set(id, slot)
  call(`/api/drafts?ids=${encodeURIComponent(id)}`).then(({ drafts: [draft] }) => { if (draft !== undefined) slot.append(draftCard(draft)) }, () => undefined)
  return slot
}

// It was decided on another device, or under Activity.
live.on('forge:draft-decided', ({ id, status }) => {
  const slot = slots.get(id)
  if (slot === undefined || status === 'pending' || slot.querySelector('.question:not(.answered)') === null) return
  call(`/api/drafts?ids=${encodeURIComponent(id)}`).then(({ drafts: [draft] }) => { if (draft !== undefined) slot.replaceChildren(draftCard(draft)) }, () => undefined)
})

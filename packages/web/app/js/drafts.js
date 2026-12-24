/** Something she prepared: a mail, an event or a post. It happens only when the owner says yes. */

import { call } from './api.js'
import { h, toast } from './dom.js'

/** What it is, the button for yes, and what stands there afterwards. */
/** @type {Record<string, [string, string, string]>} */
const KINDS = {
  'mail:send': ['Mail', 'Send', 'Sent.'],
  'gmail:send_email': ['Mail', 'Send', 'Sent.'],
  'calendar:add': ['New event', 'Add it', 'It is in your calendar.'],
  'google_calendar:create_event': ['New event', 'Add it', 'It is in your calendar.'],
  'calendar:remove': ['Remove an event', 'Remove it', 'Removed.'],
}
/** @type {Record<string, string>} */
const LABELS = { from: 'From', to: 'To', cc: 'Cc', bcc: 'Hidden copy', subject: 'Subject', when: 'When', location: 'Where', notes: 'Notes', repeat: 'Repeats', calendar: 'Calendar', event: 'Event', careful: 'Careful', title: 'Title' }
/** What the owner can change here. */
const EDITABLE = ['to', 'cc', 'bcc', 'subject', 'title', 'location', 'notes', 'text']
const HIDDEN = new Set(['technical', 'inReplyTo', 'references', 'text', 'body', 'files'])

/** @param {number} size */
const showSize = size => size > 1_000_000 ? `${(size / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1000))} KB`

/** @param {any} draft @param {() => unknown} [onDone] */
export function draftCard(draft, onDone) {
  const [kind, yes, done] = KINDS[draft.kind] ?? ['Prepared for you', 'Approve', 'Approved.']
  const isOwnKind = /^(?:mail|calendar):/.test(draft.kind)
  /** @type {any} */
  let payload = {}
  try { payload = JSON.parse(draft.editedPayloadJson || draft.payloadJson) } catch { /* Shown as it is. */ }
  const card = h('div.question.draft', { role: 'group', 'aria-label': `${kind}: ${draft.title}` })
  /** @type {any} */
  let form

  /** @param {any} result */
  const close = (result) => {
    const ending = result.status === 'executed' ? done : result.status === 'rejected' ? 'You said no.' : result.status === 'failed' ? `It didn't work. ${result.resultOutput}` : 'Approved.'
    card.className = 'question draft answered'
    card.replaceChildren(h('small', {}, `${kind}: ${draft.title} `, h('b', {}, ending)))
  }
  /** @param {string} decision */
  const answer = async (decision) => {
    const changes = form === undefined ? undefined : Object.fromEntries([...form.querySelectorAll('input, textarea')].map(field => [field.name, field.value]))
    for (const button of card.querySelectorAll('button')) button.disabled = true
    try {
      const { draft: result } = await call('/api/drafts/decide', { id: draft.id, decision, changes })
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
    const words = now.text ?? now.body
    form = undefined
    const rows = Object.entries(now).filter(([name, value]) => !HIDDEN.has(name) && value !== '' && name !== 'title' && !(name === 'subject' && draft.kind.startsWith('mail:')))
      .map(([name, value]) => h('div', {}, h('dt', {}, LABELS[name] ?? name), h('dd', { dir: 'auto' }, typeof value === 'string' ? value : JSON.stringify(value))))
    card.replaceChildren(
      h('small', {}, kind),
      h('h3', {}, draft.kind.startsWith('mail:') ? now.subject || 'No subject' : now.title ?? draft.title),
      rows.length === 0 ? '' : h('dl', {}, rows),
      typeof words === 'string' ? h('pre.letter', { tabindex: 0, dir: 'auto' }, words) : '',
      Array.isArray(now.files) ? h('div.files', {}, now.files.map((/** @type {any} */ file) => h('span.file', {}, `${file.name}, ${showSize(file.size)}`))) : '',
      problem ? h('p.problem', { role: 'alert' }, `Nothing went out. ${problem}`) : '',
      h('div.buttons', {},
        h('button.primary', { type: 'button', onclick: () => answer('approve') }, yes),
        isOwnKind && draft.kind !== 'calendar:remove' ? h('button', { type: 'button', onclick: change }, 'Change') : '',
        h('button', { type: 'button', onclick: () => answer('reject') }, draft.kind.startsWith('mail:') ? 'Don\'t send' : 'No')),
    )
  }

  function change() {
    const fields = EDITABLE.filter(name => payload[name] !== undefined || (draft.kind === 'mail:send' && name === 'cc'))
    form = h('div.fields', {}, fields.map((name) => {
      const id = `${draft.id}-${name}`
      const isLong = name === 'text' || name === 'notes'
      return h('div', {}, h('label', { for: id }, name === 'text' ? 'Mail' : LABELS[name] ?? name), h(isLong ? 'textarea' : 'input', { id, name, ...(isLong ? { rows: name === 'text' ? 9 : 3 } : { type: 'text' }), dir: 'auto', value: payload[name] ?? '' }))
    }))
    card.replaceChildren(h('small', {}, kind), form, h('div.buttons', {},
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

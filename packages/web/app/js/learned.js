/** What she learned about working with the owner: where it came from, and how to change it or take it back. */

import { OfflineError, call, load } from './api.js'
import { ask, h, icon, say, toast } from './dom.js'
import { startChat } from './home.js'
import { t } from './i18n.js'
import * as live from './live.js'
import { nothing, row, switchRow } from './parts.js'
import { earlierButton } from './versions.js'

/** @typedef {{ id: string, rule: string, from: string, quote: string, fits: string, uses: number, isOn: boolean, onlyFor: string[], chat?: string, revision: number, trial?: string, hasAnswer?: boolean, validUntil?: number, suggestedExamples?: { positive: string, negative: string }, cleanStyleEligible?: boolean }} Learned */

/** @type {Record<string, string>} */
const FROM = { decision: 'Decision', said: 'You said', corrected: 'Your correction', turned_down: 'You turned down', praised: 'You liked it', repeated: 'You asked for it several times', mistake: 'It went wrong before' }

/** Why she does it, with the words that taught her. @param {Learned} item */
const reason = ({ rule, from, quote }) => FROM[from] === undefined ? t('You wrote it') : quote === '' || quote === rule ? t(FROM[from]) : `${t(FROM[from])}: “${quote}”`

/** @param {string} id @param {boolean} on */
const switchTo = (id, on) => call('/api/learned/switch', { id, on })

/** Change a rule, take it back, or write a new one. @param {Learned | undefined} item @param {() => unknown} done */
async function edit(item, done) {
  let isTakenBack = false
  const saved = await ask({
    title: item === undefined ? 'How should this work?' : 'Change this',
    about: item === undefined ? undefined : h('p', { dir: 'auto' }, reason(item)),
    fields: [
      h('textarea', { name: 'rule', rows: 3, maxlength: 400, required: true, 'aria-label': 'Instructions', placeholder: 'For example: Put the total first when you sum up a bill.', value: item?.rule ?? '' }),
      h('input', { type: 'text', name: 'fits', maxlength: 120, 'aria-label': 'What it is for', placeholder: 'What it is for, or empty for everything', value: item?.fits ?? '' }),
      item ? '' : h('label.check', {}, h('input', { name: 'decision', type: 'checkbox' }), h('span', {}, 'Decision · review in 90 days')),
      item ? '' : h('label.check', {}, h('input', { name: 'share', type: 'checkbox' }), h('span', {}, 'Share with all bots')),
      item?.validUntil ? h('small', {}, reviewDate(item)) : '',
      item === undefined ? '' : earlierButton('rule', item.id, done),
      item === undefined ? '' : h('button.plain.danger', { type: 'button', onclick: async (/** @type {any} */ event) => {
        const dialog = event.target.closest('dialog')
        try { await switchTo(item.id, false); isTakenBack = true; dialog.close() } catch (error) { say(error) }
      } }, 'Take it back'),
      item?.chat ? h('a.button.plain', { href: `/?chat=${encodeURIComponent(item.chat)}`, data: { nav: '1' }, onclick: (/** @type {any} */ event) => { event.target.closest('dialog').close() } }, 'Open the chat') : '',
    ],
    action: 'Save',
    submit: form => call('/api/learned/save', { id: item?.id, rule: form.get('rule'), fits: form.get('fits'), decision: form.has('decision'), share: form.has('share') }),
  })
  if (isTakenBack) toast('Taken back. Nyx won\'t do it any more.')
  if (saved || isTakenBack) await done()
}

/** @param {Learned} item */
const reviewDate = item => item.validUntil ? [t('Review by'), new Date(item.validUntil).toLocaleDateString()].join(' ') : ''

/** Examples check task selection locally. A separate explicit decision authorizes a single turn.
 * @param {Learned} item @param {() => unknown} done */
function reviewCard(item, done) {
  const { id, revision, trial, validUntil } = item
  const expired = validUntil !== undefined && validUntil <= Date.now()
  const canTest = trial === 'proposal' || trial === 'retry' || (trial === 'review' && (!item.hasAnswer || expired)) || (trial === 'armed' && expired)
  const seeAnswer = async () => {
    try {
      const reply = await call('/api/learned/answer', { id, revision })
      const content = h('p', { dir: 'auto' })
      content.style.whiteSpace = 'pre-wrap'
      content.style.overflowWrap = 'anywhere'
      content.textContent = reply.text
      const ready = !expired && validUntil !== undefined && validUntil > Date.now()
      const accepted = await ask({ title: 'Trial answer', about: content, fields: [
        ...(reply.truncated ? [h('p.note', {}, 'Only the first 12,000 characters are shown.')] : []),
        ...(ready ? [h('p.note', {}, t('Lesson'), ' · ', item.rule)] : []),
      ], action: ready ? 'Use for 90 days' : 'Close', cancel: ready ? 'Close' : null,
      submit: async () => { if (ready) await decide('keep') } })
      if (accepted && ready) await done()
    } catch (error) { say(error) }
  }
  /** @param {string} action @param {FormData} [form] */
  const decide = (action, form) => call('/api/learned/review', { action, id, revision, positive: form?.get('positive'), negative: form?.get('negative') })
  const test = async () => {
    const result = h('p.note', { role: 'status' })
    const changed = await ask({
      title: 'Test a lesson', about: h('p', { dir: 'auto' }, item.rule), action: 'Try on one task',
      fields: [
        h('p.note', {}, 'Test two examples on this server. No AI call, action or saved examples.'),
        h('label', {}, t('Should apply'), h('input', { type: 'text', name: 'positive', maxlength: 1000, required: true, value: item.suggestedExamples?.positive ?? '' })),
        h('label', {}, t('Should not apply'), h('input', { type: 'text', name: 'negative', maxlength: 1000, required: true, value: item.suggestedExamples?.negative ?? '' })),
        h('button.small', { type: 'button', onclick: async (/** @type {any} */ event) => {
          try {
            const report = await decide('evaluate', new FormData(event.currentTarget.form))
            result.textContent = t(!report.matchesTask ? 'The first example did not match.' : !report.excludesOther ? 'Both examples matched. Narrow the scope.' : 'Only the intended example matched.')
          } catch (error) { result.textContent = t(error instanceof Error ? error.message : String(error)) }
        } }, 'Check examples'), result,
        h('p.note', {}, 'Try once on the next matching private request within 7 days. The lesson then switches off. Permissions stay the same.'),
      ], submit: form => decide('try', form),
    })
    if (changed) await done()
  }
  const state = trial === 'running' ? 'Trying on one task' : !trial || expired ? 'Expired'
    : trial === 'retry' || (trial === 'review' && !item.hasAnswer) ? 'No verified answer · trial off'
    : trial === 'proposal' ? 'Suggested lesson' : trial === 'armed' ? 'Waiting for one matching task' : 'Trial used · now off'
  return h('div.question', {}, h('small', {}, [t(state), ...item.onlyFor, reviewDate(item)].filter(Boolean).join(' · ')),
    h('h3', { dir: 'auto' }, item.rule), h('p', { dir: 'auto' }, item.fits),
    h('small', { dir: 'auto' }, reason(item)),
    h('div.buttons', {},
      item.chat ? h('a.button.plain', { href: `/?chat=${encodeURIComponent(item.chat)}`, data: { nav: '1' } }, 'Open the chat') : '',
      item.hasAnswer ? h(expired ? 'button' : 'button.primary', { type: 'button', onclick: seeAnswer }, 'View trial answer') : '',
      canTest ? h('button.primary', { type: 'button', onclick: test }, 'Test a lesson') : '',
      !trial ? h('button.primary', { type: 'button', onclick: () => decide('renew').then(done, say) }, 'Use for 90 days') : '',
      h('button', { type: 'button', onclick: () => (trial ? decide('discard') : switchTo(id, false)).then(done, say) }, 'Dismiss')))
}

/** The part of her memory page about how they work together. */
export function learnedGroup() {
  let closed = false
  let isOpen = false
  let shown = 8
  const offers = h('div.stack')
  const list = h('div.card')
  const more = h('div.card')
  /** @param {any} data */
  const draw = ({ rules, review = [], offers: ideas, skills = [], takenBack, looksBack, autoPromoteCleanLessons = false }) => {
    offers.replaceChildren(...review.map((/** @type {Learned} */ item) => reviewCard(item, read)), ...skills.map((/** @type {{ id: string, name: string, reason: string }} */ skill) => h('div.question', {},
      h('h3', {}, icon('spark'), h('span', {}, `Shall I keep how I did this, as a skill "${skill.name}"?`)),
      h('small', { dir: 'auto' }, skill.reason),
      h('div.buttons', {}, h('a.button.primary', { href: '/connections?part=skills', data: { nav: '1' } }, 'Look at it'),
        h('button', { type: 'button', onclick: () => call('/api/crew/playbook/decide', { id: skill.id, accept: false }).then(read, say) }, 'Don’t suggest this skill again')))), ...ideas.map((/** @type {Learned} */ idea) => h('div.question', {},
      h('h3', {}, icon('spark'), h('span', { dir: 'auto' }, idea.rule)),
      h('small', { dir: 'auto' }, reason(idea)),
      h('div.buttons', {},
        h('button.primary', { type: 'button', onclick: async () => { await switchTo(idea.id, false).catch(say); startChat(`${t('Yes, please do this from now on:')} ${idea.rule}`, { send: true }) } }, 'Yes, do it'),
        h('button', { type: 'button', onclick: () => switchTo(idea.id, false).then(read, say) }, 'No')))))
    const all = () => list.replaceChildren(
      ...rules.slice(0, shown).map((/** @type {Learned} */ item) => row({ title: h('span', { dir: 'auto' }, item.rule), sub: h('small', { dir: 'auto' }, [reason(item), reviewDate(item), item.fits === '' ? '' : `${t('For')}: ${item.fits}`, item.onlyFor.length === 0 ? '' : t(`Only ${item.onlyFor.join(', ')}`)].filter(Boolean).join(' · ')), onclick: () => edit(item, read) })),
      rules.length === 0 ? nothing('Nothing yet. Tell Nyx when something should be different, and it will stand here.') : '',
      rules.length > shown ? h('button.row.more', { type: 'button', onclick: () => { shown += 40; all() } }, 'Show more') : '')
    all()
    const showTaken = () => more.replaceChildren(
      switchRow({ title: 'Look back once a day', sub: 'Nyx reads again what you wrote, and keeps what Nyx should do differently. It is one question to your AI model, or two after a longer job.', on: looksBack, change: on => call('/api/learned/look-back', { on }) }),
      switchRow({ title: 'Auto-adopt clean style lessons after trial', sub: 'Off by default. When enabled, a single-bot style lesson that passes its private trial cleanly without outside text or tool permissions activates for 90 days automatically. You can still take it back any time.', on: autoPromoteCleanLessons === true, change: on => call('/api/learned/auto-promote', { on }) }),
      takenBack.length === 0 ? '' : row({ title: 'What you took back', value: String(takenBack.length), onclick: () => { isOpen = !isOpen; showTaken() } }),
      ...(isOpen ? takenBack.map((/** @type {Learned} */ item) => h('div.row', {}, h('span.main', { dir: 'auto' }, item.rule), h('button.small', { type: 'button', onclick: () => (item.validUntil && item.validUntil <= Date.now()
        ? call('/api/learned/review', { id: item.id, action: 'renew', revision: item.revision }) : switchTo(item.id, true)).then(read, say) },
      item.validUntil && item.validUntil <= Date.now() ? 'Use for 90 days' : 'Use it again'))) : []))
    showTaken()
  }
  const read = async () => {
    try {
      await load('/api/learned', (data) => { if (!closed) draw(data) })
    } catch (error) {
      if (!(error instanceof OfflineError)) say(error)
    }
  }
  void read()
  const off = live.on('agent:learned', () => { void read() })
  return {
    el: h('div.stack', {}, offers,
      h('section.group', {}, h('div.label', {}, h('h2', {}, 'Learned preferences'), h('button.small', { type: 'button', onclick: () => edit(undefined, read) }, 'Add')), list,
        h('p.note', {}, 'Nyx learns this from what you say and do. Press one to see why, to change it, or to take it back.')),
      h('section.group', {}, more)),
    refresh: read,
    close() { closed = true; off() },
  }
}

/** In a chat, where she learned it. @param {Learned} item */
export function learnedLine(item) {
  const el = h('p.learned')
  const draw = () => {
    el.classList.toggle('off', !item.isOn)
    el.replaceChildren(icon('memory'), h('span', { dir: 'auto' }, h('b', {}, item.isOn ? 'From now on' : 'Taken back'), ` ${item.rule}`),
      h('button.small.plain', { type: 'button', onclick: async () => {
        try { await switchTo(item.id, !item.isOn); item = { ...item, isOn: !item.isOn }; draw() } catch (error) { say(error) }
      } }, item.isOn ? 'Take it back' : 'Use it again'))
  }
  draw()
  return el
}

/** The owner says what was wrong with an answer. @param {string} sessionId @param {number} messageId @param {() => unknown} done */
export async function correct(sessionId, messageId, done) {
  const saved = await ask({
    title: 'What should change?',
    fields: [
      h('textarea', { name: 'rule', rows: 3, maxlength: 400, required: true, 'aria-label': 'Correction', placeholder: 'For example: Shorter, and the total first.' }),
      h('input', { type: 'text', name: 'fits', maxlength: 120, 'aria-label': 'What it is for', placeholder: 'For tasks like this one, or name a task' }),
      h('label.check', {}, h('input', { type: 'checkbox', name: 'always' }), h('span', {}, 'Apply to every task')),
    ],
    action: 'Save',
    submit: form => call('/api/learned/correct', { sessionId, messageId, rule: form.get('rule'), fits: form.get('fits'), always: form.get('always') === 'on' }),
  })
  if (saved) await done()
}

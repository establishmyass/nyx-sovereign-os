/** Skills: how the owner wants a kind of job done, step by step. */

import { OfflineError, call, load } from './api.js'
import { ask, chooseFrom, go, h, icon, leaveDialog, say, toast } from './dom.js'
import { startChat } from './home.js'
import { locale, t } from './i18n.js'
import * as live from './live.js'
import { copy } from './markdown.js'
import { group, nothing, row } from './parts.js'
import { earlierButton, goneRow } from './versions.js'

/** Two texts as one, with what went and what is new. Lines that stay the same are left out. @param {string} before @param {string} after */
function compare(before, after) {
  const [old, next] = [before.split('\n'), after.split('\n')]
  const [had, has] = [new Set(old), new Set(next)]
  const gone = old.filter(line => line.trim() !== '' && !has.has(line))
  const added = next.filter(line => line.trim() !== '' && !had.has(line))
  return h('div.compare', {}, gone.map(line => h('del', {}, line)), added.map(line => h('ins', {}, line)))
}

/** @typedef {{ id: string, name: string, about: string, steps: string, isAdded: boolean }} Template */

/** Only the stock template enters this preview. Saved skills, receipts and messages never enter the clipboard.
 * @param {Template} pick */
function copyTemplate(pick) {
  const file = `---\nname: ${pick.name}\ndescription: ${pick.about}\n---\n\n${pick.steps}`
  return ask({
    title: 'Preview before copying',
    about: 'Only these instructions are included. Each person connects their own accounts and chooses permissions.',
    fields: [h('textarea', { rows: 10, readonly: true, dir: 'auto', value: file, 'aria-label': 'Template text' })],
    action: 'Copy', submit: () => copy(file),
  })
}

/** @param {Template} pick */
async function preview(pick) {
  const share = h('button.plain', { type: 'button', onclick: () => copyTemplate(pick) }, 'Preview a copy')
  if (pick.id !== 'mail') {
    if (await ask({
      title: pick.name, about: 'Saving these steps adds no permissions or schedule.',
      fields: [h('p.as-written', { dir: 'auto' }, pick.steps), share],
      action: 'Save skill', submit: () => call('/api/crew/skill/take', { id: pick.id }),
    })) toast(`Added "${t(pick.name)}" now.`)
    return
  }
  const info = await call('/api/crew/mail/preview', {})
  const connected = info.mailboxes.length > 0
  const next = new Date(info.nextRunAt).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short', timeZone: info.timezone })
  const planTime = `${t('First run if scheduled')} · ${next} (${info.timezone})`
  const estimate = info.exampleUsd > 0 ? `${t('Example cost per future run')} ≈ $${Number(info.exampleUsd).toPrecision(2)}` : t('Future cost unknown')
  /** @type {{ receipt: string, messages: { from: string, subject: string, when: string, possibleReply: boolean }[] } | undefined} */
  let result
  const done = await ask({
    title: pick.name, about: 'Example · Mei asks if Friday works. A reply may be needed.',
    fields: [
      h('p', {}, 'Checks up to 10 recent unread messages across all connected inboxes. No drafts or sending.'),
      connected ? h('p.as-written', { dir: 'auto' }, info.mailboxes.join('\n')) : h('p', {}, 'Connect a mailbox to try this.'),
      h('small', {}, 'This trial runs locally with no model fee. It leaves mail unread and schedules nothing.'),
      h('small', {}, planTime),
      h('small', {}, estimate, ' · ', 'Based on a typical task with your current model. Actual cost varies.'),
      share,
    ],
    action: connected ? 'Try once' : 'Open connections',
    submit: async () => { if (connected) result = await call('/api/crew/mail/try', { scope: info.scope }) },
  })
  if (!done) return
  if (!connected) { go('/connections'); return }
  if (result === undefined) return
  const { receipt, messages } = result
  const future = 'Future runs use your model. Only mail search is available across connected mailboxes. Your restrictions still apply.'
  /** @param {'plan' | 'helper' | 'skill'} action */
  async function save(action) {
    const title = action === 'plan' ? 'Schedule weekdays at 8 AM' : action === 'helper' ? 'Create a read-only bot' : 'Save skill'
    const saved = await ask({
      title, about: action === 'skill' ? 'Saving these steps adds no permissions or schedule.' : future,
      fields: [
        h('p.as-written', { dir: 'auto' }, pick.steps),
        action === 'skill' ? '' : h('small', {}, estimate),
        action === 'plan' ? [h('p', {}, planTime), h('small', {}, 'Review results in Activity. Pause or delete under Plans.')] : '',
        action === 'helper' ? h('label', {}, 'Daily limit in USD', h('input', { type: 'number', min: '0.01', step: '0.01', required: true, name: 'budget' })) : '',
      ],
      action: title, submit: form => call('/api/crew/mail/reuse', { receipt, action, budget: form.get('budget') }),
    })
    if (saved) toast(action === 'skill' ? 'Skill saved' : action === 'plan' ? 'Plan scheduled' : 'Bot created')
  }
  await chooseFrom({
    title: 'Inbox review',
    about: h('div.stack', {},
      h('small', {}, messages.length ? 'Possible replies first, based on wording. Check the messages before deciding.' : 'No unread messages.'),
      h('div.card', {}, messages.map(mail => row({
        title: h('span', { dir: 'auto' }, mail.subject), sub: h('small', { dir: 'auto' }, mail.from, ' · ', mail.when),
        lead: mail.possibleReply ? 'mail' : undefined, value: mail.possibleReply ? 'Possible reply' : '',
      }))),
      h('small', {}, 'Nothing was sent. Keep the method only if it helped.')),
    options: [
      info.saved ? undefined : ['book', 'Save skill', () => save('skill')],
      info.scheduled ? undefined : ['clock', 'Schedule weekdays at 8 AM', () => save('plan'), { sub: planTime }],
      info.delegated ? undefined : ['helpers', 'Create a read-only bot', () => save('helper')],
      ['copy', 'Preview a copy', () => copyTemplate(pick)],
    ],
  })
}

export function skillsPart() {
  let closed = false
  const list = h('div.card')
  const ready = h('div')
  const gone = goneRow('skill', () => refresh())

  /** @param {any} skill */
  async function editSkill(skill) {
    const isNew = skill.id === undefined
    /** @type {(() => unknown) | undefined} */
    let next
    const done = await ask({
      title: isNew ? 'New skill' : skill.name,
      fields: [
        h('div', {}, h('label', { for: 'skill-name' }, 'Name'), h('input', { id: 'skill-name', name: 'name', type: 'text', maxlength: 80, required: true, value: skill.name ?? '' })),
        h('div', {}, h('label', { for: 'skill-description' }, 'What it is for'), h('textarea', { id: 'skill-description', name: 'description', rows: 2, maxlength: 1000, placeholder: 'What it does and when it helps, in your own words. Nyx decides by this whether to use it.', value: skill.description ?? '' })),
        h('div', {}, h('label', { for: 'skill-steps' }, 'How it is done'), h('textarea', { id: 'skill-steps', name: 'steps', rows: 10, required: true, value: skill.steps ?? '' })),
        isNew ? '' : earlierButton('skill', skill.id, refresh),
        isNew ? '' : h('button.plain.danger', { type: 'button', onclick: (/** @type {any} */ event) => { next = () => ask({ title: `Delete "${skill.name}"?`, about: 'Nyx won\'t know this way of doing it any more. You can bring it back for 30 days.', action: 'Delete', danger: true, submit: () => call('/api/crew/playbook/forget', { id: skill.id }) }); leaveDialog(event) } }, 'Delete this skill'),
      ],
      action: 'Save',
      submit: form => call('/api/crew/playbook', { id: skill.id, name: form.get('name'), description: form.get('description'), steps: form.get('steps') }),
    })
    if (!done) await next?.()
    await refresh()
    await gone.refresh()
  }

  async function addSkill() {
    const file = h('input', { type: 'file', accept: '.md,.txt' })
    file.addEventListener('change', async () => {
      const [chosen] = file.files
      if (chosen !== undefined) await call('/api/crew/playbook/read', { file: (await chosen.text()).slice(0, 60_000) }).then(editSkill).catch(say)
    })
    await chooseFrom({
      title: 'New skill',
      about: 'It says how you want a kind of job done. Nyx follows it when it fits.',
      options: [
        ['chat', 'Explain in chat', () => startChat('I want to show you how I do something. Ask me about it step by step, then save it as a skill. It is about '), { sub: 'Describe the steps in your own words' }],
        ['edit', 'Write it yourself', () => editSkill({}), { sub: 'In your own words' }],
        ['file', 'Open a file', () => file.click(), { sub: 'A SKILL.md from Nyx or from another assistant' }],
      ],
    })
  }

  /** @param {any} change */
  const changeCard = change => h('div.row.wrap', {}, h('div.main', {}, h('b', {}, change.before === '' ? `Save skill "${change.name}"` : `Update skill "${change.name}"`),
    change.reason === '' ? '' : [h('small', { dir: 'auto' }, change.reason), h('small', {}, 'Read it before you take it. For that job Nyx may have read texts by others.')],
    change.before === '' ? h('div.compare', {}, h('p.as-written', { dir: 'auto' }, change.description), h('p.as-written', { dir: 'auto' }, change.steps)) : compare(change.before, change.after)),
    h('div.buttons', {}, [true, false].map(accept => h(`button.small${accept ? '.primary' : ''}`, { type: 'button', onclick: () => call('/api/crew/playbook/decide', { id: change.id, accept }).then(refresh, say) }, accept ? 'Take it' : change.reason ? 'Don’t suggest this skill again' : 'No'))))

  const guarded = (/** @type {() => Promise<unknown>} */ work) => () => { work().catch(say) }

  let revision = 0
  async function refresh() {
    const request = ++revision
    try {
      await load('/api/crew', (data) => {
        if (closed || request !== revision) return
        list.replaceChildren(...data.changes.map(changeCard), ...data.playbooks.map((/** @type {any} */ item) => h('button.row', { type: 'button', onclick: guarded(() => editSkill(item)) },
          h('span.main', {}, h('b.short', { dir: 'auto' }, item.name), h('small.short', { dir: 'auto' }, item.description)), icon('arrow'))))
        const open = data.picks.filter((/** @type {Template} */ pick) => typeof pick.steps === 'string' && (pick.id === 'mail' || !pick.isAdded))
        const expanded = ready.querySelector('details')?.open === true
        ready.replaceChildren(open.length === 0 ? '' : h('details', { open: expanded }, h('summary.button', {}, 'Browse templates'),
          group('Ready to take', open.map((/** @type {Template} */ pick) => row({
            title: pick.name, sub: pick.about, lead: pick.id === 'mail' ? 'mail' : 'book',
            onclick: guarded(async () => { await preview(pick); await refresh() }),
          })))))
        if (list.childElementCount === 0) list.append(nothing('None yet. Show Nyx how you do something, and Nyx does it your way from then on.'))
      })
    } catch (error) {
      if (!closed && request === revision && !(error instanceof OfflineError)) say(error)
    }
  }
  // The owner can arrive while a bot is still proposing a change. Refresh
  // the list after its tools finish, without replacing an open editor.
  const offRun = live.on('agent:run', run => { if (run.endedAt && run.toolCalls) void refresh() })
  const offOnline = live.on('online', online => { if (online) void refresh() })
  void refresh()
  return {
    el: h('div.stack', {}, h('section.group', { id: 'skills' }, h('div.label', {}, h('h2', {}, 'How you want things done'), h('button.small', { type: 'button', onclick: guarded(addSkill) }, 'New skill')), list,
      h('p.note', {}, 'Nyx follows one when it fits, and now and then offers to keep how a job went.')), gone.el, ready),
    close() { closed = true; offRun(); offOnline() },
  }
}

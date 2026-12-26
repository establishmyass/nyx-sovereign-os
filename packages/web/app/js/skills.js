/** Skills: how the owner wants a kind of job done, step by step. */

import { OfflineError, call, load } from './api.js'
import { ask, chooseFrom, h, icon, leaveDialog, say, toast } from './dom.js'
import { startChat } from './home.js'
import { t } from './i18n.js'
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

/** @param {(count: number) => void} [onCount] how many she has, each time that is known */
export function skillsPart(onCount) {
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
        h('div', {}, h('label', { for: 'skill-description' }, 'What it is for'), h('textarea', { id: 'skill-description', name: 'description', rows: 2, maxlength: 1000, placeholder: 'What it does and when it helps, in your own words. She decides by this whether to use it.', value: skill.description ?? '' })),
        h('div', {}, h('label', { for: 'skill-steps' }, 'How it is done'), h('textarea', { id: 'skill-steps', name: 'steps', rows: 10, required: true, value: skill.steps ?? '' })),
        isNew ? '' : earlierButton('skill', skill.id, refresh),
        isNew ? '' : h('button.plain.danger', { type: 'button', onclick: (/** @type {any} */ event) => { next = () => ask({ title: `Delete "${skill.name}"?`, about: 'She won\'t know this way of doing it any more. You can bring it back for 30 days.', action: 'Delete', danger: true, submit: () => call('/api/crew/playbook/forget', { id: skill.id }) }); leaveDialog(event) } }, 'Delete this skill'),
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
      about: 'It says how you want a kind of job done. She follows it when it fits.',
      options: [
        ['chat', 'Show her in a chat', () => startChat('I want to show you how I do something. Ask me about it step by step, then save it as a skill. It is about '), { sub: 'She asks, and writes it down' }],
        ['edit', 'Write it yourself', () => editSkill({}), { sub: 'In your own words' }],
        ['file', 'Open a file', () => file.click(), { sub: 'A SKILL.md from her or from another assistant' }],
      ],
    })
  }

  /** @param {any} change */
  const changeCard = change => h('div.row.wrap', {}, h('div.main', {}, h('b', {}, change.before === '' ? `She would like to keep "${change.name}"` : `She wants to change "${change.name}"`),
    change.reason === '' ? '' : [h('small', { dir: 'auto' }, change.reason), h('small', {}, 'Read it before you take it. For that job she may have read texts by others.')],
    change.before === '' ? h('div.compare', {}, h('p.as-written', { dir: 'auto' }, change.description), h('p.as-written', { dir: 'auto' }, change.steps)) : compare(change.before, change.after)),
    h('div.buttons', {}, [true, false].map(accept => h(`button.small${accept ? '.primary' : ''}`, { type: 'button', onclick: () => call('/api/crew/playbook/decide', { id: change.id, accept }).then(refresh, say) }, accept ? 'Take it' : 'No'))))

  const guarded = (/** @type {() => Promise<unknown>} */ work) => () => { work().catch(say) }

  async function refresh() {
    try {
      await load('/api/crew', (data) => {
        if (closed) return
        onCount?.(data.playbooks.length)
        list.replaceChildren(...data.changes.map(changeCard), ...data.playbooks.map((/** @type {any} */ item) => h('button.row', { type: 'button', onclick: guarded(() => editSkill(item)) },
          h('span.main', {}, h('b.short', { dir: 'auto' }, item.name), h('small.short', { dir: 'auto' }, item.description)), icon('arrow'))))
        const open = data.picks.filter((/** @type {any} */ pick) => !pick.isAdded)
        ready.replaceChildren(open.length === 0 ? '' : group('Ready to take', open.map((/** @type {any} */ pick) => row({ title: pick.name, sub: pick.about, lead: 'plus', end: '', onclick: guarded(async () => {
          await call('/api/crew/skill/take', { id: pick.id })
          toast(`She knows "${t(pick.name)}" now.`)
          await refresh()
        }) })), { note: 'Take one, then change it as you like.' }))
        if (list.childElementCount === 0) list.append(nothing('None yet. Show her how you do something, and she does it your way from then on.'))
      })
    } catch (error) {
      if (!(error instanceof OfflineError)) say(error)
    }
  }
  void refresh()
  return {
    el: h('div.stack', {}, h('section.group', { id: 'skills' }, h('div.label', {}, h('h2', {}, 'How you want things done'), h('button.small', { type: 'button', onclick: guarded(addSkill) }, 'New skill')), list,
      h('p.note', {}, 'She follows one when it fits, and now and then offers to keep how a job went.')), gone.el, ready),
    close() { closed = true },
  }
}

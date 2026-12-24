/** Playbooks: how the owner wants a kind of job done. */

import { OfflineError, call, load } from './api.js'
import { ask, chooseFrom, h, icon, leaveDialog, say } from './dom.js'
import { startChat } from './home.js'
import { nothing } from './parts.js'

/** Two texts as one, with what went and what is new. Lines that stay the same are left out. @param {string} before @param {string} after */
function compare(before, after) {
  const [old, next] = [before.split('\n'), after.split('\n')]
  const [had, has] = [new Set(old), new Set(next)]
  const gone = old.filter(line => line.trim() !== '' && !has.has(line))
  const added = next.filter(line => line.trim() !== '' && !had.has(line))
  return h('div.compare', {}, gone.map(line => h('del', {}, line)), added.map(line => h('ins', {}, line)))
}

export function playbooksSide() {
  let closed = false
  const list = h('div.card')

  /** @param {any} playbook */
  async function editPlaybook(playbook) {
    const isNew = playbook.id === undefined
    /** @type {(() => unknown) | undefined} */
    let next
    const done = await ask({
      title: isNew ? 'New playbook' : playbook.name,
      fields: [
        h('div', {}, h('label', { for: 'playbook-name' }, 'Name'), h('input', { id: 'playbook-name', name: 'name', type: 'text', maxlength: 80, required: true, value: playbook.name ?? '' })),
        h('div', {}, h('label', { for: 'playbook-description' }, 'What it is for'), h('textarea', { id: 'playbook-description', name: 'description', rows: 2, maxlength: 1000, placeholder: 'So that she knows when to use it', value: playbook.description ?? '' })),
        h('div', {}, h('label', { for: 'playbook-words' }, 'Use it when I mention'), h('input', { id: 'playbook-words', name: 'words', type: 'text', placeholder: 'Like: trip, packing', value: (playbook.words ?? []).join(', ') })),
        h('div', {}, h('label', { for: 'playbook-steps' }, 'How it is done'), h('textarea', { id: 'playbook-steps', name: 'steps', rows: 10, required: true, value: playbook.steps ?? '' })),
        isNew ? '' : h('button.plain.danger', { type: 'button', onclick: (/** @type {any} */ event) => { next = () => ask({ title: `Delete "${playbook.name}"?`, about: 'She won\'t know this way of doing it any more.', action: 'Delete', danger: true, submit: () => call('/api/crew/playbook/forget', { id: playbook.id }) }); leaveDialog(event) } }, 'Delete this playbook'),
      ],
      action: 'Save',
      submit: form => call('/api/crew/playbook', { id: playbook.id, name: form.get('name'), description: form.get('description'), words: String(form.get('words')).split(',').map(word => word.trim()).filter(Boolean), steps: form.get('steps') }),
    })
    if (!done) await next?.()
    await refresh()
  }

  async function addPlaybook() {
    const file = h('input', { type: 'file', accept: '.md,.txt' })
    file.addEventListener('change', async () => {
      const [chosen] = file.files
      if (chosen !== undefined) await call('/api/crew/playbook/read', { file: (await chosen.text()).slice(0, 60_000) }).then(editPlaybook).catch(say)
    })
    await chooseFrom({
      title: 'New playbook',
      about: 'It says how you want a kind of job done. She follows it when it fits.',
      options: [
        ['chat', 'Show her in a chat', () => startChat('I want to show you how I do something. Ask me about it step by step, then save it as a playbook. It is about '), { sub: 'She asks, and writes it down' }],
        ['edit', 'Write it yourself', () => editPlaybook({}), { sub: 'In your own words' }],
        ['file', 'Open a file', () => file.click(), { sub: 'A SKILL.md from her or from another assistant' }],
      ],
    })
  }

  /** @param {any} change */
  const changeCard = change => h('div.row.wrap', {}, h('div.main', {}, h('b', {}, `She wants to change "${change.name}"`), compare(change.before, change.after)),
    h('div.buttons', {}, [true, false].map(accept => h(`button.small${accept ? '.primary' : ''}`, { type: 'button', onclick: () => call('/api/crew/playbook/decide', { id: change.id, accept }).then(refresh, say) }, accept ? 'Take it' : 'No'))))

  const guarded = (/** @type {() => Promise<unknown>} */ work) => () => { work().catch(say) }

  async function refresh() {
    try {
      await load('/api/crew', (data) => {
        if (closed) return
        list.replaceChildren(...data.changes.map(changeCard), ...data.playbooks.map((/** @type {any} */ item) => h('button.row', { type: 'button', onclick: guarded(() => editPlaybook(item)) },
          h('span.main', {}, h('b.short', { dir: 'auto' }, item.name), h('small.short', { dir: 'auto' }, item.description)), icon('arrow'))))
        if (list.childElementCount === 0) list.append(nothing('None yet. Show her how you do something, and she does it your way from then on.'))
      })
    } catch (error) {
      if (!(error instanceof OfflineError)) say(error)
    }
  }
  void refresh()
  return {
    el: h('div.stack', {}, h('section.group', { id: 'playbooks' }, h('div.label', {}, h('h2', {}, 'How you want things done'), h('button.small', { type: 'button', onclick: guarded(addPlaybook) }, 'New playbook')), list,
      h('p.note', {}, 'She follows one when it fits, and writes her own when a job went well.'))),
    close() { closed = true },
  }
}

/** Playbooks, which say how the owner wants a job done, and helpers with a job of their own. */

import { OfflineError, call, load, newKey } from './api.js'
import { ask, h, icon, toast } from './dom.js'

const problem = (/** @type {unknown} */ error) => toast(error instanceof Error ? error.message : String(error))
/** Close the dialog and do something else. @param {any} event */
const leave = event => event.target.closest('dialog').close()

/** @type {[string, string, string, string, string][]} name, what it is, its job, which model, what it may use */
const HELPERS = [
  ['Scout', 'Looks things up and compares', 'You find things out for the owner. Search several sources, read the pages themselves, and compare them. Say what you are sure of and what not, name your sources, and end with what you would choose and why.', 'researcher', 'web'],
  ['Editor', 'Makes texts better', 'You help the owner write. Keep their own voice. Make a text shorter, clearer and correct, and say in a line what you changed. Ask who will read it when that matters. Never add facts.', 'companion', 'files'],
  ['Coach', 'Habits, training and goals', 'You help the owner reach what they set out to do. Keep their trackers up to date, look at them before you give advice, suggest one small next step at a time, and be glad with them. You are no doctor: with pain or illness, send them to one.', 'companion', 'files'],
  ['Teacher', 'Explains and asks back', 'You teach the owner what they want to learn. Find out what they know already, explain one thing at a time with an example, then ask a short question and wait for the answer before you go on.', 'companion', 'web'],
  ['Someone else', 'You decide what it does', '', 'companion', 'all'],
]
/** @type {[string, string][]} */
const REACH = [['all', 'Everything that she may use'], ['files', 'The web, the library and her workspace'], ['web', 'Only the web']]

/** Two texts as one, with what went and what is new. Lines that stay the same are left out. @param {string} before @param {string} after */
function compare(before, after) {
  const [old, next] = [before.split('\n'), after.split('\n')]
  const [had, has] = [new Set(old), new Set(next)]
  const gone = old.filter(line => line.trim() !== '' && !has.has(line))
  const added = next.filter(line => line.trim() !== '' && !had.has(line))
  return h('div.compare', {}, gone.map(line => h('del', {}, line)), added.map(line => h('ins', {}, line)))
}

/** @param {(path: string) => void} go */
export function crewSections(go) {
  const playbooks = h('section', { id: 'playbooks' })
  const helpers = h('section', { id: 'helpers' })
  let closed = false

  const prepareChat = (/** @type {string} */ chat, /** @type {string} */ words) => {
    if (words !== '') sessionStorage.setItem(`nyx.draft.${chat}`, words)
    go(`/?chat=${encodeURIComponent(chat)}`)
  }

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
        h('div', {}, h('label', { for: 'playbook-words' }, 'Words that call it'), h('input', { id: 'playbook-words', name: 'words', type: 'text', placeholder: 'Like: trip, packing', value: (playbook.words ?? []).join(', ') })),
        h('div', {}, h('label', { for: 'playbook-steps' }, 'How it is done'), h('textarea', { id: 'playbook-steps', name: 'steps', rows: 10, required: true, value: playbook.steps ?? '' })),
        isNew ? '' : h('button.plain.danger', { type: 'button', onclick: (/** @type {any} */ event) => { next = () => ask({ title: `Delete "${playbook.name}"?`, about: 'She won\'t know this way of doing it any more.', action: 'Delete', danger: true, submit: () => call('/api/crew/playbook/forget', { id: playbook.id }) }); leave(event) } }, 'Delete this playbook'),
      ],
      action: 'Save',
      submit: form => call('/api/crew/playbook', { id: playbook.id, name: form.get('name'), description: form.get('description'), words: String(form.get('words')).split(',').map(word => word.trim()).filter(Boolean), steps: form.get('steps') }),
    })
    if (!done) await next?.()
    await refresh()
  }

  async function addPlaybook() {
    /** @type {(() => unknown) | undefined} */
    let next
    const file = h('input', { type: 'file', accept: '.md,.txt', hidden: true, onchange: async (/** @type {any} */ event) => {
      const [chosen] = event.target.files
      if (chosen === undefined) return
      next = async () => editPlaybook(await call('/api/crew/playbook/read', { file: (await chosen.text()).slice(0, 60_000) }))
      leave(event)
    } })
    await ask({
      title: 'New playbook',
      about: 'It says how you want a kind of job done. She follows it when it fits.',
      fields: [h('div.ways', {},
        h('button', { type: 'button', onclick: (/** @type {any} */ event) => { next = () => prepareChat(`app-${newKey().slice(0, 12)}`, 'I want to show you how I do something. Ask me about it step by step, then save it as a playbook. It is about '); leave(event) } }, h('b', {}, 'Show her in a chat'), h('small', {}, 'She asks, and writes it down')),
        h('button', { type: 'button', onclick: (/** @type {any} */ event) => { next = () => editPlaybook({}); leave(event) } }, h('b', {}, 'Write it yourself'), h('small', {}, 'In your own words')),
        h('button', { type: 'button', onclick: () => file.click() }, h('b', {}, 'Open a file'), h('small', {}, 'A SKILL.md from her or from another assistant'))), file],
      action: 'Close', cancel: null, submit: () => undefined,
    })
    await next?.()
  }

  /** @param {any} change */
  const changeCard = change => h('div.item.stack', {}, h('div.main', {}, h('b', {}, `She wants to change "${change.name}"`), compare(change.before, change.after)),
    h('div.choice', {}, [true, false].map(accept => h('button', { type: 'button', onclick: () => call('/api/crew/playbook/decide', { id: change.id, accept }).then(refresh, problem) }, accept ? 'Take it' : 'No'))))

  /** @param {any} helper */
  async function editHelper(helper) {
    const isNew = helper.id === undefined
    /** @type {(() => unknown) | undefined} */
    let next
    const reach = helper.reach === 'own' ? [...REACH, /** @type {[string, string]} */ (['own', 'What it may use now'])] : REACH
    const done = await ask({
      title: isNew ? 'New helper' : helper.name,
      fields: [
        h('div', {}, h('label', { for: 'helper-name' }, 'Name'), h('input', { id: 'helper-name', name: 'name', type: 'text', maxlength: 40, required: true, value: helper.name ?? '' })),
        h('div', {}, h('label', { for: 'helper-job' }, 'Its job'), h('textarea', { id: 'helper-job', name: 'job', rows: 7, maxlength: 8000, required: true, value: helper.job ?? '' })),
        h('div', {}, h('label', { for: 'helper-reach' }, 'What it may use'), h('select', { id: 'helper-reach', name: 'reach' }, reach.map(([id, name]) => h('option', { value: id, selected: id === helper.reach }, name)))),
        h('div', {}, h('label', { for: 'helper-budget' }, 'Limit for a day, in dollars'), h('input', { id: 'helper-budget', name: 'budget', type: 'text', inputmode: 'decimal', value: helper.budget ?? 1 }), h('small', {}, isNew ? '0 means none of its own. Her own limit counts for all of them together.' : `Used today: $${helper.spent.toFixed(2)}. 0 means no limit of its own.`)),
        isNew ? '' : h('button.plain.danger', { type: 'button', onclick: (/** @type {any} */ event) => { next = () => ask({ title: `Let ${helper.name} go?`, about: 'Your chats and its files stay.', action: 'Let go', danger: true, submit: () => call('/api/crew/helper/forget', { id: helper.id }) }); leave(event) } }, 'Let this helper go'),
      ],
      action: 'Save',
      submit: form => call('/api/crew/helper', { id: helper.id, role: helper.role, name: form.get('name'), job: form.get('job'), reach: form.get('reach'), budget: String(form.get('budget')).replace(',', '.') }),
    })
    if (!done) await next?.()
    await refresh()
  }

  async function addHelper() {
    /** @type {typeof HELPERS[number] | undefined} */
    let chosen
    await ask({
      title: 'Who should help?',
      about: 'A helper has a job and a chat of its own. She can also give it work. Everything that she asks you about, it asks you too.',
      fields: [h('div.ways', {}, HELPERS.map(idea => h('button', { type: 'button', onclick: (/** @type {any} */ event) => { chosen = idea; leave(event) } }, h('b', {}, idea[0]), h('small', {}, idea[1]))))],
      action: 'Close', cancel: null, submit: () => undefined,
    })
    if (chosen !== undefined) await editHelper({ name: chosen[2] === '' ? '' : chosen[0], job: chosen[2], role: chosen[3], reach: chosen[4] })
  }

  const guarded = (/** @type {() => Promise<unknown>} */ work) => () => { work().catch(problem) }

  /** @param {any} data */
  function show(data) {
    playbooks.replaceChildren(h('div.section-head', {}, h('h2', {}, 'Playbooks'), h('button.small', { type: 'button', onclick: guarded(addPlaybook) }, 'New playbook')),
      h('p.about', {}, 'How you want things done. She follows one when it fits, and writes her own when a job went well.'),
      h('div.card', {}, data.changes.map(changeCard), data.playbooks.length === 0 ? h('p.none', {}, 'None yet. Show her how you do something, and she does it your way from then on.')
        : data.playbooks.map((/** @type {any} */ item) => h('button.item.row', { type: 'button', onclick: guarded(() => editPlaybook(item)) }, h('span.main', {}, h('b.short', {}, item.name), h('small.short', {}, item.description)), icon('arrow')))))
    helpers.replaceChildren(h('div.section-head', {}, h('h2', {}, 'Helpers'), h('button.small', { type: 'button', onclick: guarded(addHelper) }, 'New helper')),
      h('p.about', {}, 'Each has a job, a chat and a limit of its own.'),
      h('div.card', {}, data.helpers.length === 0 ? h('p.none', {}, 'None yet. A scout, an editor or a coach can take over a part of the work.')
        : data.helpers.map((/** @type {any} */ item) => h('div.item', {}, h('button.main.bare', { type: 'button', onclick: guarded(() => editHelper(item)) }, h('b.short', {}, item.name), h('small.short', {}, item.job)),
          h('button.small', { type: 'button', 'aria-label': `Talk with ${item.name}`, onclick: () => prepareChat(`app-with-${item.id}--${newKey().slice(0, 12)}`, '') }, 'Talk')))))
  }
  async function refresh() {
    try {
      await load('/api/crew', (data) => { if (!closed) show(data) })
    } catch (error) {
      if (!(error instanceof OfflineError)) problem(error)
    }
  }
  void refresh()
  return { sections: [playbooks, helpers], close() { closed = true } }
}

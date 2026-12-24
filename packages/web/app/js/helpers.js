/** Helpers: each has a face, a job, a chat and a limit of its own. */

import { OfflineError, call, load } from './api.js'
import { home, loadHome, onHome, plain } from './chats.js'
import { ask, buzz, go, h, icon, say, shortWhen, toast } from './dom.js'
import { face } from './face.js'
import { startChat } from './home.js'
import { t } from './i18n.js'
import { freshLook, lookPicker } from './look.js'
import { bar, group, nothing, page, row, selectRow, textRow } from './parts.js'

/** @type {[string, string, string, string, string, string][]} name, what it is, its job, which model, what it may use, its animal */
const IDEAS = [
  ['Scout', 'Looks things up and compares', 'You find things out for the owner. Search several sources, read the pages themselves, and compare them. Say what you are sure of and what not, name your sources, and end with what you would choose and why.', 'researcher', 'web', 'circle'],
  ['Editor', 'Makes texts better', 'You help the owner write. Keep their own voice. Make a text shorter, clearer and correct, and say in a line what you changed. Ask who will read it when that matters. Never add facts.', 'companion', 'files', 'crystal'],
  ['Coach', 'Habits, training and goals', 'You help the owner reach what they set out to do. Keep their trackers up to date, look at them before you give advice, suggest one small next step at a time, and be glad with them. You are no doctor: with pain or illness, send them to one.', 'companion', 'files', 'capsule'],
  ['Teacher', 'Explains and asks back', 'You teach the owner what they want to learn. Find out what they know already, explain one thing at a time with an example, then ask a short question and wait for the answer before you go on.', 'companion', 'web', 'squircle'],
]
/** @type {[string, string][]} */
const REACH = [['all', 'Everything she may use'], ['files', 'Web, library and files'], ['web', 'Only the web']]

export function helpersScreen() {
  const params = new URLSearchParams(location.search)
  const id = params.get('id')
  return params.has('new') ? create() : id === null ? all() : one(id)
}

function all() {
  let closed = false
  const list = h('div.helpers')
  const view = page({ title: 'Helpers', about: 'Each has a job and a chat of its own. She can give them work too.', right: h('a.icon.round', { href: '/helpers?new=1', data: { nav: '1' }, 'aria-label': 'New helper', title: 'New helper' }, icon('plus')) }, list)
  const refresh = async () => {
    try {
      await load('/api/crew', ({ helpers }) => {
        if (closed) return
        list.replaceChildren(...helpers.map((/** @type {any} */ helper) => {
          const last = home.chats.find(chat => chat.helper === helper.id)
          return h('a.chat', { href: `/helpers?id=${encodeURIComponent(helper.id)}`, data: { nav: '1' } }, face(52, helper.look), h('span.main', {},
            h('span.top', {}, h('b', { dir: 'auto' }, helper.name), last === undefined ? '' : h('time', {}, shortWhen(last.updatedAt))), h('small', { dir: 'auto' }, last?.words ? plain(last.words) : helper.job)))
        }))
        if (helpers.length === 0) {
          list.append(h('div.empty', {}, h('div.crowd', {}, IDEAS.slice(0, 3).map(([, , , , , shape], i) => face(64, { shape, color: ['arctic', 'amber', 'sakura'][i], expression: 'curious', accessory: 'none' }))),
            h('h2', {}, 'Nobody here yet'), h('p', {}, 'A scout, an editor or a coach can take over a part of the work.'), h('a.button.primary', { href: '/helpers?new=1', data: { nav: '1' } }, 'New helper')))
        }
      })
    } catch (error) {
      if (!(error instanceof OfflineError)) say(error)
      else if (list.childElementCount === 0) list.append(nothing('Your helpers need a connection the first time.'))
    }
  }
  const off = onHome(refresh)
  void refresh()
  return { el: view.el, close() { closed = true; off() } }
}

function create() {
  const draft = /** @type {any} */ (freshLook(home.helpers.map(helper => helper.look)))
  let hasOwnAnimal = false
  const picker = lookPicker(draft, () => { hasOwnAnimal = true })
  const name = h('input.name-field', { type: 'text', maxlength: 40, placeholder: 'Name', 'aria-label': 'Name', autocomplete: 'off', oninput: () => check() })
  const job = h('textarea', { rows: 4, maxlength: 8000, placeholder: 'What should it do for you?', 'aria-label': 'Its job', oninput: () => check() })
  let role = 'companion'
  let reach = 'all'
  const ideas = h('div.chips', { role: 'group', 'aria-label': 'Ideas for a job' }, IDEAS.map(([title, about, words, itsRole, itsReach, shape]) => h('button', { type: 'button', title: about, onclick: (/** @type {any} */ event) => {
    for (const other of ideas.children) other.setAttribute('aria-pressed', String(other === event.currentTarget))
    if (name.value.trim() === '' || IDEAS.some(idea => t(idea[0]) === name.value)) name.value = t(title)
    job.value = t(words)
    role = itsRole
    reach = itsReach
    if (!hasOwnAnimal) { draft.shape = shape; picker.draw() }
    check()
  }, 'aria-pressed': 'false' }, title)))
  const button = h('button.primary.wide', { type: 'button', onclick: async () => {
    button.disabled = true
    try {
      const { id } = await call('/api/crew/helper', { name: name.value, job: job.value, role, reach, budget: 1, look: draft })
      buzz()
      await loadHome()
      history.replaceState(history.state, '', `/helpers?id=${encodeURIComponent(id)}`)
      startChat('', { helper: id })
    } catch (error) {
      say(error)
      check()
    }
  } }, 'Create')
  const check = () => { button.disabled = name.value.trim() === '' || job.value.trim() === '' }
  check()
  return {
    el: h('div.scroll.create', {}, bar({ title: h('span', {}, 'New helper'), back: '/helpers' }), h('div.page', {}, picker.preview, name, picker.animals, picker.moons,
      h('section.group', {}, h('div.label', {}, h('h2', {}, 'Its job')), ideas, job, h('p.note', {}, 'It starts with a limit of $1 a day. Everything that she asks you about, it asks you too.')),
      picker.more), h('div.foot', {}, button)),
    close() { /* Nothing goes on here. */ },
  }
}

/** @param {string} id */
function one(id) {
  let closed = false
  const body = h('div.page.her-page')
  const el = h('div.scroll', {}, bar({ back: '/helpers' }), body)
  let shown = ''

  /** @param {any} helper */
  function show(helper) {
    const save = async (/** @type {any} */ patch) => {
      Object.assign(helper, patch)
      await call('/api/crew/helper', { id: helper.id, name: helper.name, job: helper.job, role: helper.role, reach: helper.reach, budget: String(helper.budget).replace(',', '.'), ...(patch.look === undefined ? {} : { look: helper.look }) })
      title.textContent = helper.name
      void loadHome()
    }
    const title = h('h1', { dir: 'auto' }, helper.name)
    const chats = home.chats.filter(chat => chat.helper === helper.id)
    const job = h('textarea', { rows: 5, maxlength: 8000, 'aria-label': 'Its job', onchange: () => save({ job: job.value.trim() }).then(() => toast('Saved'), say), value: helper.job })
    const changeLook = async () => {
      const draft = { ...helper.look }
      const picker = lookPicker(draft)
      if (await ask({ title: 'Change its look', fields: [picker.preview, picker.animals, picker.moons, picker.more], action: 'Save', submit: () => save({ look: draft }) })) show(helper)
    }
    const letGo = async () => {
      const done = await ask({ title: `Let ${helper.name} go?`, about: 'Your chats and its files stay.', action: 'Let go', danger: true, submit: () => call('/api/crew/helper/forget', { id: helper.id }) })
      if (done) { await loadHome(); go('/helpers') }
    }
    body.replaceChildren(
      h('header.profile', {}, h('button.look', { type: 'button', 'aria-label': 'Change its look', title: 'Change its look', onclick: changeLook }, face(104, helper.look), h('span.pen', {}, icon('edit'))), title, h('p', {}, 'Your helper'),
        h('button.primary', { type: 'button', 'aria-label': `Talk with ${helper.name}`, onclick: () => { const [last] = chats; if (last === undefined) startChat('', { helper: helper.id }); else go(`/?chat=${encodeURIComponent(last.id)}`) } }, 'Talk')),
      h('section.group', {}, h('div.label', {}, h('h2', {}, 'Its job')), h('div.card.write-card', {}, job)),
      group('', [
        textRow({ title: 'Name', id: 'helper-name', value: helper.name, change: name => save({ name }) }),
        selectRow({ title: 'May use', label: 'What it may use', options: helper.reach === 'own' ? [...REACH, ['own', 'What it may use now']] : REACH, value: helper.reach, change: reach => save({ reach }) }),
        textRow({ title: 'Limit for a day, in dollars', id: 'helper-budget', value: String(helper.budget), change: budget => save({ budget }) }),
      ], { note: `Used today: $${helper.spent.toFixed(2)}. 0 means no limit of its own.` }),
      chats.length === 0 ? '' : h('section.group', {}, h('div.label', {}, h('h2', {}, 'Your chats'), h('button.small', { type: 'button', onclick: () => startChat('', { helper: helper.id }) }, 'New chat')),
        h('div.card', {}, chats.map(chat => row({ title: chat.title, sub: plain(chat.words), value: shortWhen(chat.updatedAt), href: `/?chat=${encodeURIComponent(chat.id)}` })))),
      group('', [row({ title: 'Let this helper go', danger: true, onclick: letGo })]),
    )
  }
  const refresh = async () => {
    try {
      await load('/api/crew', ({ helpers }, fresh) => {
        const helper = helpers.find((/** @type {any} */ item) => item.id === id)
        if (closed) return
        if (helper === undefined) { if (fresh) go('/helpers'); return }
        // Something new would overwrite a field that is being filled in.
        const now = JSON.stringify([helper, home.chats.filter(chat => chat.helper === id)])
        if (now === shown || body.contains(document.activeElement) && /^(?:INPUT|TEXTAREA)$/.test(document.activeElement?.tagName ?? '')) return
        shown = now
        show(helper)
      })
    } catch (error) {
      if (!(error instanceof OfflineError)) say(error)
      else if (body.childElementCount === 0) body.append(nothing('Your helpers need a connection the first time.'))
    }
  }
  const off = onHome(refresh)
  void refresh()
  return { el, close() { closed = true; off() } }
}


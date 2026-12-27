/** Helpers: each has a face, a job, a chat and a limit of its own. */

import { OfflineError, call, load } from './api.js'
import { home, loadHome, onHome, plain } from './chats.js'
import { ask, buzz, go, h, icon, say, shortWhen, toast } from './dom.js'
import { face } from './face.js'
import { startChat } from './home.js'
import { t } from './i18n.js'
import { JOBS, jobLine } from './jobs.js'
import { freshLook, lookPicker } from './look.js'
import { bar, group, nothing, page, row, selectRow, textRow } from './parts.js'
import { stepName } from './turn.js'

/** @type {[string, string][]} */
const REACH = [['all', 'Everything she may use'], ['files', 'Web, library and files'], ['web', 'Only the web']]
/** @type {[string, string][]} */
const THINKS = [['usual', 'As usual'], ['strong', 'Harder, for more money']]

export function helpersScreen() {
  const params = new URLSearchParams(location.search)
  const id = params.get('id')
  return params.has('new') ? create() : id === null ? all() : one(id)
}

function all() {
  let closed = false
  const list = h('div.helpers')
  const view = page({ title: 'Helpers', about: 'Each has a job and a chat of its own. She can give them work too. In a chat with her, begin with @ and a name, and that helper answers there.', back: '/', right: h('a.icon.round', { href: '/helpers?new=1', data: { nav: '1' }, 'aria-label': 'New helper', title: 'New helper' }, icon('plus')) }, list)
  const refresh = async () => {
    try {
      await load('/api/crew', ({ helpers }) => {
        if (closed) return
        list.replaceChildren(...helpers.map((/** @type {any} */ helper) => {
          const last = home.chats.find(chat => chat.helper === helper.id)
          return h('a.chat', { href: `/helpers?id=${encodeURIComponent(helper.id)}`, data: { nav: '1' } }, face(52, helper.look), h('span.main', {},
            h('span.top', {}, h('b', { dir: 'auto' }, helper.name), last === undefined ? '' : h('time', {}, shortWhen(last.updatedAt))), h('small', { dir: 'auto' }, last?.words ? plain(last.words) : jobLine(helper.job))))
        }))
        if (helpers.length === 0) {
          list.append(h('div.empty', {}, h('div.crowd', {}, JOBS.slice(0, 3).map(([, , , , , shape], i) => face(64, { shape, color: ['arctic', 'amber', 'sakura'][i], expression: 'curious', accessory: 'none' }))),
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
  let hasOwnShape = false
  const picker = lookPicker(draft, () => { hasOwnShape = true })
  const name = h('input.name-field', { type: 'text', maxlength: 40, placeholder: 'Name', 'aria-label': 'Name', autocomplete: 'off', oninput: () => check() })
  const job = h('textarea', { rows: 4, maxlength: 8000, placeholder: 'What should it do for you?', 'aria-label': 'Its job', oninput: () => check() })
  let thinks = 'usual'
  let reach = 'all'
  const ideas = h('div.chips', { role: 'group', 'aria-label': 'Ideas for a job' }, JOBS.map(([title, about, words, itsThinking, itsReach, shape]) => h('button', { type: 'button', title: about, onclick: (/** @type {any} */ event) => {
    for (const other of ideas.children) other.setAttribute('aria-pressed', String(other === event.currentTarget))
    if (name.value.trim() === '' || JOBS.some(idea => t(idea[0]) === name.value)) name.value = t(title)
    job.value = t(words)
    thinks = itsThinking
    reach = itsReach
    if (!hasOwnShape) { draft.shape = shape; picker.draw() }
    check()
  }, 'aria-pressed': 'false' }, title)))
  const button = h('button.primary.wide', { type: 'button', onclick: async () => {
    button.disabled = true
    try {
      const { id } = await call('/api/crew/helper', { name: name.value, job: job.value, thinks, reach, budget: 1, look: draft })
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
    el: h('div.scroll.create', {}, bar({ title: h('span', {}, 'New helper'), back: '/helpers' }), h('div.page', {}, picker.preview, name, picker.shapes, picker.colors,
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
      await call('/api/crew/helper', { id: helper.id, name: helper.name, job: helper.job, thinks: helper.thinks, reach: helper.reach, budget: String(helper.budget).replace(',', '.'), ...(patch.look === undefined ? {} : { look: helper.look }) })
      title.textContent = helper.name
      void loadHome()
    }
    const title = h('h1', { dir: 'auto' }, helper.name)
    const chats = home.chats.filter(chat => chat.helper === helper.id)
    const job = h('textarea', { rows: 5, maxlength: 8000, 'aria-label': 'Its job', onchange: () => save({ job: job.value.trim() }).then(() => toast('Saved'), say), value: helper.job })
    const changeLook = async () => {
      const draft = { ...helper.look }
      const picker = lookPicker(draft)
      if (await ask({ title: 'Change its look', fields: [picker.preview, picker.shapes, picker.colors, picker.more], action: 'Save', submit: () => save({ look: draft }) })) show(helper)
    }
    const letGo = async () => {
      const done = await ask({ title: `Let ${helper.name} go?`, about: 'Your chats and its files stay.', action: 'Let go', danger: true, submit: () => call('/api/crew/helper/forget', { id: helper.id }) })
      if (done) { await loadHome(); go('/helpers') }
    }
    body.replaceChildren(
      h('header.profile', {}, h('div.look', {}, face(104, helper.look), h('button.pen', { type: 'button', 'aria-label': 'Change its look', title: 'Change its look', onclick: changeLook }, icon('edit'))), title, h('p', {}, 'Your helper'),
        h('button.primary', { type: 'button', 'aria-label': `Talk with ${helper.name}`, onclick: () => { const [last] = chats; if (last === undefined) startChat('', { helper: helper.id }); else go(`/?chat=${encodeURIComponent(last.id)}`) } }, 'Talk')),
      h('section.group', {}, h('div.label', {}, h('h2', {}, 'Its job')), h('div.card.write-card', {}, job)),
      group('', [
        textRow({ title: 'Name', id: 'helper-name', value: helper.name, change: name => save({ name }) }),
        selectRow({ title: 'May use', label: 'What it may use', options: helper.reach === 'own' ? [...REACH, ['own', 'What it may use now']] : REACH, value: helper.reach, change: reach => save({ reach }) }),
        selectRow({ title: 'Thinks', label: 'How well it thinks', options: THINKS, value: helper.thinks, change: thinks => save({ thinks }) }),
        textRow({ title: 'Limit for a day, in dollars', id: 'helper-budget', value: String(helper.budget), change: budget => save({ budget }) }),
      ], { note: `Used today: $${helper.spent.toFixed(2)}. 0 means no limit of its own.` }),
      helper.reach === 'own' ? h('p.note', {}, t('It may use now'), ': ', [...new Set((helper.tools ?? []).map((/** @type {string} */ name) => t(stepName(name))))].join(', ')) : '',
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


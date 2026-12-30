/** Bot profiles and optional manual setup. */

import { OfflineError, call, load } from './api.js'
import { botSession, botUrl, home, loadHome, onHome, plain } from './chats.js'
import { ask, buzz, go, h, icon, say, shortWhen } from './dom.js'
import { face } from './face.js'
import { startChat } from './home.js'
import { t } from './i18n.js'
import { JOBS, jobLine } from './jobs.js'
import { freshLook, lookPicker } from './look.js'
import { bar, group, nothing, page, row, saveField, selectRow, textRow } from './parts.js'
import { stepName } from './turn.js'

/** @type {[string, string][]} */
const REACH = [['private', 'Web, private library and memory'], ['all', 'All approved tools'], ['files', 'Web, library and files'], ['web', 'Search and read pages'], ['browser', 'Browser only']]
/** @type {[string, string][]} */
const THINKS = [['usual', 'As usual'], ['strong', 'Harder, for more money']]

export function botsScreen() {
  const params = new URLSearchParams(location.search)
  const id = params.get('id')
  return params.has('new') ? create() : id === null ? all() : one(id)
}

function all() {
  let closed = false
  const list = h('div.helpers')
  const view = page({ title: 'Bots', about: 'Each bot has one ongoing conversation. Ask Nyx to create a bot for another task.', back: '/', right: h('a.icon.round', { href: '/bots?new=1', data: { nav: '1' }, 'aria-label': 'Set up manually', title: 'Set up manually' }, icon('plus')) }, list)
  const refresh = async () => {
    try {
      await load('/api/crew', ({ helpers }) => {
        if (closed) return
        list.replaceChildren(...helpers.map((/** @type {any} */ helper) => {
          const last = home.chats.find(chat => chat.id === botSession(helper.id))
          return h('div.bot-line', {}, h('a.chat', { href: botUrl(helper.id), data: { nav: '1' } }, face(52, helper.look), h('span.main', {},
            h('span.top', {}, h('b', { dir: 'auto' }, helper.name), last === undefined ? '' : h('time', {}, shortWhen(last.updatedAt))), h('small', { dir: 'auto' }, last?.words ? plain(last.words) : jobLine(helper.job)))),
            h('a.icon', { href: `/bots?id=${encodeURIComponent(helper.id)}`, data: { nav: '1' }, 'aria-label': 'Bot settings', title: 'Bot settings' }, icon('gear')))
        }))
        if (helpers.length === 0) {
          list.append(h('div.empty', {}, h('div.crowd', {}, JOBS.slice(0, 3).map(([, , , , , shape], i) => face(64, { shape, color: ['arctic', 'amber', 'sakura'][i], expression: 'curious', accessory: 'none' }))),
            h('h2', {}, 'Nobody here yet'), h('p', {}, 'A scout, an editor or a coach can take over a part of the work.'), h('a.button.primary', { href: '/bots?new=1', data: { nav: '1' } }, 'Set up manually')))
        }
      })
    } catch (error) {
      if (!(error instanceof OfflineError)) say(error)
      else if (list.childElementCount === 0) list.append(nothing('Bots need a connection the first time.'))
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
  let reach = 'private'
  const access = h('select', { 'aria-label': 'What it may use', onchange: () => { reach = access.value } },
    REACH.map(([value, label]) => h('option', { value }, label)))
  const ideas = h('div.chips', { role: 'group', 'aria-label': 'Ideas for a job' }, JOBS.map(([title, about, words, itsThinking, itsReach, shape]) => h('button', { type: 'button', title: about, onclick: (/** @type {any} */ event) => {
    for (const other of ideas.children) other.setAttribute('aria-pressed', String(other === event.currentTarget))
    if (name.value.trim() === '' || JOBS.some(idea => t(idea[0]) === name.value)) name.value = t(title)
    job.value = t(words)
    thinks = itsThinking
    reach = itsReach
    access.value = reach
    if (!hasOwnShape) { draft.shape = shape; picker.draw() }
    check()
  }, 'aria-pressed': 'false' }, title)))
  const button = h('button.primary.wide', { type: 'button', onclick: async () => {
    button.disabled = true
    try {
      const { id } = await call('/api/crew/helper', { name: name.value, job: job.value, thinks, reach, look: draft })
      buzz()
      await loadHome()
      history.replaceState(history.state, '', `/bots?id=${encodeURIComponent(id)}`)
      startChat('', { helper: id })
    } catch (error) {
      say(error)
      check()
    }
  } }, 'Create')
  const check = () => { button.disabled = name.value.trim() === '' || job.value.trim() === '' }
  check()
  return {
    el: h('div.scroll.create', {}, bar({ title: h('span', {}, 'Set up manually'), back: '/bots' }), h('div.page', {}, picker.preview, name, picker.shapes, picker.colors,
      h('section.group', {}, h('div.label', {}, h('h2', {}, 'Its job')), ideas, job, h('label.row', {}, h('span.main', {}, 'May use'), access), h('p.note', {}, 'File tools and all tools give access to the shared workspace.'), h('p.note', {}, 'Your approval rules apply to every bot.')),
      picker.more), h('div.foot', {}, button)),
    close() { /* Nothing goes on here. */ },
  }
}

/** @param {string} id */
function one(id) {
  let closed = false
  const body = h('div.page.her-page')
  const el = h('div.scroll', {}, bar({ back: '/bots' }), body)
  let shown = ''

  /** @param {any} helper */
  function show(helper) {
    let pending = Promise.resolve()
    const save = (/** @type {any} */ patch) => {
      const write = () => persist(patch)
      pending = pending.then(write, write)
      return pending
    }
    const persist = async (/** @type {any} */ patch) => {
      const next = { ...helper, ...patch }
      await call('/api/crew/helper', { id: helper.id, name: next.name, job: next.job, thinks: next.thinks, reach: next.reach, ...(patch.budget === undefined ? {} : { budget: patch.budget }), ...(patch.look === undefined ? {} : { look: next.look }) })
      Object.assign(helper, patch)
      title.textContent = helper.name
      void loadHome()
    }
    const title = h('h1', { dir: 'auto' }, helper.name)
    const job = h('textarea', { rows: 5, maxlength: 8000, 'aria-label': 'Its job', onchange: () => saveField(job, () => save({ job: job.value.trim() }), () => { job.value = helper.job }), value: helper.job })
    const changeLook = async () => {
      const draft = { ...helper.look }
      const picker = lookPicker(draft)
      if (await ask({ title: 'Change its look', fields: [picker.preview, picker.shapes, picker.colors, picker.more], action: 'Save', submit: () => save({ look: draft }) })) show(helper)
    }
    const changeLimit = async () => {
      const field = h('input', { type: 'number', min: '0', step: 'any', required: true, inputmode: 'decimal', value: helper.budget > 0 ? String(helper.budget) : '', 'aria-label': 'Daily limit in USD' })
      if (await ask({
        title: 'Daily spending limit', about: `Used today: $${helper.spent.toFixed(2)}. 0 means no limit of its own.`,
        fields: [h('label', {}, 'Daily limit in USD', field)], action: 'Save', submit: () => save({ budget: field.valueAsNumber }),
      })) show(helper)
    }
    const letGo = async () => {
      const done = await ask({ title: `Remove ${helper.name}?`, about: 'Messages and files will stay available.', action: 'Remove', danger: true, submit: () => call('/api/crew/helper/forget', { id: helper.id }) })
      if (done) { await loadHome(); go('/bots') }
    }
    body.replaceChildren(
      h('header.profile', {}, h('div.look', {}, face(104, helper.look), h('button.pen', { type: 'button', 'aria-label': 'Change its look', title: 'Change its look', onclick: changeLook }, icon('edit'))), title, h('p', {}, 'Bot'),
        h('button.primary', { type: 'button', 'aria-label': `Talk with ${helper.name}`, onclick: () => startChat('', { helper: helper.id }) }, 'Talk')),
      h('section.group', {}, h('div.label', {}, h('h2', {}, 'Its job')), h('div.card.write-card', {}, job)),
      group('', [
        textRow({ title: 'Name', id: 'helper-name', value: helper.name, change: name => save({ name }) }),
        selectRow({ title: 'May use', label: 'What it may use', options: helper.reach === 'own' ? [...REACH, ['own', 'What it may use now']] : REACH, value: helper.reach, change: reach => save({ reach }) }),
        selectRow({ title: 'Thinks', label: 'How well it thinks', options: THINKS, value: helper.thinks, change: thinks => save({ thinks }) }),
        row({ title: 'Daily spending limit', value: helper.budget > 0 ? `$${helper.budget}` : 'Off', onclick: changeLimit }),
      ]),
      group('Browser', [
        row({ title: 'Open browser', lead: 'globe', href: `/settings?page=browser&bot=${encodeURIComponent(id)}` }),
        row({ title: 'Website sign-ins', href: `/settings?page=logins&bot=${encodeURIComponent(id)}` }),
        row({ title: 'Browser proxy', href: `/settings?page=way-out&bot=${encodeURIComponent(id)}` }),
      ], { note: 'Cookies and sign-ins stay with this Bot.' }),
      helper.reach === 'own' ? h('p.note', {}, t('It may use now'), ': ', [...new Set((helper.tools ?? []).map((/** @type {string} */ name) => t(stepName(name))))].join(', ')) : '',
      group('', [row({ title: 'Remove bot', danger: true, onclick: letGo })]),
    )
  }
  const refresh = async () => {
    try {
      await load('/api/crew', ({ helpers }, fresh) => {
        const helper = helpers.find((/** @type {any} */ item) => item.id === id)
        if (closed) return
        if (helper === undefined) { if (fresh) go('/bots'); return }
        // Something new would overwrite a field that is being filled in.
        const now = JSON.stringify(helper)
        if (now === shown || body.contains(document.activeElement) && /^(?:INPUT|TEXTAREA)$/.test(document.activeElement?.tagName ?? '')) return
        shown = now
        show(helper)
      })
    } catch (error) {
      if (!(error instanceof OfflineError)) say(error)
      else if (body.childElementCount === 0) body.append(nothing('Bots need a connection the first time.'))
    }
  }
  const off = onHome(refresh)
  void refresh()
  return { el, close() { closed = true; off() } }
}

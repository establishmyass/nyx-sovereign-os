/** The Library: pages that she made, trackers that both keep, and the files in her workspace. */

import { OfflineError, call, load } from './api.js'
import { ask, chooseFrom, go, h, icon, iconButton, parseUrl, shortWhen, toast, when } from './dom.js'
import { resultsScreen } from './results.js'
import { startChat } from './home.js'
import { t } from './i18n.js'
import * as live from './live.js'
import { copy } from './markdown.js'
import { bar, nothing, page, row } from './parts.js'
import { editPlan } from './plans.js'
import { trackerView, editColumns } from './tracker.js'

const problem = (/** @type {unknown} */ error) => toast(error instanceof Error ? error.message : String(error))
/** @type {Record<string, [any, string]>} icon and name */
const KINDS = {
  tracker: ['list', 'Tracker'],
  'html-dashboard': ['page', 'Page'],
  'slide-deck-html': ['slides', 'Slides'],
  'svg-diagram': ['spark', 'Diagram'],
  'markdown-report': ['file', 'Report'],
  'csv-table': ['list', 'Table'],
}
const showSize = (/** @type {number} */ size) => size < 1000 ? `${size} B` : size < 1e6 ? `${Math.round(size / 1000)} KB` : `${(size / 1e6).toFixed(1)} MB`

/** A card that leads to something in the library, for the chat. @param {string} id @param {string} title @param {string} kind */
export function libraryCard(id, title, kind) {
  const [image, name] = KINDS[kind] ?? ['page', 'Page']
  return h('a.made', { href: `/library?open=${encodeURIComponent(id)}`, data: { nav: '1' } }, icon(image), h('span', {}, h('b', {}, title || name), h('small', {}, `${name} in your library`)), icon('arrow'))
}

const addressOf = (/** @type {string} */ path, delivery = '') => `/api/library/file?path=${encodeURIComponent(path)}` + (delivery ? `&delivery=${encodeURIComponent(delivery)}` : '')

/** Keep the original chat link bound to the delivered bytes. @param {string} path @param {string} name @param {number} size @param {string} [delivery] */
export function fileCard(path, name, size, delivery = '') {
  const picture = /\.(?:png|jpe?g|gif|webp)$/i.test(name) ? h('img', { src: addressOf(path, delivery), alt: '', loading: 'lazy', onerror: (/** @type {any} */ event) => event.target.remove() }) : icon('file')
  return h('div.made.file', {}, h('a.main', { href: addressOf(path, delivery), target: '_blank', rel: 'noopener' }, picture, h('span', {}, h('b', { dir: 'auto' }, name), h('small', {}, showSize(size), ' · ', t(delivery ? 'Saved version' : 'Live file')))),
    h('a.icon', { href: `${addressOf(path, delivery)}&save`, download: name, 'aria-label': `Save ${name}`, title: 'Save' }, icon('save')))
}

/** @type {[string, string, any[]][]} */
const IDEAS = [
  ['Habits', 'What you want to do every day', [{ name: 'Day', type: 'date' }, { name: 'Habit', type: 'text' }, { name: 'Done', type: 'check' }]],
  ['Spending', 'Where the money goes', [{ name: 'Day', type: 'date' }, { name: 'What', type: 'text' }, { name: 'Kind', type: 'choice', options: ['Food', 'Home', 'Fun', 'Travel', 'Other'] }, { name: 'Amount', type: 'number', unit: '$', total: 'sum' }]],
  ['Workouts', 'With a chart over time', [{ name: 'Day', type: 'date' }, { name: 'What', type: 'text' }, { name: 'Minutes', type: 'number', unit: 'min', total: 'sum' }]],
  ['Things to do', 'A simple list to tick', [{ name: 'What', type: 'text' }, { name: 'Until', type: 'date' }, { name: 'Done', type: 'check' }]],
  ['Something else', 'You choose the columns', [{ name: 'What', type: 'text' }]],
]

async function newTracker() {
  /** @type {typeof IDEAS[number] | undefined} */
  let chosen
  await chooseFrom({
    title: 'What do you want to keep track of?',
    about: 'You both add to it. Nyx does when you tell Nyx something that belongs in it, or in a plan.',
    options: IDEAS.map(idea => [idea[2].length === 1 ? 'plus' : 'list', idea[0], () => { chosen = idea }, { sub: idea[1] }]),
  })
  if (chosen === undefined) return undefined
  const { item } = await editColumns({ title: chosen[2].length === 1 ? '' : chosen[0], columns: chosen[2] })
  return item?.id
}

/** @param {string} url */
async function leaveTo(url) {
  const target = parseUrl(url)
  if (target === null || !/^(?:https?|mailto):$/.test(target.protocol)) return
  // The owner has to see all of it. Something hidden at the end could carry words out of the page.
  if (url.length > 2000) { toast('This link is too long to show, so it stays closed.'); return }
  if (document.querySelector('dialog[open]') !== null) return
  await ask({ title: 'Open this link?', about: h('p.address', {}, h('code', {}, url)), action: 'Open', submit: () => { window.open(url, '_blank', 'noopener,noreferrer') } })
}

export function libraryScreen() {
  if (new URLSearchParams(location.search).has('results')) return resultsScreen()
  const id = new URLSearchParams(location.search).get('open')
  return id === null ? shelf() : detail(id)
}

function shelf() {
  let closed = false
  let words = ''
  let allFiles = false
  /** @type {any} */
  let data
  const list = h('div.stack')
  const search = h('label.search', { hidden: true }, icon('search'), h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search the library', oninput: (/** @type {any} */ event) => { words = event.target.value.trim().toLowerCase(); show() } }))
  const add = async () => { try { const made = await newTracker(); if (made !== undefined) go(`/library?open=${encodeURIComponent(made)}`) } catch (error) { problem(error) } }
  const view = page({ title: 'Library', about: 'Pages Nyx made, trackers you both keep, and Nyx files.', back: '/', right: iconButton('plus', 'New tracker', add, '.round') }, h('div.card', {}, row({ title: 'Completed work', href: '/library?results', sub: 'Find results, check files or request a revision', lead: icon('check') })), search, list)

  function show() {
    const fits = (/** @type {string} */ name) => name.toLowerCase().includes(words)
    const items = data.items.filter((/** @type {any} */ item) => fits(item.title)).sort((/** @type {any} */ a, /** @type {any} */ b) => b.updatedAt - a.updatedAt)
    const files = data.files.filter((/** @type {any} */ file) => fits(file.path))
    const versions = (data.deliveries ?? []).filter((/** @type {any} */ file) => fits(file.path))
    const remove = async (/** @type {string} */ id) => {
      if (!window.confirm(t('Remove this saved version? Its chat link will stop working. The workspace file will stay.'))) return
      try { await call('/api/library/remove-delivery', { id }); await refresh() } catch (error) { problem(error) }
    }
    const shownFiles = allFiles ? files : files.slice(0, 8)
    search.hidden = data.items.length + data.files.length + (data.deliveries?.length ?? 0) < 8
    list.replaceChildren(...[
      items.length === 0
        ? files.length + versions.length ? '' : words !== '' ? nothing('Nothing found.') : h('div.empty', {}, h('span.mark', {}, icon('library')), h('h2', {}, 'Nothing here yet'), h('p', {}, 'Ask Nyx for a report, a plan for a trip or a packing list, or start a tracker.'), h('button.primary', { type: 'button', onclick: add }, 'New tracker'))
        : h('div.shelf', {}, items.map((/** @type {any} */ item) => {
          const [image, name] = KINDS[item.kind] ?? ['page', 'Page']
          return h('a.card', { href: `/library?open=${encodeURIComponent(item.id)}`, data: { nav: '1' } }, h('span.mark', {}, icon(image)), h('b.short', { dir: 'auto' }, item.title),
            h('small', {}, [item.kind === 'tracker' ? t(`${item.rowCount} ${item.rowCount === 1 ? 'row' : 'rows'}`) : t(name), shortWhen(item.updatedAt), item.ownerBot && item.ownerBot !== 'primary' ? item.ownerBot : '', item.sharedUntil > 0 ? t('Shared') : ''].filter(Boolean).join(' · ')))
        })),
      versions.length === 0 ? '' : h('section.group', {}, h('div.label', {}, h('h2', {}, t('Delivered versions'))),
        h('div.card', {}, versions.map((/** @type {any} */ file) => fileRow(file, () => remove(file.delivery))))),
      files.length === 0 ? '' : h('section.group', {}, h('div.label', {}, h('h2', {}, 'Workspace files')), h('div.card', {}, shownFiles.map((/** @type {any} */ file) => fileRow(file)),
        files.length > shownFiles.length ? row({ title: 'Show more', onclick: () => { allFiles = true; show() } }) : '')),
    ].filter(Boolean))
  }
  const refresh = async () => {
    try {
      await load('/api/library', (next) => { if (!closed) { data = next; show() } })
    } catch (error) {
      if (closed) return
      if (data === undefined) list.replaceChildren(nothing(error instanceof OfflineError ? 'The library needs a connection the first time.' : String(error)))
      else problem(error)
    }
  }
  const offs = [live.on('agent:library', refresh), live.on('online', refresh)]
  void refresh()
  if (new URLSearchParams(location.search).has('new')) {
    history.replaceState(history.state, '', '/library')
    void add()
  }
  return { el: view.el, close() { closed = true; for (const off of offs) off() } }
}

/** @param {{ path: string, size: number, changedAt: number, delivery?: string }} file @param {() => void} [remove] */
function fileRow(file, remove) {
  const at = addressOf(file.path, file.delivery)
  const name = file.path.slice(file.path.lastIndexOf('/') + 1)
  return h('div.row.with-end', {}, h('a.main', { href: at, target: '_blank', rel: 'noopener' }, h('b.short', { dir: 'auto' }, name), h('small', {}, name === file.path ? '' : h('span', { dir: 'auto' }, file.path.slice(0, -name.length - 1)), `${name === file.path ? '' : ' · '}${showSize(file.size)} · ${shortWhen(file.changedAt)}`)),
    remove ? iconButton('trash', t('Delete'), remove) : '',
    h('a.icon', { href: `${at}&save`, download: name, 'aria-label': `Save ${name}`, title: 'Save' }, icon('save')))
}

/** @param {string} id */
function detail(id) {
  let closed = false
  /** @type {any} */
  let data
  /** @type {ReturnType<typeof trackerView> | undefined} */
  let table
  const title = h('b', { dir: 'auto' })
  const about = h('small')
  const stage = h('div.stage')
  const moreButton = iconButton('more', 'More', () => { void menu() })
  moreButton.hidden = true
  const el = h('div.opened', {}, bar({ title: h('span.main', {}, title, about), back: '/library', right: moreButton }), stage)
  const query = encodeURIComponent(id)

  async function menu() {
    const { item, hasOlder } = data
    const isTracker = item.kind === 'tracker'
    let isDone = false
    const did = (/** @type {() => unknown} */ work) => async () => { try { await work(); isDone = true } catch (error) { problem(error) } }
    await chooseFrom({
      title: item.title,
      about: item.sharedUntil > 0 ? `Shared until ${when(item.sharedUntil)}.` : undefined,
      options: [
        ['chat', 'Request changes', () => {
          startChat(`${isTracker ? 'My tracker' : 'The page'} "${item.title}": `)
        }],
        isTracker ? ['again', 'Schedule updates', did(async () => { const { hasMail } = await call('/api/plans'); await editPlan({ title: item.title, prompt: `Bring my tracker "${item.title}" up to date. Look where new things for it can be found, add only what you really found, and tell me in a line what is new.`, when: { kind: 'days', time: '08:00', days: [0, 1, 2, 3, 4, 5, 6] } }, { hasMail, refresh: () => toast('Planned. You see it under Plans.') }) })] : undefined,
        isTracker ? ['edit', 'Name and columns', did(() => editColumns(item))] : ['edit', 'Rename', did(rename)],
        ['send', item.sharedUntil > 0 ? 'Make another link' : 'Share', did(share)],
        item.sharedUntil > 0 ? ['close', 'Stop sharing', did(async () => { await call('/api/library/stop-sharing', { id }); toast('The links don\'t work any more.') })] : undefined,
        ['save', isTracker ? 'Save as a table (CSV)' : 'Save as a file', () => { const link = h('a', { href: `/api/library/download?id=${query}`, download: '', hidden: true }); el.append(link); link.click(); link.remove() }],
        hasOlder ? ['again', 'Bring back the version before', did(() => call('/api/library/undo', { id }))] : undefined,
        ['trash', 'Delete', async () => { if (await ask({ title: `Delete "${item.title}"?`, about: 'It can\'t be brought back, and links to it stop working.', action: 'Delete', danger: true, submit: () => call('/api/library/delete', { id }) })) go('/library') }, { danger: true }],
      ],
    })
    if (!closed && isDone) await refresh()
  }
  const rename = () => ask({ title: 'A new name', fields: [h('input', { type: 'text', name: 'title', 'aria-label': 'Name', maxlength: 160, required: true, value: data.item.title })], action: 'Save', submit: form => call('/api/library/rename', { id, title: form.get('title') }) })
  async function share() {
    /** @type {any} */
    let made
    const uses = data.uses ?? []
    const days = h('select', { id: 'share-days', name: 'hours' }, [[24, 'a day'], [72, '3 days'], [168, 'a week'], [720, '30 days']].map(([hours, name]) => h('option', { value: hours, selected: hours === 72 }, name)))
    const done = await ask({ title: 'Share a link', about: `Anybody who has the link can look at it, without a sign-in.${uses.length > 0 ? ` It also shows your tracker${uses.length > 1 ? 's' : ''} ${uses.map((/** @type {string} */ name) => `"${name}"`).join(', ')}.` : ''} They always see the newest version.`, fields: [h('div', {}, h('label', { for: 'share-days' }, 'It works for'), days)], action: 'Make the link', submit: async (form) => { made = await call('/api/library/share', { id, hours: Number(form.get('hours')) }) } })
    if (!done) return
    const link = made.worksForOthers ? made.link : new URL(made.path, location.origin).href
    await ask({ title: 'Your link', about: made.worksForOthers ? undefined : 'Others can\'t open it yet, because Nyx has no web address of the dedicated. You set one in Settings, under Nyx address.', fields: [h('div.address', {}, h('code', {}, link), iconButton('copy', 'Copy the link', () => copy(link)))], action: 'Done', cancel: null, submit: () => undefined })
  }

  /** @param {any} next */
  function show(next) {
    const isNew = data === undefined || data.shownAt !== next.shownAt
    data = next
    const [, name] = KINDS[next.item.kind] ?? ['page', 'Page']
    title.textContent = next.item.title
    about.textContent = [t(name), when(next.item.updatedAt), next.item.ownerBot && next.item.ownerBot !== 'primary' ? next.item.ownerBot : '', next.item.sharedUntil > 0 ? t('Shared') : ''].filter(Boolean).join(' · ')
    moreButton.hidden = false
    if (next.item.kind === 'tracker') {
      table ??= trackerView(id, refresh)
      table.show(next.item, next.rows)
      if (!table.el.isConnected) stage.replaceChildren(table.el)
    } else if (isNew) {
      stage.replaceChildren(h('iframe', { src: `/api/library/view?id=${query}&at=${next.shownAt}`, sandbox: 'allow-scripts', title: next.item.title, referrerpolicy: 'no-referrer' }))
    }
  }
  const refresh = async () => {
    try {
      await load(`/api/library/item?id=${query}`, (next) => { if (!closed) show(next) })
    } catch (error) {
      if (closed) return
      if (data === undefined) stage.replaceChildren(h('p.none', {}, error instanceof OfflineError ? 'This needs a connection the first time.' : error instanceof Error ? error.message : String(error)))
      else problem(error)
    }
  }
  /** The page can only ask. The owner sees where a link leads and decides. @param {MessageEvent} event */
  const onMessage = (event) => {
    if (event.data?.nyx === 'open' && typeof event.data.url === 'string' && event.source === stage.querySelector('iframe')?.contentWindow) void leaveTo(event.data.url)
  }
  addEventListener('message', onMessage)
  const offs = [live.on('agent:library', (change) => { if (change.id === id || data?.item.uses?.includes(change.id)) void refresh() }), live.on('online', refresh)]
  void refresh()
  return { el, close() { closed = true; removeEventListener('message', onMessage); for (const off of offs) off() } }
}

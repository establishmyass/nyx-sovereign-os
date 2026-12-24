/** The Library: pages that she made, trackers that both keep, and the files in her workspace. */

import { OfflineError, call, load, newKey } from './api.js'
import { ask, h, icon, iconButton, toast, when } from './dom.js'
import * as live from './live.js'
import { copy } from './markdown.js'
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
  await ask({
    title: 'What do you want to keep track of?',
    about: 'You both add to it. She does when you tell her something that belongs in it, or in a plan.',
    fields: [h('div.ways', {}, IDEAS.map(idea => h('button', { type: 'button', onclick: (/** @type {any} */ event) => { chosen = idea; event.target.closest('dialog').close() } }, h('b', {}, idea[0]), h('small', {}, idea[1]))))],
    action: 'Close', cancel: null, submit: () => undefined,
  })
  if (chosen === undefined) return undefined
  const { item } = await editColumns({ title: chosen[2].length === 1 ? '' : chosen[0], columns: chosen[2] })
  return item?.id
}

/** @param {string} url */
async function leaveTo(url) {
  const target = URL.parse(url)
  if (target === null || !/^(?:https?|mailto):$/.test(target.protocol)) return
  // The owner has to see all of it. Something hidden at the end could carry words out of the page.
  if (url.length > 2000) { toast('This link is too long to show, so it stays closed.'); return }
  if (document.querySelector('dialog[open]') !== null) return
  await ask({ title: 'Open this link?', about: h('p.address', {}, h('code', {}, url)), action: 'Open', submit: () => { window.open(url, '_blank', 'noopener,noreferrer') } })
}

export function libraryScreen() {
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
  const search = h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search the library', hidden: true, oninput: () => { words = search.value.trim().toLowerCase(); show() } })
  const add = async () => { try { const made = await newTracker(); if (made !== undefined) open(made) } catch (error) { problem(error) } }
  const body = h('div.page', {}, h('header.section-head', {}, h('h1', {}, 'Library'), h('button.small', { type: 'button', onclick: add }, 'New tracker')), search, list)
  const open = (/** @type {string} */ id) => { const link = h('a', { href: `/library?open=${encodeURIComponent(id)}`, data: { nav: '1' }, hidden: true }); body.append(link); link.click(); link.remove() }

  function show() {
    const fits = (/** @type {string} */ name) => name.toLowerCase().includes(words)
    const items = data.items.filter((/** @type {any} */ item) => fits(item.title)).sort((/** @type {any} */ a, /** @type {any} */ b) => b.updatedAt - a.updatedAt)
    const files = data.files.filter((/** @type {any} */ file) => fits(file.path))
    const shownFiles = allFiles ? files : files.slice(0, 8)
    search.hidden = data.items.length + data.files.length < 8
    list.replaceChildren(...[
      h('section', {}, items.length === 0
        ? h('div.card', {}, h('p.none', {}, words === '' ? 'Nothing yet. Ask her for a report, a plan for a trip or a packing list, or start a tracker.' : 'Nothing fits.'))
        : h('div.shelf', {}, items.map((/** @type {any} */ item) => {
          const [image, name] = KINDS[item.kind] ?? ['page', 'Page']
          return h('a.card', { href: `/library?open=${encodeURIComponent(item.id)}`, data: { nav: '1' } }, h('span.kind', {}, icon(image), name), h('b.short', {}, item.title),
            h('small', {}, [item.kind === 'tracker' ? `${item.rowCount} ${item.rowCount === 1 ? 'row' : 'rows'}` : '', when(item.updatedAt), item.sharedUntil > 0 ? 'Shared' : ''].filter(Boolean).join(' · ')))
        }))),
      files.length === 0 ? '' : h('section', {}, h('h2', {}, 'Files in her workspace'), h('div.card', {}, shownFiles.map((/** @type {any} */ file) => fileRow(file)),
        files.length > shownFiles.length ? h('div.item', {}, h('button.plain', { type: 'button', onclick: () => { allFiles = true; show() } }, 'Show more')) : '')),
    ].filter(Boolean))
  }
  const refresh = async () => {
    try {
      await load('/api/library', (next) => { if (!closed) { data = next; show() } })
    } catch (error) {
      if (closed) return
      if (data === undefined) list.replaceChildren(h('p.none', {}, error instanceof OfflineError ? 'The library needs a connection the first time.' : String(error)))
      else problem(error)
    }
  }
  const offs = [live.on('agent:library', refresh), live.on('online', refresh)]
  void refresh()
  return { el: h('div.scroll', {}, body), close() { closed = true; for (const off of offs) off() } }
}

/** @param {{ path: string, size: number, changedAt: number }} file */
function fileRow(file) {
  const at = `/api/library/file?path=${encodeURIComponent(file.path)}`
  const name = file.path.slice(file.path.lastIndexOf('/') + 1)
  return h('div.item', {}, h('a.main', { href: at, target: '_blank', rel: 'noopener' }, h('b.short', {}, name), h('small', {}, [name === file.path ? '' : file.path.slice(0, -name.length - 1), showSize(file.size), when(file.changedAt)].filter(Boolean).join(' · '))),
    h('a.icon-link', { href: `${at}&save`, download: name, 'aria-label': `Save ${name}`, title: 'Save' }, icon('save')))
}

/** @param {string} id */
function detail(id) {
  let closed = false
  /** @type {any} */
  let data
  /** @type {ReturnType<typeof trackerView> | undefined} */
  let table
  const title = h('h1')
  const about = h('p')
  const stage = h('div.stage')
  const moreButton = iconButton('more', 'More', () => { void menu() })
  moreButton.hidden = true
  const el = h('div.opened', {}, h('header', {}, h('a.icon-link', { href: '/library', data: { nav: '1' }, 'aria-label': 'Back to the library', title: 'Back' }, icon('back')), h('div.who', {}, title, about), moreButton), stage)
  const query = encodeURIComponent(id)

  async function menu() {
    const { item, hasOlder } = data
    const isTracker = item.kind === 'tracker'
    /** @type {(() => unknown) | undefined} */
    let next
    const choice = (/** @type {any} */ image, /** @type {string} */ name, /** @type {() => unknown} */ work, classes = '') => h(`button.with-icon${classes}`, { type: 'button', onclick: (/** @type {any} */ event) => { next = work; event.target.closest('dialog').close() } }, icon(image), h('span', {}, name))
    const go = (/** @type {string} */ path) => { const link = h('a', { href: path, data: { nav: '1' }, hidden: true }); el.append(link); link.click() }
    await ask({
      title: item.title,
      about: item.sharedUntil > 0 ? `Shared until ${when(item.sharedUntil)}.` : undefined,
      fields: [h('div.ways', {},
        choice('chat', 'Ask her to change it', () => {
          const chat = `app-${newKey().slice(0, 12)}`
          sessionStorage.setItem(`nyx.draft.${chat}`, `${isTracker ? 'My tracker' : 'The page'} "${item.title}": `)
          go(`/?chat=${chat}`)
        }),
        isTracker ? choice('again', 'Let her keep it up to date', async () => { const { hasMail } = await call('/api/plans'); await editPlan({ title: item.title, prompt: `Bring my tracker "${item.title}" up to date. Look where new things for it can be found, add only what you really found, and tell me in a line what is new.`, when: { kind: 'days', time: '08:00', days: [0, 1, 2, 3, 4, 5, 6] } }, { hasMail, refresh: () => toast('Planned. You see it under Activity.') }) }) : '',
        isTracker ? choice('edit', 'Name and columns', async () => { await editColumns(item); await refresh() }) : choice('edit', 'Rename', rename),
        choice('send', item.sharedUntil > 0 ? 'Make another link' : 'Share', share),
        item.sharedUntil > 0 ? choice('close', 'Stop sharing', async () => { await call('/api/library/stop-sharing', { id }); toast('The links don\'t work any more.') }) : '',
        choice('save', isTracker ? 'Save as a table (CSV)' : 'Save as a file', () => { const link = h('a', { href: `/api/library/download?id=${query}`, download: '', hidden: true }); el.append(link); link.click(); link.remove() }),
        hasOlder ? choice('again', 'Bring back the version before', async () => { await call('/api/library/undo', { id }) }) : '',
        choice('trash', 'Delete', async () => { if (await ask({ title: `Delete "${item.title}"?`, about: 'It can\'t be brought back, and links to it stop working.', action: 'Delete', danger: true, submit: () => call('/api/library/delete', { id }) })) go('/library') }, '.warn'))],
      action: 'Close', cancel: null, submit: () => undefined,
    })
    try { await next?.(); if (!closed && next !== undefined) await refresh() } catch (error) { problem(error) }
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
    await ask({ title: 'Your link', about: made.worksForOthers ? undefined : 'Others can\'t open it yet, because she has no web address of her own. You set one under Devices.', fields: [h('div.address', {}, h('code', {}, link), iconButton('copy', 'Copy the link', () => copy(link)))], action: 'Done', cancel: null, submit: () => undefined })
  }

  /** @param {any} next */
  function show(next) {
    const isNew = data === undefined || data.shownAt !== next.shownAt
    data = next
    const [, name] = KINDS[next.item.kind] ?? ['page', 'Page']
    title.textContent = next.item.title
    about.textContent = [name, when(next.item.updatedAt), next.item.sharedUntil > 0 ? 'Shared' : ''].filter(Boolean).join(' · ')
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

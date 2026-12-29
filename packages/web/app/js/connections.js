/**
 * Everything that she got besides herself, in one place: what she can reach (mail, calendars, chat apps, web search and
 * the owner's computers), the plugins that give her more tools, and the skills that say how a job is done.
 */

import { accountsGroup, herMailboxGroup } from './accounts.js'
import { call, load } from './api.js'
import { chatAppGroups } from './chat-apps.js'
import { computersGroup } from './computers.js'
import { chooseFrom, h, hasOwn, icon, say } from './dom.js'
import { t } from './i18n.js'
import { editKey } from './models.js'
import { group, nothing, page, row } from './parts.js'
import { pluginScreen, pluginsPart } from './plugins.js'
import { skillsPart } from './skills.js'
import { telegramScreen } from './telegram.js'

const dot = (/** @type {string} */ kind) => h(`span.dotted${kind}`)

/** @type {Record<string, [any, string, string, () => { el: HTMLElement, close: () => void }]>} */
const PARTS = {
  apps: ['plug', 'Apps', 'Connect services and control access.', appsPart],
  plugins: ['plugin', 'Plugins', 'Add tools from other services.', pluginsPart],
  skills: ['book', 'Skills', 'How a kind of job is done, step by step.', skillsPart],
}

export function connectionsScreen() {
  const params = new URLSearchParams(location.search)
  const id = params.get('id')
  if (id !== null) return pluginScreen(id)
  const chosen = params.get('part') ?? 'apps'
  if (chosen === 'telegram') return telegramScreen()
  if (chosen === 'email') {
    const body = h('div.stack')
    const view = page({ title: 'Email and calendar', back: '/settings' }, body)
    let closed = false
    const refresh = async () => {
      await load('/api/nyx', data => {
        if (!closed) body.replaceChildren(herMailboxGroup(data, refresh), accountsGroup(data, refresh))
      }).catch(say)
    }
    void refresh()
    return { el: view.el, close() { closed = true } }
  }
  const [, , about, open] = PARTS[hasOwn(PARTS, chosen) ? chosen : 'apps'] ?? []
  const part = /** @type {() => { el: HTMLElement, close: () => void }} */ (open)()
  const { el } = page({ title: 'Connections', back: '/', ...(about === undefined ? {} : { about }) },
    h('nav.sides', { 'aria-label': 'Connections' }, Object.entries(PARTS).map(([name, [image, label]]) => h('a', { href: name === 'apps' ? '/connections' : `/connections?part=${name}`, data: { nav: '1', replace: '1' }, 'aria-current': name === chosen ? 'page' : undefined }, icon(image), h('span', {}, label)))),
    part.el)
  return { el, close: part.close }
}

function appsPart() {
  let closed = false
  const body = h('div.stack')
  const computers = computersGroup()
  const search = h('input', { type: 'search', placeholder: 'Find an app or service', 'aria-label': 'Find an app or service', oninput: filter })
  const empty = h('p.none', { role: 'status', hidden: true }, 'Nothing found.')
  const list = h('div.stack')
  body.append(search, list, empty)
  function filter() {
    const term = search.value.trim().toLowerCase()
    let count = 0
    for (const group of list.children) {
      const all = !term || group.querySelector('h2')?.textContent?.toLowerCase().includes(term)
      let any = false
      for (const item of group.querySelectorAll('.row')) {
        const match = all || item.textContent.toLowerCase().includes(term)
        item.classList.toggle('filtered-out', !match)
        if (match) any = true
      }
      group.classList.toggle('filtered-out', !all && !any)
      if (any || all) count++
    }
    empty.hidden = count !== 0
  }

  /** @param {any} key */
  const openSearch = key => !key.configured && !key.isOptional ? editKey(key, refresh) : chooseFrom({ title: key.label, options: [
    ['arrow', 'Ask this one first', async () => { await call('/api/slots/first', { slot: 'search', maker: key.id }); await refresh() }],
    ['edit', key.configured ? 'Change the key or remove it' : 'Add a free key', () => editKey(key, refresh)],
  ] })

  /** @param {any} data */
  function show(data) {
    const result = h('small', { role: 'status' }, 'Check the search service with a sample query.')
    const trySearch = async (/** @type {any} */ event) => {
      const button = event.currentTarget
      button.disabled = true
      result.textContent = t('Searching…')
      try {
        const answer = await call('/api/nyx/test-search', {})
        result.textContent = t(answer.works ? `It works, with ${answer.with}.` : `It didn't work. ${answer.problems.join(' ')}`)
      } catch (error) {
        result.textContent = t(error instanceof Error ? error.message : String(error))
      }
      button.disabled = false
    }
    list.replaceChildren(
      accountsGroup(data, refresh),
      herMailboxGroup(data, refresh),
      ...chatAppGroups(data, refresh),
      group('Web search', [
        ...data.search.map((/** @type {any} */ key) => row({ title: key.label, sub: key.trouble !== '' ? h('small.bad', {}, key.trouble) : key.configured ? '' : key.about, value: key.configured || key.isOptional ? [dot(key.trouble === '' ? '.good' : '.bad'), 'On'] : 'Set up', onclick: () => openSearch(key) })),
        row({ title: 'Try a search', sub: result, onclick: trySearch }),
      ], { note: 'Nyx asks the first of these that is on, and the next one when it fails. At the end Nyx tries DuckDuckGo. When a site turns Nyx away, one of them gets the address of that page and reads it for Nyx.' }),
      computers.el,
    )
    filter()
  }

  async function refresh() {
    let shown = false
    try {
      await load('/api/nyx', (data, fresh) => { if (!closed && (fresh || !shown)) { shown = true; show(data) } })
    } catch (error) {
      if (!closed && list.childElementCount === 0) list.append(nothing('Connect to the server to load services.'))
      else say(error)
    }
  }
  void refresh()
  return { el: body, close() { closed = true; computers.close() } }
}

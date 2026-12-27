/**
 * Everything that she got besides herself, in one place: what she can reach (mail, calendars, chat apps, web search and
 * the owner's computers), the plugins that give her more tools, and the skills that say how a job is done.
 */

import { accountsGroup, herMailboxGroup } from './accounts.js'
import { call, load } from './api.js'
import { chatAppGroups } from './chat-apps.js'
import { ask, chooseFrom, h, icon, say, when } from './dom.js'
import { t } from './i18n.js'
import { editKey } from './models.js'
import { group, nothing, page, row } from './parts.js'
import { pluginScreen, pluginsPart } from './plugins.js'
import { skillsPart } from './skills.js'
import { telegramScreen } from './telegram.js'

const dot = (/** @type {string} */ kind) => h(`span.dotted${kind}`)

/** @type {Record<string, [any, string, string, () => { el: HTMLElement, close: () => void }]>} */
const PARTS = {
  apps: ['plug', 'Apps', 'What she can reach. You decide what she may do there.', appsPart],
  plugins: ['plugin', 'Plugins', 'More tools for her, from services that you use.', pluginsPart],
  skills: ['book', 'Skills', 'How a kind of job is done, step by step.', skillsPart],
}

export function connectionsScreen() {
  const params = new URLSearchParams(location.search)
  const id = params.get('id')
  if (id !== null) return pluginScreen(id)
  const chosen = params.get('part') ?? 'apps'
  if (chosen === 'telegram') return telegramScreen()
  const [, , about, open] = PARTS[Object.hasOwn(PARTS, chosen) ? chosen : 'apps'] ?? []
  const part = /** @type {() => { el: HTMLElement, close: () => void }} */ (open)()
  const { el } = page({ title: 'Connections', back: '/', ...(about === undefined ? {} : { about }) },
    h('nav.sides', { 'aria-label': 'Connections' }, Object.entries(PARTS).map(([name, [image, label]]) => h('a', { href: name === 'apps' ? '/connections' : `/connections?part=${name}`, data: { nav: '1' }, 'aria-current': name === chosen ? 'page' : undefined }, icon(image), h('span', {}, label)))),
    part.el)
  return { el, close: part.close }
}

function appsPart() {
  let closed = false
  const body = h('div.stack')
  const computers = h('div')

  /** @param {any} key */
  const openSearch = key => !key.configured && !key.isOptional ? editKey(key, refresh) : chooseFrom({ title: key.label, options: [
    ['arrow', 'Ask this one first', async () => { await call('/api/slots/first', { slot: 'search', maker: key.id }); await refresh() }],
    ['edit', key.configured ? 'Change the key or remove it' : 'Add a free key', () => editKey(key, refresh)],
  ] })

  /** @param {any} data */
  function show(data) {
    const result = h('small', { role: 'status' }, 'She looks something up and says whether it worked.')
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
    body.replaceChildren(
      accountsGroup(data, refresh),
      herMailboxGroup(data, refresh),
      ...chatAppGroups(data, refresh),
      group('Web search', [
        ...data.search.map((/** @type {any} */ key) => row({ title: key.label, sub: key.trouble !== '' ? h('small.bad', {}, key.trouble) : key.configured ? '' : key.about, value: key.configured || key.isOptional ? [dot(key.trouble === '' ? '.good' : '.bad'), 'On'] : 'Set up', onclick: () => openSearch(key) })),
        row({ title: 'Try a search', sub: result, onclick: trySearch }),
      ], { note: 'She asks the first of these that is on, and the next one when it fails. At the end she tries DuckDuckGo. When a site turns her away, one of them gets the address of that page and reads it for her.' }),
      computers,
    )
  }

  async function showComputers() {
    const { computers: all } = await call('/api/computers').catch(() => ({ computers: [] }))
    if (closed) return
    computers.replaceChildren(all.length === 0 ? '' : group('Your computers', all.map((/** @type {any} */ pc) => row({
      title: pc.name, lead: 'devices', value: pc.isOnline ? [dot('.good'), 'On'] : '',
      sub: pc.isOnline ? '' : t(`Last seen ${when(pc.lastSeenAt)}`),
      label: `More about ${pc.name}`,
      onclick: () => chooseFrom({ title: pc.name, options: [['trash', 'Remove', async () => {
        if (await ask({ title: `Remove ${pc.name}?`, about: 'Nyx forgets its key at once. To use it again, connect it again.', action: 'Remove', danger: true, submit: () => call('/api/computers/remove', { id: pc.id }) })) await showComputers()
      }, { danger: true }]] }),
    }))))
  }

  async function refresh() {
    let shown = false
    try {
      await load('/api/nyx', (data, fresh) => { if (!closed && (fresh || !shown)) { shown = true; show(data) } })
    } catch (error) {
      if (!closed && body.childElementCount === 0) body.append(nothing('Her connections need a connection the first time.'))
      else say(error)
    }
  }
  void refresh()
  void showComputers()
  return { el: body, close() { closed = true } }
}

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
import { toolsGroup } from './own-tools.js'
import { group, nothing, page, row } from './parts.js'
import { pluginScreen, pluginsPart } from './plugins.js'
import { skillsPart } from './skills.js'

const dot = (/** @type {string} */ kind) => h(`span.dotted${kind}`)

/** @type {Record<string, [any, string, string, () => { el: HTMLElement, close: () => void }]>} */
const PARTS = {
  apps: ['plug', 'Apps', 'What she can reach. You decide what she may do there.', appsPart],
  plugins: ['plugin', 'Plugins', 'More tools for her, from services that you use.', () => { const part = pluginsPart(); return { ...part, el: h('div.stack', {}, part.el, toolsGroup()) } }],
  skills: ['book', 'Skills', 'How a kind of job is done, step by step.', skillsPart],
}

export function connectionsScreen() {
  const params = new URLSearchParams(location.search)
  const id = params.get('id')
  if (id !== null) return pluginScreen(id)
  const chosen = params.get('part') ?? 'apps'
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
  const computers = h('div.card')

  /** @param {any} key */
  const openSearch = key => !key.configured ? editKey(key, refresh) : chooseFrom({ title: key.label, options: [
    ['arrow', 'Ask this one first', async () => { await call('/api/slots/first', { slot: 'search', maker: key.id }); await refresh() }],
    ['edit', 'Change the key or remove it', () => editKey(key, refresh)],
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
    const isSet = data.search.some((/** @type {any} */ key) => key.configured)
    body.replaceChildren(
      accountsGroup(data, refresh),
      herMailboxGroup(data, refresh),
      ...chatAppGroups(data, refresh),
      group('Web search', [
        ...data.search.map((/** @type {any} */ key) => row({ title: key.label, sub: key.configured ? '' : key.about, value: key.configured ? [dot('.good'), 'On'] : 'Set up', onclick: () => openSearch(key) })),
        row({ title: 'Try a search', sub: result, onclick: trySearch }),
      ], { note: isSet ? 'She uses the first of these that is set up, and the next one when it fails.' : 'Without one of these she asks DuckDuckGo, which often turns away servers.' }),
      h('section.group', {}, h('div.label', {}, h('h2', {}, 'Your computers')), computers, h('p.note', {}, 'For an AI model that runs at home.')),
    )
  }

  async function showComputers() {
    const { computers: all } = await call('/api/computers').catch(() => ({ computers: [] }))
    if (closed) return
    computers.replaceChildren(...all.map((/** @type {any} */ pc) => row({
      title: pc.name, lead: 'devices', value: pc.isOnline ? [dot('.good'), 'On'] : '',
      sub: [pc.isOnline ? '' : t(`Last seen ${when(pc.lastSeenAt)}`), pc.models.length > 0 ? t(`runs ${pc.models.slice(0, 2).join(', ')}`) : ''].filter(Boolean).join(' · '),
      label: `More about ${pc.name}`,
      onclick: () => chooseFrom({ title: pc.name, options: [['trash', 'Remove', async () => {
        if (await ask({ title: `Remove ${pc.name}?`, about: 'Nyx forgets its key at once. To use it again, connect it again.', action: 'Remove', danger: true, submit: () => call('/api/computers/remove', { id: pc.id }) })) await showComputers()
      }, { danger: true }]] }),
    })), row({ title: 'Connect a computer', onclick: connectComputer }))
  }
  async function connectComputer() {
    try {
      const { code } = await call('/api/computers/pair', {})
      await ask({
        title: 'Connect a computer',
        about: 'Then she can use an AI model that runs there. Run this on that computer within 10 minutes, in the folder with her code. It then says how to go on.',
        fields: [h('div.code', {}, h('pre', {}, h('code', {}, `pnpm nyx pair ${location.origin} ${code}`)))],
        action: 'Done', cancel: null, submit: () => undefined,
      })
      await showComputers()
    } catch (error) { say(error) }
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

/** Navigation is by bot. Message hits only appear during an explicit search. */

import { botOf, botSession, botUrl, chatRow, herState, home, onHome, plain, searchChats } from './chats.js'
import { h, icon, iconButton } from './dom.js'
import { face, herName, setMood } from './face.js'
import { startChat } from './home.js'
import { t } from './i18n.js'
import { jobLine } from './jobs.js'

const isWide = matchMedia('(min-width: 960px)')

/** @param {string} url @param {[Parameters<typeof icon>[0], string]} item */
function shortcut(url, [image, label]) {
  return h('a.icon.round', { href: url, data: { nav: '1' }, 'aria-label': label, title: label }, icon(image))
}

/** @param {HTMLElement} main */
export function createMenu(main) {
  const badge = h('span.badge', { hidden: true })
  const name = h('b', { dir: 'auto' })
  const avatar = face(42)
  const primary = h('a.her', { href: '/', data: { nav: '1' } }, avatar, name)
  const bots = h('nav.bot-list', { 'aria-label': 'Bots' })
  const results = h('nav.search-results', { 'aria-label': 'Matching messages', hidden: true })
  const search = h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search bots and messages', oninput: () => { clearTimeout(timer); timer = setTimeout(show, 160) } })
  const create = () => startChat(t('Create a bot for me that') + ' ')
  const activity = h('a.icon.round', { href: '/activity', data: { nav: '1' }, title: 'Activity', 'aria-label': 'Activity' }, icon('activity'), badge)
  const el = h('aside.menu', { id: 'menu' },
    h('button.shade', { type: 'button', tabindex: -1, 'aria-label': 'Close the menu', onclick: () => close() }),
    h('div.sheet', {},
      h('header.menu-head', {}, h('div.menu-tools', {}, primary, activity, iconButton('plus', 'New bot', create, '.round')),
        h('label.search', {}, icon('search'), search)),
      h('div.menu-scroll', {},
        h('div.label', {}, h('h2', {}, 'Bots')), bots, results),
      h('div.dock', {}, h('a.place', { href: '/connections', data: { nav: '1' } }, icon('plug'), h('span', {}, 'Connections')),
        shortcut('/memory', ['memory', 'Memory']), shortcut('/settings', ['gear', 'Settings']))))
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  /** @type {any} */
  let opener
  let generation = 0

  async function show() {
    const request = ++generation
    const query = search.value.trim()
    const params = new URLSearchParams(location.search)
    const selected = (location.pathname === '/bots' ? params.get('id') : params.get('bot')) || botOf(params.get('chat') ?? '')
    const active = location.pathname === '/' || location.pathname === '/bots'
    primary.toggleAttribute('data-active', location.pathname === '/' && !selected)
    if (location.pathname === '/' && !selected) primary.setAttribute('aria-current', 'page')
    else primary.removeAttribute('aria-current')
    const rows = home.helpers.filter(bot => bot.name.toLowerCase().includes(query.toLowerCase())).map(bot => {
      const last = home.chats.find(item => item.id === botSession(bot.id))
      const preview = last?.isWaiting ? t('Waiting for your answer') : last?.words ? plain(last.words) : jobLine(bot.job)
      return h('div.bot-line', {},
        h('a.chat', { href: botUrl(bot.id), data: { nav: '1' }, 'aria-current': active && bot.id === selected ? 'page' : undefined },
          face(42, bot.look), h('span.main', {},
            h('span.top', {}, h('b', { dir: 'auto' }, bot.name), last?.isBusy ? h('span.dotted.busy', { role: 'img', 'aria-label': 'Working on it' }) : ''),
            h(last?.isWaiting ? 'small.waits' : 'small', { dir: 'auto' }, preview))),
        shortcut(`/bots?id=${encodeURIComponent(bot.id)}`, ['more', 'Bot settings']))
    })
    const focused = bots.contains(document.activeElement) ? document.activeElement?.getAttribute('href') : null
    bots.replaceChildren(...rows)
    if (focused) {
      const matches = [...bots.querySelectorAll('a')].find(link => link.getAttribute('href') === focused)
      if (matches) matches.focus({ preventScroll: true })
      else primary.focus()
    }
    if (!rows.length && !query) bots.append(h('button.add-bot', { type: 'button', onclick: create }, icon('plus'), 'Create a bot'))
    results.hidden = true
    name.textContent = herName()
    setMood(avatar, herState())
    badge.textContent = String(home.waiting)
    badge.hidden = home.waiting === 0
    activity.setAttribute('aria-label', t(home.waiting ? `${home.waiting} waiting for you` : 'Activity'))
    if (!query) { results.replaceChildren(); return }
    const found = await searchChats(query)
    if (query !== search.value.trim() || request !== generation) return
    const matches = found.filter(item => !home.helpers.some(bot => item.id === botSession(bot.id) && bot.name.toLowerCase().includes(query.toLowerCase())))
    results.hidden = !matches.length && !!rows.length
    results.replaceChildren(...(matches.length
      ? [h('div.label', {}, h('h2', {}, 'Matching messages')), ...matches.map(chatRow)]
      : [h('p.none', {}, 'Nothing found.')]))
  }

  function close() {
    main.inert = false
    if (!el.classList.contains('open')) { settle(); return }
    el.classList.remove('open')
    settle()
    opener?.focus()
  }
  function open() {
    opener = document.activeElement
    el.inert = false
    el.classList.add('open')
    main.inert = true
    const selected = bots.querySelector('a[aria-current="page"]')
    if (selected) selected.focus()
    else primary.focus()
  }
  const settle = () => { el.inert = !isWide.matches && !el.classList.contains('open') }
  // On a narrow screen the first tap may precede this notification.
  // Only a move to the permanent sidebar should dismiss the drawer.
  isWide.addEventListener('change', () => { if (isWide.matches) close(); settle() })
  settle()
  el.addEventListener('keydown', (/** @type {KeyboardEvent} */ event) => {
    if (event.key === 'Escape' && !search.value) { event.preventDefault(); close() }
  })
  onHome(show)
  void show()
  return { el, open, close, mark(/** @type {string} */ _path) { opener = undefined; search.value = ''; close(); void show() } }
}

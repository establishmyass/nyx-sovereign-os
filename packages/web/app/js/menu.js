/** The menu: her, the 5 streamlined views, and the last chats. Stands at the side of a wide screen, slides in on a phone. */

import { chatRow, home, onHome, searchChats } from './chats.js'
import { go, h, icon, iconButton } from './dom.js'
import { face, herName } from './face.js'
import { t } from './i18n.js'

/** Streamlined 4 primary navigation entries + Settings icon in the dock = 5 clean views. @type {[string, any, string][]} */
export const PLACES = [
  ['/', 'home', 'Home'],
  ['/helpers', 'helpers', 'Helpers'],
  ['/memory', 'memory', 'Memory'],
  ['/connections', 'plug', 'Connections'],
]

const isWide = matchMedia('(min-width: 960px)')

/** @param {HTMLElement} main what lies under the open menu */
export function createMenu(main) {
  const badge = h('span.badge', { hidden: true })
  const links = PLACES.map(([path, image, name]) => h('a.place', { href: path, data: { nav: '1' } }, icon(image), h('span', {}, name), path === '/' ? badge : ''))
  const name = h('b')
  const state = h('small')
  const her = h('a.her', { href: '/nyx', data: { nav: '1' }, 'aria-label': 'Her page' }, face(44), h('span.main', {}, name, state))
  const list = h('nav.chat-list', { 'aria-label': 'Chats' })
  const search = h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search your chats', oninput: () => { clearTimeout(timer); timer = setTimeout(show, 180) } })
  const el = h('aside.menu', { id: 'menu' },
    h('button.shade', { type: 'button', tabindex: -1, 'aria-label': 'Close the menu', onclick: () => close() }),
    h('div.sheet', {}, her, h('div.menu-scroll', {}, h('nav.places', { 'aria-label': 'Places' }, links), h('div.label', {}, h('h2', {}, 'Chats')), list),
      h('div.dock', {}, h('a.icon.round', { href: '/settings', data: { nav: '1' }, 'aria-label': 'Settings', title: 'Settings' }, icon('gear')),
        h('label.search', {}, icon('search'), search),
        iconButton('compose', 'New chat', () => go('/?new=1'), '.round'))))
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  /** @type {any} */
  let opener

  async function show() {
    const query = search.value.trim()
    const chats = query === '' ? home.chats : await searchChats(query)
    if (query !== search.value.trim()) return
    const current = new URLSearchParams(location.search).get('chat')
    list.replaceChildren(...chats.slice(0, query === '' ? 30 : 60).map(chat => chatRow(chat, { small: true, current: chat.id === current })))
    if (chats.length === 0) list.append(h('p.none', {}, query === '' ? 'Your chats show up here.' : 'Nothing found.'))
    name.textContent = herName()
    const busy = home.chats.filter(chat => chat.isBusy).length
    state.textContent = t(home.waiting > 0 ? `${home.waiting} waiting for you` : busy > 0 ? 'Working on it' : 'Here for you')
    state.classList.toggle('waits', home.waiting > 0)
    badge.textContent = String(home.waiting)
    badge.hidden = home.waiting === 0
    badge.setAttribute('aria-label', t(`${home.waiting} waiting for you`))
  }

  function close() {
    if (!el.classList.contains('open')) return
    el.classList.remove('open')
    main.inert = false
    settle()
    opener?.focus()
  }
  function open() {
    opener = document.activeElement
    el.inert = false
    el.classList.add('open')
    main.inert = true
    her.focus()
  }
  /** On a phone the closed menu is out of reach for the keyboard and for screen readers. */
  const settle = () => { el.inert = !isWide.matches && !el.classList.contains('open') }
  isWide.addEventListener('change', () => { close(); settle() })
  settle()
  el.addEventListener('keydown', (/** @type {KeyboardEvent} */ event) => { if (event.key === 'Escape') close() })
  onHome(show)
  void show()

  return {
    el, open, close,
    /** @param {string} path */
    mark(path) {
      opener = undefined
      close()
      const place = path === '/nyx' || path === '/activity' || path === '/plans' ? '/' : path === '/library' ? '/memory' : path
      for (const link of links) {
        if (link.pathname === place && !(place === '/' && location.search !== '')) link.setAttribute('aria-current', 'page')
        else link.removeAttribute('aria-current')
      }
      void show()
    },
  }
}

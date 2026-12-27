/** Starts the app and switches between its screens. */

import { call, load, timeZone } from './api.js'
import { chatScreen } from './chat.js'
import { home, loadHome, onHome } from './chats.js'
import { connectionsScreen } from './connections.js'
import { startDesktopAlerts } from './desktop.js'
import { h } from './dom.js'
import { herName, setLook, showEnd } from './face.js'
import { helpersScreen } from './helpers.js'
import { herScreen } from './her.js'
import { homeScreen } from './home.js'
import { t } from './i18n.js'
import { libraryScreen } from './library.js'
import * as live from './live.js'
import { createMenu } from './menu.js'
import { sendOutbox } from './outbox.js'
import { settingsScreen } from './settings.js'
import { setupScreen } from './setup.js'

/** @typedef {{ el: HTMLElement, close: () => void }} Screen */
/** @type {Record<string, [string, () => Screen]>} */
const SCREENS = {
  '/': ['', () => /[?&](?:chat|new|shared)=/.test(location.search) ? chatScreen() : homeScreen()],
  '/nyx': ['', () => herScreen('activity')],
  '/activity': ['Activity', () => herScreen('activity')],
  '/plans': ['Plans', () => herScreen('plans')],
  '/memory': ['Memory', () => herScreen('memory')],
  '/library': ['Library', libraryScreen],
  '/helpers': ['Helpers', helpersScreen],
  '/connections': ['Connections', connectionsScreen],
  '/settings': ['Settings', settingsScreen],
  '/what-works': ['Set her up', setupScreen],
}
/** Addresses from before, for alerts and bookmarks that still have them. */
const MOVED = /** @type {Record<string, string>} */ ({ '/nyx?go=ai-model': '/settings?page=model', '/nyx?go=accounts': '/connections', '/nyx?go=playbooks': '/connections?part=skills', '/nyx?go=helpers': '/helpers', '/settings?page=tools': '/connections?part=plugins' })

// A signed-in device can open an obsolete claim link too. Do not keep that fragment.
if (location.hash.startsWith('#claim=')) history.replaceState(history.state, '', location.pathname + location.search)
const main = h('main', { id: 'screen', tabindex: -1 })
const menu = createMenu(main)
document.getElementById('app')?.append(menu.el, main)

/** @type {Screen | undefined} */
let screen
/** How many screens lie under this one, so that "back" never leaves the app. */
let depth = 0

function show() {
  const moved = MOVED[location.pathname + location.search]
  if (moved !== undefined) history.replaceState(history.state, '', moved)
  const path = Object.hasOwn(SCREENS, location.pathname) ? location.pathname : '/'
  const [label, create] = /** @type {[string, () => Screen]} */ (SCREENS[path])
  screen?.close()
  const next = screen = create()
  main.replaceChildren(next.el)
  document.title = label === '' ? herName() : `${t(label)} · ${herName()}`
  menu.mark(path)
  if (document.activeElement === document.body) main.focus({ preventScroll: true })
}

/** @param {string} url */
function go(url) {
  if (url !== location.pathname + location.search) {
    depth += 1
    history.pushState({ depth }, '', url)
  }
  show()
}

document.addEventListener('click', (event) => {
  const link = /** @type {any} */ (event.target).closest?.('a[data-nav]')
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return
  event.preventDefault()
  go(link.pathname + link.search)
})
addEventListener('popstate', () => { depth = history.state?.depth ?? 0; show() })
addEventListener('nyx:go', (/** @type {any} */ event) => go(event.detail))
addEventListener('nyx:back', (/** @type {any} */ event) => {
  if (depth > 0) { history.back(); return }
  history.replaceState({ depth: 0 }, '', event.detail)
  show()
})
// The bar on top is clear until something lies under it.
main.addEventListener('scroll', (/** @type {any} */ event) => event.target.querySelector?.(':scope > .bar')?.classList.toggle('over', event.target.scrollTop > 6), { capture: true, passive: true })
addEventListener('nyx:menu', () => menu.open())

onHome(() => {
  // The number on the app's icon.
  void (home.waiting === 0 ? navigator.clearAppBadge?.() : navigator.setAppBadge?.(home.waiting))?.catch(() => undefined)
})

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => undefined)
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event.data?.type === 'open') go(event.data.url)
  })
}
// Ask the browser not to throw away what is kept for reading offline.
void navigator.storage?.persist?.()

depth = history.state?.depth ?? 0
startDesktopAlerts()
live.on('agent:run', showEnd)
// What was written without a connection goes out as soon as there is one, also when the chat isn't open any more.
live.on('online', (online) => { if (online) void sendOutbox() })
show()
live.connect()
void loadHome()
// Loading it here also keeps a copy for opening the Activity screen without a connection.
void load('/api/activity', () => undefined).catch(() => undefined)
void load('/api/nyx', ({ avatar, persona, needsTimeZone }) => {
  // So that "at nine" is the owner's nine, also in Telegram and before their first message here.
  if (needsTimeZone === true) void call('/api/nyx/time-zone', { timeZone: timeZone() }).catch(() => undefined)
  setLook(avatar, persona.agentName)
  if (location.pathname === '/') document.title = herName()
  // Names that stand on the screen already.
  void loadHome()
}).catch(() => undefined)

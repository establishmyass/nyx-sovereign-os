/** Starts the app and switches between its screens. */

import { call, guardSession, leave, load, timeZone } from './api.js'
import { chatScreen } from './chat.js'
import { home, loadHome, onHome } from './chats.js'
import { connectionsScreen } from './connections.js'
import { startDesktopAlerts } from './desktop.js'
import { h, hasOwn, iconButton } from './dom.js'
import { herName, setLook, showEnd } from './face.js'
import { botsScreen } from './bots.js'
import { herScreen } from './her.js'
import { historyScreen } from './home.js'
import { t } from './i18n.js'
import { libraryScreen } from './library.js'
import * as live from './live.js'
import { createMenu } from './menu.js'
import { sendOutbox } from './outbox.js'
import { settingsScreen } from './settings.js'
import { setupScreen } from './setup.js'
import { stopReading } from './speaker.js'

/** @typedef {{ el: HTMLElement, close: () => void }} Screen */
/** @type {Record<string, [string, () => Screen]>} */
const SCREENS = {
  '/': ['', () => {
    const params = new URLSearchParams(location.search)
    return params.has('history') ? historyScreen(params.get('bot') ?? '') : chatScreen()
  }],
  '/nyx': ['', () => herScreen('activity')],
  '/activity': ['Activity', () => herScreen('activity')],
  '/plans': ['Plans', () => herScreen('plans')],
  '/memory': ['Memory', () => herScreen('memory')],
  '/library': ['Library', libraryScreen],
  '/bots': ['Bots', botsScreen],
  '/connections': ['Connections', connectionsScreen],
  '/settings': ['Settings', settingsScreen],
  '/what-works': ['Setup', setupScreen],
}
/** Addresses from before, for alerts and bookmarks that still have them. */
const MOVED = /** @type {Record<string, string>} */ ({ '/nyx?go=ai-model': '/settings?page=model', '/nyx?go=accounts': '/connections', '/nyx?go=playbooks': '/connections?part=skills', '/nyx?go=helpers': '/bots', '/settings?page=tools': '/connections?part=plugins' })

// A signed-in device can open an obsolete claim link too. Do not keep that fragment.
if (location.hash.startsWith('#claim=')) history.replaceState(history.state, '', location.pathname + location.search)
guardSession()
const main = h('main', { id: 'screen', tabindex: -1 })
const menu = createMenu(main)
document.getElementById('app')?.append(menu.el, main)

/** @type {Screen | undefined} */
let screen
addEventListener('nyx:signed-out', () => { stopReading(); screen?.close() })
document.addEventListener('visibilitychange', () => { if (document.hidden) stopReading() })
/** How many screens lie under this one, so that "back" never leaves the app. */
let depth = 0

// Settings links can lead to setup, connections and other screens outside /settings.
const inSettings = () => location.pathname === '/settings' || (location.pathname !== '/' && history.state?.settingsFlow === true)

function show() {
  const moved = location.pathname === '/helpers' ? '/bots' + location.search : MOVED[location.pathname + location.search]
  if (moved !== undefined) history.replaceState(history.state, '', moved)
  const path = hasOwn(SCREENS, location.pathname) ? location.pathname : '/'
  const [label, create] = /** @type {[string, () => Screen]} */ (SCREENS[path])
  stopReading()
  screen?.close()
  const next = screen = create()
  if (path === '/settings') next.el.classList.add('settings')
  if (inSettings()) {
    next.el.querySelector('.bar-right')?.append(iconButton('close', 'Close settings', closeSettings, '.round'))
  }
  main.replaceChildren(next.el)
  document.title = label === '' ? herName() : `${t(label)} · ${herName()}`
  menu.mark(path)
  if (document.activeElement === document.body) main.focus({ preventScroll: true })
}

/** @param {string} url @param {boolean} [replace] */
function go(url, replace = false) {
  const current = location.pathname + location.search
  if (url !== current) {
    if (!replace && depth > 0 && history.state?.prev === url) {
      history.back()
      return
    }
    const isRootTarget = url === '/' || url.startsWith('/?')
    const inSettingsFlow = inSettings()
    const nextSettingsFlow = !isRootTarget && (inSettingsFlow || url === '/settings' || url.startsWith('/settings?'))
    if (replace) {
      history.replaceState({ ...history.state, depth, settingsFlow: nextSettingsFlow }, '', url)
    } else {
      depth += 1
      const returnDepth = inSettingsFlow ? history.state?.returnDepth : depth - 1
      history.pushState({ depth, returnDepth, settingsFlow: nextSettingsFlow, prev: current }, '', url)
    }
  }
  show()
}

// Close the entire settings stack in one action, including after a reload or a deep link.
function closeSettings() {
  const back = history.state?.returnDepth
  if (typeof back === 'number' && back >= 0 && back < depth) { history.go(back - depth); return }
  history.replaceState({ depth: 0 }, '', '/')
  depth = 0
  show()
}
addEventListener('nyx:close-settings', () => { if (inSettings()) closeSettings() })
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || !inSettings()) return
  if (document.querySelector('dialog[open], .menu.open') || document.fullscreenElement) return
  if (event.target instanceof HTMLInputElement && event.target.type === 'search' && event.target.value) return
  if (event.target instanceof HTMLElement && event.target.closest('input, textarea, select, [contenteditable]')) {
    event.target.blur()
    return
  }
  event.preventDefault()
  closeSettings()
})

document.addEventListener('click', (event) => {
  const link = /** @type {any} */ (event.target).closest?.('a[data-nav]')
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return
  event.preventDefault()
  go(link.pathname + link.search, link.dataset.replace === '1')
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
addEventListener('nyx:menu-close', () => menu.close())

onHome(() => {
  // The number on the app's icon.
  void (home.waiting === 0 ? navigator.clearAppBadge?.() : navigator.setAppBadge?.(home.waiting))?.catch(() => undefined)
})

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => undefined)
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event.data?.type === 'open') go(event.data.url)
    if (event.data?.type === 'signed-out') void leave()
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
void load('/api/nyx', ({ avatar, persona, needsTimeZone }) => {
  // So that "at nine" is the owner's nine, also in Telegram and before their first message here.
  if (needsTimeZone === true) void call('/api/nyx/time-zone', { timeZone: timeZone() }).catch(() => undefined)
  setLook(avatar, persona.agentName)
  if (location.pathname === '/' && !new URLSearchParams(location.search).has('bot')) document.title = herName()
  // Names that stand on the screen already.
  void loadHome()
}).catch(() => undefined)

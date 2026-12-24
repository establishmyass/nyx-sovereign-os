/** Starts the app and switches between its screens. */

import { activityScreen } from './activity.js'
import { load } from './api.js'
import { chatScreen } from './chat.js'
import { startDesktopAlerts } from './desktop.js'
import { devicesScreen } from './devices.js'
import { h, icon } from './dom.js'
import { face, herName, setLook } from './face.js'
import { t } from './i18n.js'
import { libraryScreen } from './library.js'
import * as live from './live.js'
import { nyxScreen } from './nyx.js'

/** @typedef {{ el: HTMLElement, close: () => void }} Screen */
/** @type {[string, any, () => Screen]} */
const CHAT = ['Chat', 'chat', chatScreen]
/** @type {Record<string, [string, any, () => Screen]>} */
const SCREENS = {
  '/': CHAT,
  '/activity': ['Activity', 'activity', activityScreen],
  '/library': ['Library', 'library', libraryScreen],
  '/nyx': ['Nyx', 'moon', nyxScreen],
  '/devices': ['Devices', 'devices', devicesScreen],
}

const badge = h('span.badge', { hidden: true })
const links = Object.entries(SCREENS).map(([path, [label, image]]) => h('a', { href: path, data: { nav: '1' } }, icon(image), h('span', {}, label), path === '/activity' ? badge : ''))
const main = h('main', { id: 'screen', tabindex: -1 })
document.getElementById('app')?.append(main, h('nav.tabs', { 'aria-label': 'Screens' }, h('div.brand', {}, face(40)), links))

/** @type {Screen | undefined} */
let screen

function show() {
  const path = Object.hasOwn(SCREENS, location.pathname) ? location.pathname : '/'
  const [label, , create] = SCREENS[path] ?? CHAT
  screen?.close()
  const next = screen = create()
  main.replaceChildren(next.el)
  document.title = label === 'Chat' ? herName() : `${t(label)} · ${herName()}`
  for (const link of links) {
    if (link.pathname === path) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
}

/** @param {string} url */
function go(url) {
  if (url !== location.pathname + location.search) history.pushState(null, '', url)
  show()
}

document.addEventListener('click', (event) => {
  const link = /** @type {any} */ (event.target).closest?.('a[data-nav]')
  if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return
  event.preventDefault()
  go(link.pathname + link.search)
})
addEventListener('popstate', show)

async function countWaiting() {
  try {
    // Loading it here also keeps a copy for opening the Activity screen without a connection.
    let count = 0
    await load('/api/activity', ({ approvals, drafts }) => { count = approvals.length + drafts.length })
    badge.textContent = String(count)
    badge.hidden = count === 0
    badge.setAttribute('aria-label', t(`${count} waiting for you`))
    await (count === 0 ? navigator.clearAppBadge?.() : navigator.setAppBadge?.(count))
  } catch {
    // Offline, or not allowed. The number stays.
  }
}
for (const name of ['sentinel:approval-requested', 'sentinel:approval-resolved', 'forge:draft-staged', 'forge:draft-decided', 'online']) live.on(name, () => { void countWaiting() })

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => undefined)
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event.data?.type === 'open') go(event.data.url)
  })
}
// Ask the browser not to throw away what is kept for reading offline.
void navigator.storage?.persist?.()

startDesktopAlerts()
show()
live.connect()
void countWaiting()
void load('/api/nyx', ({ avatar, persona }) => {
  setLook(avatar, persona.agentName)
  document.title = location.pathname === '/' ? herName() : document.title
}).catch(() => undefined)

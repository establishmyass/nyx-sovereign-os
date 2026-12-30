/** One open line to the server that says when something changes, on any device. */

import { watchStream } from './stream-health.js'
import { OfflineError, call } from './api.js'

/** @type {Map<string, Set<(data: any) => void>>} */
const listeners = new Map()
/** @type {EventSource | undefined} */
let source
let retry = 1000
/** @type {ReturnType<typeof setTimeout> | undefined} */
let again
export let isOnline = navigator.onLine

const EVENTS = ['sentinel:approval-requested', 'sentinel:approval-resolved', 'forge:draft-staged', 'forge:draft-decided', 'agent:run', 'agent:answer', 'agent:news', 'agent:library', 'agent:learned', 'goals:changed', 'coding:changed', 'computer:changed', 'pulse:notify']

/** @param {string} name an event, or `online` for changes of the connection @param {(data: any) => void} listener */
export function on(name, listener) {
  const set = listeners.get(name) ?? new Set()
  listeners.set(name, set)
  set.add(listener)
  return () => { set.delete(listener) }
}

/** @param {string} name @param {any} data */
function tell(name, data) {
  for (const listener of listeners.get(name) ?? []) listener(data)
}

/** @param {boolean} online */
function setOnline(online) {
  if (online === isOnline) return
  isOnline = online
  tell('online', online)
}

let unwatch = () => {}
function disconnect() {
  clearTimeout(again)
  unwatch()
  source?.close()
  source = undefined
}
export function connect() {
  disconnect()
  const link = source = new EventSource('/api/events/stream')
  unwatch = watchStream(link, connect)
  link.onopen = () => {
    if (source !== link) return
    retry = 1000
    const wasOffline = !isOnline
    setOnline(true)
    // Something may have happened while the line was down.
    if (!wasOffline) tell('online', true)
  }
  link.onerror = async () => {
    if (source !== link) return
    unwatch()
    link.close()
    // The stream doesn't say why it ended. Ask, so that a removed device signs out.
    try {
      await call('/api/runs?open=1')
    } catch (error) {
      if (source === link && error instanceof OfflineError) setOnline(false)
    }
    if (source !== link) return
    clearTimeout(again)
    again = setTimeout(connect, retry)
    retry = Math.min(retry * 2, 15_000)
  }
  for (const name of EVENTS) link.addEventListener(name, (/** @type {any} */ event) => { if (source === link) tell(name, JSON.parse(event.data)) })
}

addEventListener('offline', () => setOnline(false))
addEventListener('online', () => { retry = 1000; connect() })
// A phone freezes pages in the background, and the line may be dead when it comes back.
// A tab that nobody looks at gives its line back after a minute. Alerts come by push. The desktop app shows its own.
/** @type {ReturnType<typeof setTimeout> | undefined} */
let unseen
document.addEventListener('visibilitychange', () => {
  clearTimeout(unseen)
  if (document.visibilityState === 'visible') {
    if (source?.readyState !== EventSource.OPEN) connect()
  } else if (window.nyxDesktop === undefined) {
    unseen = setTimeout(disconnect, 60_000)
  }
})
// A browser keeps a page that was left for a while, with its line. Six such lines use up all the connections that it
// makes to one server, and then nothing gets through any more.
addEventListener('pagehide', disconnect)
addEventListener('nyx:signed-out', () => {
  clearTimeout(unseen)
  disconnect()
  listeners.clear()
})
addEventListener('pageshow', (event) => { if (event.persisted) connect() })

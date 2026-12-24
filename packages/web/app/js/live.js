/** One open line to the server that says when something changes, on any device. */

import { OfflineError, call } from './api.js'

/** @type {Map<string, Set<(data: any) => void>>} */
const listeners = new Map()
/** @type {EventSource | undefined} */
let source
let retry = 1000
export let isOnline = navigator.onLine

const EVENTS = ['sentinel:approval-requested', 'sentinel:approval-resolved', 'forge:draft-staged', 'agent:run', 'agent:answer', 'pulse:notify']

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

export function connect() {
  source?.close()
  source = new EventSource('/api/events/stream')
  source.onopen = () => {
    retry = 1000
    const wasOffline = !isOnline
    setOnline(true)
    // Something may have happened while the line was down.
    if (!wasOffline) tell('online', true)
  }
  source.onerror = async () => {
    source?.close()
    // The stream doesn't say why it ended. Ask, so that a removed device signs out.
    try {
      await call('/api/runs?open=1')
    } catch (error) {
      if (error instanceof OfflineError) setOnline(false)
    }
    setTimeout(connect, retry)
    retry = Math.min(retry * 2, 15_000)
  }
  for (const name of EVENTS) source.addEventListener(name, (/** @type {any} */ event) => tell(name, JSON.parse(event.data)))
}

addEventListener('offline', () => setOnline(false))
addEventListener('online', () => { retry = 1000; connect() })
// A phone freezes pages in the background, and the line may be dead when it comes back.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && source?.readyState !== EventSource.OPEN) connect()
})

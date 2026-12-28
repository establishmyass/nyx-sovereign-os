/** A call belongs to the visible conversation where the user started it. */
import { call } from './api.js'

/** @param {AbortSignal} signal @param {() => void} stop */
export function onDeparture(signal, stop) {
  for (const event of ['pagehide', 'popstate', 'hashchange', 'nyx:go', 'nyx:back', 'nyx:chat-closed', 'nyx:signed-out', 'nyx:hidden', 'offline']) {
    addEventListener(event, stop, { signal })
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop() }, { signal })
  document.addEventListener('freeze', stop, { signal })

  // Links and notification clicks can switch bots via pushState without a popstate event.
  const at = window.location?.href
  const changed = () => { if (window.location?.href !== at) stop() }
  const navigation = /** @type {any} */ (window).navigation
  navigation?.addEventListener?.('currententrychange', changed, { signal })
}

/** @param {string} path @param {object} body @param {AbortSignal} signal @param {number} timeout */
async function requestAccess(path, body, signal, timeout) {
  if (signal.aborted) throw new Error('Call access expired.')
  // Older WebViews support AbortController but not AbortSignal.any.
  const pending = new AbortController()
  const cancel = () => pending.abort()
  const timer = setTimeout(cancel, timeout)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const response = await call(path, body, pending.signal)
    if (pending.signal.aborted || response?.ok !== true) throw new Error('Call access expired.')
    return response
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

/** A login page or partial reply must never silently enable browser recognition.
 * @param {string} path @param {AbortSignal} signal
 */
export async function startAccess(path, signal) {
  const { voice } = await requestAccess(path, { start: true }, signal, 3500)
  if (typeof voice?.canListen !== 'boolean' || typeof voice.canSpeak !== 'boolean' ||
    typeof voice.taskRevision !== 'string' || !voice.taskRevision ||
    (voice.realtime !== undefined && ['address', 'voice', 'model', 'revision'].some(key => typeof voice.realtime?.[key] !== 'string' || !voice.realtime[key]))) {
    throw new Error('Call access expired.')
  }
  return voice
}

/** @param {string} path @param {{ revision: string }} expected @param {AbortSignal} signal @param {boolean} [watch] */
export async function checkAccess(path, expected, signal, watch = false) {
  if (!expected.revision) throw new Error('Call access expired.')
  const response = await requestAccess(path, { ...expected, check: true, watch }, signal, watch ? 7000 : 3500)
  if (response.revision !== expected.revision) throw new Error('Call access expired.')
}

/** @param {string} path @param {{ revision: string }} expected @param {AbortSignal} signal @param {() => void} fail */
export async function watchAccess(path, expected, signal, fail) {
  try {
    while (!signal.aborted) await checkAccess(path, expected, signal, true)
  } catch { if (!signal.aborted) fail() }
}

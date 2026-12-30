/** Talking with Nyx's server. */

import { clearTab, keepsChats, offlineCopy, readSignOut, signedOutKey, watchPrivacy } from './privacy.js'

/** @type {any} */
const db = self.NyxDb
const atStart = readSignOut()
let leaving = false
const stale = () => leaving || atStart !== readSignOut()

export function guardSession() {
  watchPrivacy(stale, () => { void leave(false) })
  // Prepare the offline key while connected. The first send also waits for it.
  void db.prepareOutbox?.().catch(() => undefined)
  // Apply the same policy to responses kept by an earlier version of the app.
  void db.cleanCache?.((path, data) => keepsChats() ? offlineCopy(path, data) : undefined).catch(() => undefined)
}

/** The server can't be reached. */
export class OfflineError extends Error {
  constructor() {
    super('Nyx can\'t be reached right now.')
  }
}

/** This device isn't signed in any more. */
export class SignedOutError extends Error {
  constructor() {
    super('This device is signed out.')
  }
}

/** This device is signed out. Forget what it kept, because it may be somebody else's phone by now. */
export async function leave(announce = true, discard = false) {
  if (leaving) return
  const current = announce && !stale()
  leaving = true
  document.documentElement.setAttribute('data-private', '')
  db.lock?.()
  dispatchEvent(new Event('nyx:signed-out'))
  document.body.replaceChildren()
  document.title = 'Nyx'
  clearTab()
  if (current) {
    navigator.serviceWorker?.getRegistration().then(registration => registration?.getNotifications())
      .then(alerts => alerts?.forEach(alert => alert.close())).catch(() => undefined)
    try {
      localStorage.removeItem('nyx.mood')
      localStorage.setItem(signedOutKey, newKey())
    } catch { /* Still clear this document when storage is blocked. */ }
    // A frozen peer may resume after a new sign-in. Only the initiating page wipes shared storage.
    await Promise.race([db.wipe(discard).catch(() => undefined), new Promise(done => setTimeout(done, 2500))])
  }
  location.replace(`/sign-in?next=${encodeURIComponent(location.pathname)}`)
}

/**
 * @param {string} path
 * @param {object} [body] sent as JSON with POST. Without it, the call is a GET.
 * @param {AbortSignal} [signal]
 * @returns {Promise<any>}
 */
export async function call(path, body, signal) {
  const response = await request(path, body, signal)
  const data = await response.json().catch(() => ({}))
  if (stale()) throw new SignedOutError()
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
  if (!response.ok || data.ok === false) throw new Error(data.message ?? data.error ?? `Something went wrong (${response.status}).`)
  return data
}

/** @param {string} text @param {AbortSignal} signal @param {string} [revision] */
export async function speechAudio(text, signal, revision) {
  const response = await request('/api/voice/speak', { text, revision }, signal, 'audio/*')
  if (!response.ok) {
    const data = await response.json().catch(() => ({}))
    throw new Error(data.error ?? 'The voice could not be played.')
  }
  if (!response.headers.get('content-type')?.startsWith('audio/')) throw new Error('The voice could not be played.')
  return response
}

/** @param {string} path @param {object | undefined} body @param {AbortSignal} [signal] @param {string} [accept] */
async function request(path, body, signal, accept) {
  if (stale()) throw new SignedOutError()
  let response
  try {
    response = await fetch(path, body === undefined
      ? { credentials: 'same-origin', signal: signal ?? null }
      : { method: 'POST', credentials: 'same-origin', signal: signal ?? null, headers: { 'content-type': 'application/json', ...(accept ? { accept } : {}) }, body: JSON.stringify(body) })
  } catch {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
    throw new OfflineError()
  }
  if (stale()) throw new SignedOutError()
  if (response.status === 401 && (!path.startsWith('/api/auth/') || path === '/api/auth/sign-out' || path === '/api/auth/devices')) {
    await leave()
    throw new SignedOutError()
  }
  // A proxy answers with these while Nyx restarts.
  if (response.status === 502 || response.status === 503 || response.status === 504) throw new OfflineError()
  return response
}

/**
 * Like `call`, for the moment after her address changed: the server opens her ports then, and the connection breaks off.
 * @param {string} path @param {object} body
 */
export function callPatiently(path, body) {
  const again = (/** @type {unknown} */ error) => {
    if (!(error instanceof OfflineError)) throw error
    return new Promise((done) => { setTimeout(done, 4000) }).then(() => call(path, body))
  }
  return call(path, body).catch(again).catch(again)
}

/**
 * Open a reading copy only when the server cannot be reached.
 * @param {string} path
 * @param {(data: any, fresh: boolean) => void} show
 */
export async function load(path, show) {
  try {
    const data = await call(path)
    show(data, true)
    const copy = keepsChats() ? offlineCopy(path, data) : undefined
    if (copy !== undefined && !stale()) await db.setCache(path, copy)
  } catch (error) {
    // Never show stale data first on a newly opened or revoked device.
    if (!(error instanceof OfflineError) || !keepsChats() || stale()) throw error
    const saved = offlineCopy(path, await db.getCache(path))
    if (!saved || stale() || !keepsChats()) throw error
    show(saved, false)
  }
}

/** A name for something new that no other device uses. */
export const newKey = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/** So that "tomorrow at nine" means the owner's nine. */
export const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

export { db }

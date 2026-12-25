/** Talking with Nyx's server. */

/** @type {any} */
const db = self.NyxDb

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
export async function leave() {
  await db.wipe()
  const { pathname } = location
  location.replace(`/sign-in?next=${encodeURIComponent(pathname)}`)
}

/**
 * @param {string} path
 * @param {object} [body] sent as JSON with POST. Without it, the call is a GET.
 * @returns {Promise<any>}
 */
export async function call(path, body) {
  let response
  try {
    response = await fetch(path, body === undefined
      ? { credentials: 'same-origin' }
      : { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  } catch {
    throw new OfflineError()
  }
  if (response.status === 401 && !path.startsWith('/api/auth/')) {
    await leave()
    throw new SignedOutError()
  }
  // A proxy answers with these while Nyx restarts.
  if (response.status === 502 || response.status === 503 || response.status === 504) throw new OfflineError()
  const data = await response.json().catch(() => ({}))
  if (!response.ok || data.ok === false) throw new Error(data.message ?? data.error ?? `Something went wrong (${response.status}).`)
  return data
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

/** An action that the advanced view uses too. @param {string} action @param {object} payload */
export const act = (action, payload) => call('/api/action', { action, payload })

/**
 * Load something, and show the copy from last time while waiting or without a connection.
 * @param {string} path
 * @param {(data: any, fresh: boolean) => void} show
 */
export async function load(path, show) {
  let shown = false
  const saved = db.getCache(path).then((/** @type {any} */ data) => {
    if (data !== undefined && !shown) show(data, false)
    return data !== undefined
  })
  try {
    const data = await call(path)
    shown = true
    show(data, true)
    await db.setCache(path, data)
  } catch (error) {
    if (!(await saved) || !(error instanceof OfflineError)) throw error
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

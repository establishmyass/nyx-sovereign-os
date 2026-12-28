import { discardTransfer } from './transfer.js'

/** Only a reading copy goes to disk. Online replies can include tools, approvals and private context. */

/** @param {string} path @param {any} data */
export function offlineCopy(path, data) {
  if (path === '/api/home' && Array.isArray(data?.chats) && Array.isArray(data?.helpers)) {
    return {
      chats: data.chats.map(({ id, title, updatedAt, words, isMine, helper }) => ({ id, title, updatedAt, words, isMine, helper })),
      helpers: data.helpers.map(({ id, name, look }) => ({ id, name, look, job: '' })),
      waiting: 0,
    }
  }
  if (/^\/api\/conversation\?sessionId=[^&]+$/.test(path) && Array.isArray(data?.messages)) {
    const messages = data.messages.filter(item => item.role === 'user' || item.role === 'assistant')
      .map(({ id, role, createdAt, content, helperId, attachments }) => ({
        id, role, createdAt, helperId,
        content: role === 'user' ? content.split('\n\n[Attached Document: ')[0] : content,
        ...(Array.isArray(attachments) ? { attachments: attachments.map(({ kind }) => ({ kind })) } : {}),
      }))
    return { messages, openRuns: [], helper: data.helper, isHersAlone: data.isHersAlone }
  }
  return undefined
}

const offlineKey = 'nyx.offline'
export const signedOutKey = 'nyx.signedOut'
export const readSignOut = () => { try { return localStorage.getItem(signedOutKey) } catch { return null } }
export const keepsChats = () => { try { return localStorage.getItem(offlineKey) !== 'off' } catch { return false } }

/** @param {boolean} enabled */
export async function keepChats(enabled) {
  localStorage.setItem(offlineKey, enabled ? 'on' : 'off')
  if (!enabled) await self.NyxDb.cleanCache?.(() => undefined)
}

export function clearTab() {
  discardTransfer()
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith('nyx.')) sessionStorage.removeItem(key)
  } catch { /* Storage can be disabled on a shared computer. */ }
}

/** Cover the old document before a browser freezes it, including any dialog in the top layer.
 * @param {() => boolean} stale @param {() => void} leave */
export function watchPrivacy(stale, leave) {
  const cover = () => { document.documentElement.setAttribute('data-private', '') }
  const resume = () => {
    if (stale()) { cover(); leave(); return }
    if (!document.hidden) document.documentElement.removeAttribute('data-private')
  }
  // A suspended tab may miss the event, especially after restoration from the back/forward cache.
  addEventListener('storage', event => { if (event.key === signedOutKey || event.key === null) resume() })
  addEventListener('pagehide', cover)
  addEventListener('pageshow', resume)
  document.addEventListener('visibilitychange', () => { if (document.hidden) cover(); else resume() })
  // A non-Nyx document may have been open in this tab while a different tab signed out.
  try {
    const marker = readSignOut()
    if (marker && sessionStorage.getItem(signedOutKey) !== marker) {
      clearTab()
      sessionStorage.setItem(signedOutKey, marker)
    }
  } catch { /* The storage event still works where available. */ }
  if (document.hidden) cover()
}

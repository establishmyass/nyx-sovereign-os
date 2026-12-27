/** Her chats and her helpers, for the home screen and the menu. Both show the same list. */

import { OfflineError, call, db, load } from './api.js'
import { ask, chooseFrom, go, h, icon, iconButton, say, shortWhen, toast } from './dom.js'
import { face, herName } from './face.js'
import { locale, t } from './i18n.js'
import { jobLine } from './jobs.js'
import * as live from './live.js'

/** @typedef {{ id: string, title: string, updatedAt: number, words: string, isMine: boolean, isBusy: boolean, isWaiting: boolean, helper: string }} Chat */
/** @typedef {{ id: string, name: string, job: string, look: any }} Helper */

/** @type {{ chats: Chat[], helpers: Helper[], waiting: number, now?: import('./now.js').Work[] }} */
export let home = { chats: [], helpers: [], waiting: 0 }
export let isLoaded = false
const listeners = new Set()

/** @param {() => void} listener */
export function onHome(listener) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
const tell = () => { for (const listener of listeners) listener() }

export async function loadHome() {
  try {
    await load('/api/home', (data) => { home = data; isLoaded = true; tell() })
  } catch (error) {
    if (!(error instanceof OfflineError)) say(error)
  }
}

/** @type {ReturnType<typeof setTimeout> | undefined} */
let timer
const soon = () => { clearTimeout(timer); timer = setTimeout(loadHome, 200) }
for (const name of ['agent:run', 'agent:news', 'sentinel:approval-requested', 'sentinel:approval-resolved', 'forge:draft-staged', 'forge:draft-decided', 'goals:changed', 'online']) live.on(name, soon)
addEventListener('nyx:chats', soon)

/** The app where a chat takes place, when it isn't this one. @param {string} id */
export function placeOf(id) {
  if (id.startsWith('tg:') || id.startsWith('room:tg:')) return 'Telegram'
  const app = /^(?:room:)?(slack|discord|feishu|wa|qq|sms):/.exec(id)?.[1]
  return app === 'wa' ? 'WhatsApp' : app === 'qq' || app === 'sms' ? app.toUpperCase() : app === undefined ? '' : app.charAt(0).toUpperCase() + app.slice(1)
}

/** What her face shows, from everything that goes on. @returns {import('./face.js').State} */
export const herState = () => home.waiting > 0 ? 'attention' : home.now?.some(work => work.state === 'works' && work.kind !== 'chat') ? 'working' : home.chats.some(chat => chat.isBusy) ? 'thinking' : 'idle'

/** @param {string} id */
export const helperOf = id => home.helpers.find(helper => helper.id === id)

/** Words for one line: without the marks of the text's form, the lines of a table and the pages behind a claim. @param {string} words */
export const plain = words => words.replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/^[ \t:|]*-[ \t:|-]*$/gm, '').replace(/\s*\[s\d+(?:\s*[,;]\s*s\d+)*\](?:\([^()\s]*\))?/g, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^\s*(?:[-*+>]|#{1,6}|\d+[.)])\s+/gm, '').replace(/[*_`|]/g, '').replace(/\s+/g, ' ').trim()

/**
 * One chat in a list.
 * @param {Chat} chat @param {{ small?: boolean, current?: boolean }} [options]
 */
export function chatRow(chat, { small = false, current = false } = {}) {
  const helper = helperOf(chat.helper)
  const place = placeOf(chat.id)
  const words = chat.isWaiting ? t('Waiting for your answer') : chat.words === '' ? jobLine(helper?.job ?? '') : plain(chat.words)
  const title = helper === undefined ? chat.title : small ? `${helper.name}: ${chat.title}` : helper.name
  const link = h('a.chat', { href: `/?chat=${encodeURIComponent(chat.id)}`, data: { nav: '1' }, 'aria-current': current ? 'page' : undefined, oncontextmenu: (/** @type {Event} */ event) => { event.preventDefault(); void manageChat(chat) } },
    small ? '' : helper === undefined ? h('span.mark.big', {}, icon('chat')) : face(52, helper.look),
    h('span.main', {},
      h('span.top', {}, h('b', { dir: 'auto' }, title), chat.isBusy ? h('span.dotted.busy', { role: 'img', 'aria-label': 'Working on it' }) : '', small ? '' : h('time', {}, shortWhen(chat.updatedAt))),
      small ? '' : h(chat.isWaiting ? 'small.waits' : 'small', { dir: 'auto' }, place === '' ? '' : h('span.place', {}, place), chat.isMine && !chat.isBusy ? icon('send') : '', words)))
  return small ? h('div.chat-line', {}, link, iconButton('more', `More about "${chat.title}"`, () => { void manageChat(chat) })) : link
}

/** A helper that nobody has talked with yet. @param {Helper} helper */
export const helperRow = helper => h('a.chat', { href: `/helpers?id=${encodeURIComponent(helper.id)}`, data: { nav: '1' } }, face(52, helper.look),
  h('span.main', {}, h('span.top', {}, h('b', { dir: 'auto' }, helper.name)), h('small', { dir: 'auto' }, jobLine(helper.job))))

/** Chats whose name or text has these words. @param {string} query @returns {Promise<Chat[]>} */
export async function searchChats(query) {
  const words = query.toLowerCase()
  const byName = home.chats.filter(chat => chat.title.toLowerCase().includes(words) || helperOf(chat.helper)?.name.toLowerCase().includes(words))
  const { hits } = await call(`/api/sessions/search?q=${encodeURIComponent(query)}`).catch(() => ({ hits: [] }))
  const found = new Map(hits.map((/** @type {any} */ hit) => [hit.sessionId, hit.snippet]))
  return [...byName, ...home.chats.filter(chat => found.has(chat.id) && !byName.includes(chat)).map(chat => ({ ...chat, isMine: false, words: String(found.get(chat.id) ?? '').replace(/[«»]|<\/?b>/g, '') || chat.words }))]
}

/** @param {{ id: string, title: string }} chat */
export const manageChat = chat => chooseFrom({
  title: chat.title,
  options: [
    ['edit', 'Rename', () => rename(chat)],
    ['save', 'Save as a file', () => saveAsFile(chat).catch(say)],
    ['trash', 'Delete', () => remove(chat), { danger: true }],
  ],
})

/** @param {{ id: string, title: string }} chat */
async function rename(chat) {
  const done = await ask({
    title: 'Rename this chat',
    fields: [h('input', { type: 'text', name: 'title', maxlength: 100, value: chat.title, required: true, 'aria-label': 'Name' })],
    action: 'Save',
    submit: async (form) => { await call('/api/sessions/rename', { id: chat.id, title: form.get('title') }) },
  })
  if (done) await loadHome()
}

/** The whole chat as a text file, made on this device. @param {{ id: string, title: string }} chat */
async function saveAsFile(chat) {
  /** @type {any[]} */
  let all = []
  for (let hasOlder = true; hasOlder;) {
    const part = await call(`/api/conversation?sessionId=${encodeURIComponent(chat.id)}${all[0] === undefined ? '' : `&before=${all[0].id}`}`)
    all = [...part.messages, ...all]
    hasOlder = part.hasMore && part.messages.length > 0
  }
  const words = all.filter(message => message.role !== 'tool' && message.content.trim() !== '')
    .map(message => `**${message.role === 'user' ? 'You' : herName()}**, ${new Date(message.createdAt).toLocaleString(locale())}\n\n${message.content.trim()}\n`)
  const address = URL.createObjectURL(new Blob([`# ${chat.title}\n\n${words.join('\n')}`], { type: 'text/markdown' }))
  h('a', { href: address, download: `${chat.title.replace(/[^\p{L}\p{N} _-]+/gu, '').trim().slice(0, 60) || 'Chat'}.md` }).click()
  setTimeout(() => URL.revokeObjectURL(address), 10_000)
}

/** @param {{ id: string, title: string }} chat */
async function remove(chat) {
  const done = await ask({
    title: 'Delete this chat?',
    about: `"${chat.title}" will be gone from all your devices. What she remembered from it stays in her memory.`,
    action: 'Delete',
    danger: true,
    submit: async () => {
      const response = await fetch(`/api/sessions?id=${encodeURIComponent(chat.id)}`, { method: 'DELETE' })
      if (!response.ok) throw new Error('That didn\'t work. Please try again.')
      await db.dropCache(`/api/conversation?sessionId=${encodeURIComponent(chat.id)}`)
    },
  })
  if (!done) return
  home.chats = home.chats.filter(other => other.id !== chat.id)
  tell()
  toast('Deleted')
  if (new URLSearchParams(location.search).get('chat') === chat.id) go('/')
}

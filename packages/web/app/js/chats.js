/** Each bot owns one stable conversation, shared by all signed-in devices. */

import { OfflineError, call, db, load } from './api.js'
import { ask, chooseFrom, go, h, iconButton, say, shortWhen, toast } from './dom.js'
import { herName } from './face.js'
import { locale } from './i18n.js'
import * as live from './live.js'

/** @typedef {{ id: string, title: string, updatedAt: number, words: string, isMine: boolean, isBusy: boolean, isWaiting: boolean, helper: string }} Chat */
/** @typedef {{ id: string, name: string, job: string, look: any }} Helper */

/** @type {{ chats: Chat[], hasOlder?: boolean, helpers: Helper[], waiting: number, now?: import('./now.js').Work[] }} */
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

// These IDs never depend on recency. An alert, import or old link cannot replace the active conversation.
/** @param {string} [id] */
export const botSession = (id = '') => id ? `app-with-${id}--main` : 'app-main'
/** @param {string} [id] */
export const botUrl = (id = '') => id ? `/?bot=${encodeURIComponent(id)}` : '/'
/** @param {string} session */
export const botOf = session => /^app-with-(.+)--[^-]+$/.exec(session)?.[1] ?? ''
/** @param {string} [id] */
export const historyUrl = (id = '') => `/?history=1${id ? '&bot=' + encodeURIComponent(id) : ''}`
/** @param {Chat} item @param {string} id */
export const belongsToHistory = (item, id) => (item.id !== botSession(item.helper) && item.helper === id) ||
  (!id && !!item.helper && !helperOf(item.helper))

/** A result opens the bot itself, or an archived record. @param {Chat} chat */
export function chatRow(chat) {
  const active = chat.id === botSession(chat.helper) && (!chat.helper || helperOf(chat.helper))
  const href = active ? botUrl(chat.helper) : `/?chat=${encodeURIComponent(chat.id)}&archive=1`
  const place = placeOf(chat.id)
  const title = active ? helperOf(chat.helper)?.name ?? herName() : chat.title
  const link = h('a.chat', { href, data: { nav: '1' } },
    h('span.main', {}, h('span.top', {}, h('b', { dir: 'auto' }, title), h('time', {}, shortWhen(chat.updatedAt))),
      h('small', { dir: 'auto' }, place ? place + ' · ' : '', plain(chat.words))))
  return h('div.chat-line', {}, link, active ? '' : iconButton('more', `More about "${chat.title}"`, () => { void manageChat(chat) }))
}

/**
 * Keep the small offline cache usable when broader history is unavailable.
 * @param {string} query @param {string} [bot] @param {number} [offset]
 * @returns {Promise<{ chats: Chat[], more: boolean }>}
 */
export async function historyPage(query, bot, offset = 0) {
  if (query || home.hasOlder) {
    try { return await call('/api/home/history', { query, bot, offset }) }
    catch (error) { if (!(error instanceof OfflineError)) say(error) }
  }
  const words = query.toLowerCase()
  const chats = home.chats.filter(chat => (bot === undefined || belongsToHistory(chat, bot)) &&
    (!words || chat.title.toLowerCase().includes(words) || chat.words.toLowerCase().includes(words) || helperOf(chat.helper)?.name.toLowerCase().includes(words)))
  return { chats: chats.slice(offset), more: false }
}

/** @param {string} query */
export async function searchChats(query) {
  return (await historyPage(query)).chats
}

/** @param {{ id: string, title: string }} chat */
export async function manageChat(chat) {
  const id = botOf(chat.id)
  const active = chat.id === botSession(id) && (!id || helperOf(id))
  let exists = home.chats.some(item => item.id === chat.id)
  if (!exists && !active) {
    const { chats } = await call('/api/home/history', { id: chat.id }).catch(() => ({ chats: [] }))
    if (!chats.length) return
    chat = chats[0]
    exists = true
  }
  return chooseFrom({
    title: active ? helperOf(id)?.name ?? herName() : chat.title,
    options: [
      active ? ['gear', 'Bot settings', () => go(id ? `/bots?id=${encodeURIComponent(id)}` : '/settings?page=her')] : undefined,
      active && (home.hasOlder || home.chats.some(item => belongsToHistory(item, id))) ? ['clock', 'History', () => go(historyUrl(id))] : undefined,
      active ? undefined : ['edit', 'Rename', () => rename(chat)],
      !exists ? undefined : ['save', 'Save as a file', () => saveAsFile(chat).catch(say)],
      !exists ? undefined : ['trash', active ? 'Clear messages' : 'Delete', () => remove(chat, !!active), { danger: true }],
    ],
  })
}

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
  const name = helperOf(botOf(chat.id))?.name ?? herName()
  const words = all.filter(message => message.role !== 'tool' && message.content.trim() !== '')
    .map(message => `**${message.role === 'user' ? 'You' : name}**, ${new Date(message.createdAt).toLocaleString(locale())}\n\n${message.content.trim()}\n`)
  const address = URL.createObjectURL(new Blob([`# ${chat.title}\n\n${words.join('\n')}`], { type: 'text/markdown' }))
  h('a', { href: address, download: `${chat.title.replace(/[^\p{L}\p{N} _-]+/gu, '').trim().slice(0, 60) || 'Chat'}.md` }).click()
  setTimeout(() => URL.revokeObjectURL(address), 10_000)
}

/** @param {{ id: string, title: string }} chat @param {boolean} active */
async function remove(chat, active) {
  const done = await ask({
    title: active ? 'Clear messages?' : 'Delete this chat?',
    about: active ? 'Messages with this bot will be removed from all your devices. The bot and saved memories will stay.' : `"${chat.title}" will be gone from all your devices. What Nyx remembered from it stays in memory.`,
    action: active ? 'Clear messages' : 'Delete',
    danger: true,
    submit: async () => {
      const response = await fetch(`/api/sessions?id=${encodeURIComponent(chat.id)}`, { method: 'DELETE' })
      if (!response.ok) throw new Error('That didn\'t work. Please try again.')
      await db.dropCache(`/api/conversation?sessionId=${encodeURIComponent(chat.id)}`)
      await db.dropCache('/api/home')
    },
  })
  if (!done) return
  home.chats = home.chats.filter(other => other.id !== chat.id)
  tell()
  toast(active ? 'Messages cleared' : 'Deleted')
  const params = new URLSearchParams(location.search)
  if (params.has('history')) return
  if (location.pathname === '/' && (params.get('chat') || botSession(params.get('bot') ?? '')) === chat.id) {
    const id = botOf(chat.id)
    go(botUrl(helperOf(id)?.id))
  }
}

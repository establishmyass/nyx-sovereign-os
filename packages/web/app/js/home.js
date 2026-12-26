/** The first screen: her, what waits for the owner, and the chats. */

import { call, newKey } from './api.js'
import { chatRow, helperRow, herState, home, isLoaded, loadHome, onHome, searchChats } from './chats.js'
import { ask, chooseFrom, go, h, icon, iconButton } from './dom.js'
import { face, herName, setMood } from './face.js'
import { t } from './i18n.js'
import * as live from './live.js'
import { nowStrip } from './now.js'
import { bar } from './parts.js'

/** @type {Record<string, string>} */
const BROKEN = { model: 'Her AI model doesn\'t work', accounts: 'She can\'t read your mail or calendar', telegram: 'Telegram doesn\'t work' }
const STARTERS = [
  'What can you do for me?',
  'Every weekday at 8, tell me what I planned for the day',
  'Find me a quiet place for dinner on Friday',
]

/** Open a new chat, with words that are written already or sent at once. @param {string} [words] @param {{ send?: boolean, helper?: string }} [options] */
export function startChat(words = '', { send = false, helper } = {}) {
  const id = `${helper === undefined ? 'app-' : `app-with-${helper}--`}${newKey().slice(0, 12)}`
  if (words !== '') sessionStorage.setItem(`nyx.draft.${id}`, words)
  if (send) sessionStorage.setItem('nyx.send', id)
  go(`/?chat=${encodeURIComponent(id)}`)
}

/** What the owner can begin. */
export const createSomething = () => chooseFrom({
  title: 'New',
  options: [
    ['compose', 'Chat', () => startChat(), { sub: 'Ask her something, or give her something to do' }],
    ['helpers', 'Helper', () => go('/helpers?new=1'), { sub: 'With a face, a job and a chat of its own' }],
    ['clock', 'Plan', () => go('/plans?new=1'), { sub: 'What she does by herself, and when' }],
    ['list', 'Tracker', () => go('/library?new=1'), { sub: 'A list that you both keep' }],
    ['memory', 'Memory', () => go('/memory?new=1'), { sub: 'Something that she should know about you' }],
  ],
})

/**
 * What an update took away. It stands there until the owner closes it.
 * @param {{ kind: string, words: string, tools?: { name: string, about: string, does: string }[] }} item @param {() => unknown} refresh
 */
function changeCard({ kind, words, tools = [] }, refresh) {
  const told = () => call('/api/setup/hide', { kind })
  const names = h('small', { dir: 'auto' }, words)
  const showTools = async () => {
    const wantsSkill = await ask({
      title: 'Tools she made have stopped',
      about: h('div.stack', {}, h('p', {}, 'She no longer runs tools made from a template. A skill, or a script in her workspace, does the same. This is what they did:'),
        tools.map(({ name, about, does }) => h('div', { dir: 'auto' }, h('b', {}, name), h('p', {}, about), h('div.code', {}, h('pre', {}, h('code', {}, does)))))),
      action: 'Ask her for a skill', submit: told,
    })
    if (wantsSkill) startChat(`${t('Write a skill for each of these, or a script in your workspace:')}\n${tools.map(({ name, about, does }) => `- ${name}: ${about}\n  ${does.replaceAll('\n', '\n  ')}`).join('\n')}`)
  }
  const line = kind === 'stopped-tools'
    ? h('button.row', { type: 'button', onclick: showTools }, h('span.dotted.busy'), h('span.main', {}, h('b', {}, 'Tools she made have stopped'), names, h('small', {}, 'A skill, or a script in her workspace, does the same.')))
    : h('a.row', { href: '/helpers', data: { nav: '1' } }, h('span.dotted.busy'), h('span.main', {}, h('b', {}, 'Helpers think with the usual AI model now'), names, h('small', {}, 'Until now that was the one on your own computer.')))
  return h('div.card.with-end', {}, line, iconButton('close', 'Leave this out', () => { void told().catch(() => undefined).then(refresh) }))
}

export function homeScreen() {
  const herFace = face(132)
  const name = h('b')
  // Her face is there to be touched. The name leads to her page.
  const hero = h('div.hero', {}, herFace, h('a', { href: '/nyx', data: { nav: '1' }, title: 'Her page' }, name))
  const offline = h('div.waits-card')
  const now = nowStrip()
  const waiting = h('div.waits-card')
  const before = h('div.waits-card')
  const notice = h('div.waits-card')
  const list = h('nav.chats', { 'aria-label': 'Chats' })
  const search = h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search your chats', oninput: () => { clearTimeout(timer); timer = setTimeout(show, 180) } })
  const words = h('textarea', { rows: 1, placeholder: `Message ${herName()}`, 'aria-label': `Message ${herName()}`, onkeydown: (/** @type {KeyboardEvent} */ event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
    event.preventDefault()
    begin()
  } })
  const begin = () => { if (words.value.trim() === '') words.focus(); else startChat(words.value.trim(), { send: true }) }
  const start = h('div.start', {}, h('div.composer', {}, h('div.box', {}, words, iconButton('send', 'Send', begin, '.send'))),
    h('div.starters', {}, STARTERS.map(starter => h('button', { type: 'button', onclick: () => { words.value = t(starter); words.focus() } }, starter))))
  const el = h('div.home', {},
    h('div.scroll', {}, bar({ right: iconButton('plus', 'New', createSomething, '.round') }), hero, offline, now.el, waiting, notice, before, start, list),
    h('div.dock', {}, h('label.search', {}, icon('search'), search), iconButton('compose', 'New chat', () => startChat(), '.round.strong')))
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer

  async function show() {
    const query = search.value.trim()
    el.classList.toggle('searching', query !== '')
    name.textContent = herName()
    setMood(herFace, herState())
    now.show()
    if (live.isOnline) offline.replaceChildren()
    else if (offline.childElementCount === 0) offline.append(h('div.card.row', { role: 'status' }, h('span.dotted.bad'), h('span.main', {}, h('b', {}, 'No connection'), h('small', {}, 'You can read, and write for later.'))))
    before.replaceChildren(home.earlier === undefined || home.earlier === '' ? '' : h('a.card.row', { href: '/settings?page=her', data: { nav: '1' } }, h('span.main', {}, h('b', {}, 'She starts without a character now'), h('small', {}, 'Keep it like this, or bring the old one back.')), icon('arrow')))
    waiting.replaceChildren(...home.waiting === 0 ? [] : [h('a.card.row', { href: '/activity', data: { nav: '1' } }, h('span.badge', {}, String(home.waiting)), h('span.main', {}, h('b', {}, home.waiting === 1 ? 'Something waits for your answer' : `${home.waiting} things wait for your answer`)), icon('arrow'))])
    if (query !== '') {
      const found = await searchChats(query)
      if (query !== search.value.trim()) return
      const helpers = home.helpers.filter(helper => helper.name.toLowerCase().includes(query.toLowerCase()) && !found.some(chat => chat.helper === helper.id))
      list.replaceChildren(...found.map(chat => chatRow(chat)), ...helpers.map(helperRow))
      if (list.childElementCount === 0) list.append(h('p.none', {}, 'Nothing found.'))
      return
    }
    // A helper has one line, with the last chat. Its other chats stand on its own page.
    const seen = new Set()
    const chats = home.chats.filter(chat => chat.helper === '' || !seen.has(chat.helper) && seen.add(chat.helper))
    const others = home.helpers.filter(helper => !seen.has(helper.id))
    list.replaceChildren(...chats.map(chat => chatRow(chat)), ...others.map(helperRow))
    if (isLoaded && list.childElementCount === 0) {
      list.append(h('div.starters', {}, STARTERS.map(starter => h('button', { type: 'button', onclick: () => startChat(t(starter)) }, starter))))
    }
  }
  /** What she still needs, or what stopped working, before the owner finds out in a chat. */
  async function showNotice() {
    const { notice: item } = await call('/api/setup/notice').catch(() => ({ notice: null }))
    if (item === null || !el.isConnected) { notice.replaceChildren(); return }
    if (item.kind === 'stopped-tools' || item.kind === 'moved-helpers') { notice.replaceChildren(changeCard(item, showNotice)); return }
    const [title, words] = item.kind === 'broken' ? [BROKEN[item.step] ?? 'What works', item.words]
      : item.kind === 'missing' ? ['She needs an AI model first', 'It takes a few minutes, one step at a time.']
      : item.kind === 'look' ? ['See what works', 'New: she tries every connection for real, and shows what is missing.'] : ['Finish setting her up', 'See what works, and what she still needs.']
    const isOpen = item.kind === 'open' || item.kind === 'look'
    const line = h(`a.row${isOpen ? '' : '.card'}`, { href: item.step === '' ? '/what-works' : `/what-works?step=${item.step}`, data: { nav: '1' } }, h(`span.dotted.${item.kind === 'broken' ? 'bad' : 'busy'}`), h('span.main', {}, h('b', {}, title), h('small', {}, words)), isOpen ? '' : icon('arrow'))
    notice.replaceChildren(!isOpen ? line : h('div.card.with-end', {}, line, iconButton('close', 'Leave this out', () => { notice.replaceChildren(); void call('/api/setup/hide', {}).catch(() => undefined) })))
  }
  const offs = [onHome(show), live.on('online', show), live.on('agent:run', () => { void showNotice() })]
  queueMicrotask(() => { void showNotice() })
  void show()
  void loadHome()
  if (matchMedia('(pointer: fine) and (min-width: 960px)').matches) queueMicrotask(() => words.focus({ preventScroll: true }))
  return { el, close() { now.close(); for (const off of offs) off() } }
}

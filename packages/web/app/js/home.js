/** The main bot owns setup and pending work. Older conversations stay in History. */

import { call } from './api.js'
import { botSession, botUrl, chatRow, helperOf, historyPage, home, onHome } from './chats.js'
import { ask, go, h, icon, iconButton } from './dom.js'
import { herName } from './face.js'
import { t } from './i18n.js'
import * as live from './live.js'
import { nowStrip } from './now.js'
import { page } from './parts.js'

/** @type {Record<string, string>} */
const BROKEN = { model: 'Model unavailable', search: 'Your search service doesn\'t answer', accounts: 'Email or calendar unavailable', telegram: 'Telegram doesn\'t work' }

/**
 * Reuse the bot's conversation. Keep drafts separate from text supplied by a shortcut.
 * @param {string} [words] @param {{ send?: boolean, helper?: string, action?: 'call', computerId?: string, pairedAt?: number, app?: string }} [options]
 */
export function startChat(words = '', { send = false, helper = '', action, computerId, pairedAt, app } = {}) {
  const id = botSession(helper)
  if (words) sessionStorage.setItem(`nyx.${send ? 'submit' : 'prefill'}.${id}`, words)
  if (action) sessionStorage.setItem('nyx.' + action, id)
  if (computerId && action === 'call') sessionStorage.setItem(`nyx.voiceComputer.${id}`, computerId)
  if (words && !send) {
    const target = `nyx.target.nyx.prefill.${id}`
    if (computerId) sessionStorage.setItem(target, `${computerId}@${pairedAt}@${app ?? ''}`)
    else sessionStorage.removeItem(target)
  }
  go(botUrl(helper))
}

/** @param {string} id */
export function historyScreen(id) {
  const list = h('nav.chats', { 'aria-label': 'History' })
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  const search = h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search history', oninput: () => { generation++; clearTimeout(timer); timer = setTimeout(show, 160) } })
  const heading = h('b', { dir: 'auto' })
  const view = page({ title: 'History', back: botUrl(id) }, heading, h('label.search', {}, icon('search'), search), list)
  let generation = 0
  async function show(offset = 0) {
    const request = ++generation
    heading.textContent = helperOf(id)?.name ?? herName()
    const query = search.value.trim()
    const { chats, more } = await historyPage(query, id, offset)
    if (request !== generation) return
    if (!offset) list.replaceChildren()
    else list.querySelector('button.more')?.remove()
    list.append(...chats.map(chatRow))
    if (more) list.append(h('button.more', { type: 'button', onclick: () => { void show(offset + chats.length) } }, 'Show more'))
    if (!offset && !chats.length) list.append(h('p.none', {}, 'Nothing found.'))
  }
  const off = onHome(show)
  void show()
  return { el: view.el, close() { generation++; clearTimeout(timer); off() } }
}

/**
 * What an update took away. It stands there until the owner closes it.
 * @param {{ kind: string, words: string, tools?: { name: string, about: string, does: string }[] }} item @param {() => unknown} refresh
 */
function changeCard({ kind, words, tools = [] }, refresh) {
  const told = () => call('/api/setup/hide', { kind })
  const names = h('small', { dir: 'auto' }, words)
  const showTools = async () => {
    const wantsSkill = await ask({
      title: 'Legacy tools disabled',
      about: h('div.stack', {}, h('p', {}, 'Nyx no longer runs tools made from a template. A skill, or a script in the workspace, does the same. This is what they did:'),
        tools.map(({ name, about, does }) => h('div', { dir: 'auto' }, h('b', {}, name), h('p', {}, about), h('div.code', {}, h('pre', {}, h('code', {}, does)))))),
      action: 'Create a skill', submit: told,
    })
    if (wantsSkill) startChat(`${t('Write a skill for each of these, or a script in your workspace:')}\n${tools.map(({ name, about, does }) => `- ${name}: ${about}\n  ${does.replaceAll('\n', '\n  ')}`).join('\n')}`)
  }
  const line = kind === 'stopped-tools'
    ? h('button.row', { type: 'button', onclick: showTools }, h('span.dotted.busy'), h('span.main', {}, h('b', {}, 'Legacy tools disabled'), names, h('small', {}, 'A skill, or a script in the workspace, does the same.')))
    : h('a.row', { href: '/bots', data: { nav: '1' } }, h('span.dotted.busy'), h('span.main', {}, h('b', {}, 'Bots now use the default model'), names, h('small', {}, 'Until now that was the one on your own computer.')))
  return h('div.card.with-end', {}, line, iconButton('close', 'Leave this out', () => { void told().catch(() => undefined).then(refresh) }))
}

export function primaryInfo() {
  const offline = h('div.waits-card')
  const now = nowStrip()
  const waiting = h('div.waits-card')
  const notice = h('div.waits-card')
  const el = h('div.primary-info', {}, offline, now.el, waiting, notice)
  function show() {
    now.show()
    if (live.isOnline) offline.replaceChildren()
    else if (offline.childElementCount === 0) offline.append(h('div.card.row', { role: 'status' }, h('span.dotted.bad'), h('span.main', {}, h('b', {}, 'No connection'), h('small', {}, 'You can read, and write for later.'))))
    waiting.replaceChildren(...home.waiting === 0 ? [] : [h('a.card.row', { href: '/activity', data: { nav: '1' } }, h('span.badge', {}, String(home.waiting)), h('span.main', {}, h('b', {}, home.waiting === 1 ? 'Something waits for your answer' : `${home.waiting} things wait for your answer`)), icon('arrow'))])
  }
  /** What she still needs, or what stopped working, before the owner finds out in a chat. */
  async function showNotice() {
    const { notice: item, first } = await call('/api/setup/notice').catch(() => ({ notice: null }))
    if (item === null || !el.isConnected) { notice.replaceChildren(); return }
    let skipped = false
    try { skipped = sessionStorage.getItem('nyx.setupLater') === '1' } catch { /* Storage unavailable. */ }
    if (first && location.search === '' && !skipped && !sessionStorage.getItem(`nyx.draft.${botSession()}`)) {
      history.replaceState(history.state, '', '/what-works?step=model')
      go('/what-works?step=model')
      return
    }
    if (item.kind === 'stopped-tools' || item.kind === 'moved-helpers') { notice.replaceChildren(changeCard(item, showNotice)); return }
    const [title, note] = item.kind === 'broken' ? [BROKEN[item.step] ?? 'What works', item.words]
      : item.kind === 'missing' ? ['Connect a model', 'Connect a model to chat. Everything else here is optional.']
      : item.kind === 'look' ? ['See what works', 'New: Nyx tries every connection for real, and shows what is missing.'] : ['Finish setup', 'Check your connections and finish setup.']
    const isOpen = item.kind === 'open' || item.kind === 'look'
    const line = h(`a.row${isOpen ? '' : '.card'}`, { href: item.step === '' ? '/what-works' : `/what-works?step=${item.step}`, data: { nav: '1' } }, h(`span.dotted.${item.kind === 'broken' ? 'bad' : 'busy'}`), h('span.main', {}, h('b', {}, title), h('small', {}, note)), isOpen ? '' : icon('arrow'))
    notice.replaceChildren(!isOpen ? line : h('div.card.with-end', {}, line, iconButton('close', 'Leave this out', () => { notice.replaceChildren(); void call('/api/setup/hide', {}).catch(() => undefined) })))
  }
  const offs = [onHome(show), live.on('online', show), live.on('agent:run', () => { void showNotice() })]
  queueMicrotask(() => { void showNotice() })
  void show()
  return { el, close() { now.close(); for (const off of offs) off() } }
}

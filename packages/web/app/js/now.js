/** What she works on right now, as a strip on the first screen that can be folded. It is gone when nothing runs. */

import { runTitle } from './activity.js'
import { call } from './api.js'
import { botSession, helperOf, home, loadHome } from './chats.js'
import { buzz, h, icon, iconButton, say, toast } from './dom.js'
import { face } from './face.js'
import { tellGoal } from './goals.js'
import { t } from './i18n.js'

/** @typedef {{ kind: 'goal' | 'helper' | 'plan' | 'chat', id: string, title: string, state: 'works' | 'asks' | 'soon', steps: number, done: number, of: number, chat: string, helper: string }} Work */

/** @type {Record<string, [string, any]>} */
const KINDS = { goal: ['Goal', 'spark'], helper: ['Bot', 'helpers'], plan: ['Plan', 'clock'], chat: ['Chat', 'chat'] }
const MOST = 5

/** @param {Work} work */
function row(work) {
  const [kind = '', image] = KINDS[work.kind] ?? []
  const helper = helperOf(work.helper)
  const isAsking = work.state === 'asks'
  const title = work.kind === 'goal' ? work.title : runTitle(work.title)
  const far = work.of > 0 ? t(`${work.done} of ${work.of} done`) : work.steps > 0 ? t(`${work.steps} ${work.steps === 1 ? 'step' : 'steps'}`) : ''
  const about = [helper?.name ?? t(kind), isAsking ? t('Waiting for your answer') : work.state === 'soon' ? t('Goes on soon') : '', far].filter(Boolean).join(' · ')
  // Every question stands under Activity. One of a chat is also in the chat, with what led to it.
  const href = work.kind === 'goal' ? `/activity?goal=${encodeURIComponent(work.id)}` : isAsking && work.kind !== 'chat' ? '/activity' : `/?chat=${encodeURIComponent(work.chat)}`
  const stop = async () => {
    try {
      if (work.kind === 'goal') await call('/api/activity/goal', { id: work.id, decision: 'pause' })
      else await call('/api/runs/stop', { runId: work.id })
      buzz()
      toast(work.kind === 'goal' ? 'Put aside. You find it under Activity.' : 'Stopped')
      await loadHome()
    } catch (error) { say(error) }
  }
  const steer = async () => {
    const { goals } = await call('/api/activity')
    const goal = goals.find((/** @type {any} */ item) => item.id === work.id)
    if (goal !== undefined && await tellGoal(goal)) await loadHome()
  }
  return h('div.with-end', { data: { state: work.state } },
    h('a.row', { href, data: { nav: '1' } },
      helper === undefined ? h(`span.mark${work.state === 'soon' ? '' : '.busy'}`, {}, icon(isAsking ? 'alert' : image)) : face(36, helper.look),
      h('span.main', {}, h('b.one-line', { dir: 'auto' }, title), h(isAsking ? 'small.waits' : 'small', { dir: 'auto' }, about),
        work.of > 0 ? h('progress', { value: work.done, max: work.of, 'aria-hidden': 'true' }) : '')),
    work.kind === 'goal' ? iconButton('edit', `Tell Nyx something about "${title}"`, () => { steer().catch(say) }) : '',
    iconButton('stop', `Stop "${title}"`, stop))
}

/** @returns {{ el: HTMLElement, show: () => void, close: () => void }} */
export function nowStrip() {
  const el = h('div.waits-card.now-strip')
  let shown = ''
  function show() {
    const all = (home.now ?? []).filter(work => work.kind !== 'chat' || work.chat !== botSession())
    const next = JSON.stringify([all, home.helpers])
    if (next === shown) return
    shown = next
    if (all.length === 0) { el.replaceChildren(); return }
    // The numbers change while somebody goes through the strip, and the keyboard stays where it was.
    const nameOf = (/** @type {Element} */ item) => item.getAttribute('aria-label') ?? item.getAttribute('href') ?? item.tagName
    const focused = document.activeElement !== null && el.contains(document.activeElement) ? nameOf(document.activeElement) : ''
    const asking = all.filter(work => work.state === 'asks').length
    el.replaceChildren(h('details.fold.card', { open: localStorage.getItem('nyx.now') !== 'closed', ontoggle: (/** @type {any} */ event) => { if (event.target.open) localStorage.removeItem('nyx.now'); else localStorage.setItem('nyx.now', 'closed') } },
      h('summary.row', {}, h('span.dotted.busy'), h('span.main', {}, h('b', {}, 'At work now')), asking > 0 ? h('span.badge', { role: 'img', 'aria-label': `${asking} waiting for you` }, String(asking)) : h('span.value', {}, String(all.length)), icon('arrow')),
      all.slice(0, MOST).map(row),
      all.length > MOST ? h('a.row.more', { href: '/activity', data: { nav: '1' } }, 'Show all') : ''))
    if (focused !== '') /** @type {HTMLElement | undefined} */ ([...el.querySelectorAll('summary, a, button')].find(item => nameOf(item) === focused))?.focus()
  }
  // Steps come without an event, so the numbers are read again while something runs.
  const timer = setInterval(() => { if (document.visibilityState === 'visible' && el.childElementCount > 0) void loadHome() }, 8000)
  return { el, show, close: () => clearInterval(timer) }
}

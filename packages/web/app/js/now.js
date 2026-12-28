/** What she works on right now, as a strip on the first screen that can be folded. It is gone when nothing runs. */

import { runTitle } from './activity.js'
import { call } from './api.js'
import { botSession, helperOf, home, loadHome } from './chats.js'
import { buzz, h, icon, iconButton, say, toast } from './dom.js'
import { face } from './face.js'
import { tellGoal } from './goals.js'
import { isZh, t } from './i18n.js'
import { on } from './live.js'

/** @typedef {{ kind: 'goal' | 'helper' | 'plan' | 'chat', id: string, title: string, state: 'works' | 'asks' | 'soon', steps: number, done: number, of: number, chat: string, helper: string }} Work */

/** @type {Record<string, [string, any]>} */
const KINDS = { goal: ['Goal', 'spark'], helper: ['Bot', 'helpers'], plan: ['Plan', 'clock'], chat: ['Chat', 'chat'] }
const MOST = 5
const paused = () => isZh() ? '已暂停，等待核对' : 'Paused for review'
const needsReview = goal => goal?.status === 'asking' && goal.question === 'delivery'

/** @param {Work} work @param {boolean | undefined} review Undefined until the reason is known.
 * @param {() => Promise<void>} refresh */
function row(work, review, refresh) {
  const [kind = '', image] = KINDS[work.kind] ?? []
  const helper = helperOf(work.helper)
  const isAsking = work.state === 'asks'
  const title = work.kind === 'goal' ? work.title : runTitle(work.title)
  const far = work.of > 0 ? t(`${work.done} of ${work.of} done`) : work.steps > 0 ? t(`${work.steps} ${work.steps === 1 ? 'step' : 'steps'}`) : ''
  const about = [helper?.name ?? t(kind), review ? paused() : isAsking ? t('Waiting for your answer') : work.state === 'soon' ? t('Goes on soon') : '', far].filter(Boolean).join(' · ')
  // Every question stands under Activity. One of a chat is also in the chat, with what led to it.
  const href = work.kind === 'goal' ? `/activity?goal=${encodeURIComponent(work.id)}` : isAsking && work.kind !== 'chat' ? '/activity' : `/?chat=${encodeURIComponent(work.chat)}`
  const stop = async () => {
    try {
      if (work.kind === 'goal') {
        const saved = await call('/api/activity/goal', { id: work.id, decision: 'pause' })
        if (needsReview(saved)) toast(paused())
        else if (saved.status === 'paused') { buzz(); toast('Put aside. You find it under Activity.') }
      } else if ((await call('/api/runs/stop', { runId: work.id })).stopped === true) {
        buzz()
        toast('Stopped')
      }
      await refresh()
    } catch (error) { say(error) }
  }
  const steer = async () => {
    // Read the current revision and choices only when the owner opens the form.
    const { goals } = await call('/api/goals')
    const goal = goals.find((/** @type {any} */ item) => item.id === work.id)
    if (needsReview(goal)) await tellGoal(goal, 'checked')
    else if (goal && !review) await tellGoal(goal)
    await refresh()
  }
  return h('div.with-end', { data: { state: work.state } },
    h('a.row', { href, data: { nav: '1' } },
      helper === undefined ? h(`span.mark${work.state === 'soon' ? '' : '.busy'}`, {}, icon(isAsking ? 'alert' : image)) : face(36, helper.look),
      h('span.main', {}, h('b.one-line', { dir: 'auto' }, title), h(isAsking ? 'small.waits' : 'small', { dir: 'auto' }, about),
        work.of > 0 ? h('progress', { value: work.done, max: work.of, 'aria-hidden': 'true' }) : '')),
    review ? h('button.small', { type: 'button', onclick: () => steer().catch(say),
      'aria-label': isZh() ? `核对“${title}”中断的操作` : `Review interrupted steps for "${title}"` }, isZh() ? '核对' : 'Review')
      : review === undefined ? '' : [
        work.kind === 'goal' ? iconButton('edit', `Tell Nyx something about "${title}"`, () => steer().catch(say)) : '',
        iconButton('stop', `Stop "${title}"`, stop),
      ])
}

/** @returns {{ el: HTMLElement, show: () => void, close: () => void }} */
export function nowStrip() {
  const el = h('div.waits-card.now-strip')
  let shown = ''
  // Home only says "asks". Share one lookup among visible goals, keeping no
  // private goal details in the home data or the offline cache.
  let checked = ''
  /** @type {Map<string, boolean>} */
  const reviews = new Map()
  const invalidate = () => { checked = ''; reviews.clear() }
  const refresh = () => { invalidate(); return loadHome() }
  const offs = [on('goals:changed', invalidate), on('online', invalidate)]
  let generation = 0
  function show() {
    const all = (home.now ?? []).filter(work => work.kind !== 'chat' || work.chat !== botSession())
    const visible = all.slice(0, MOST)
    const waiting = visible.filter(work => work.kind === 'goal' && work.state === 'asks').map(work => work.id)
    const ids = JSON.stringify(waiting)
    if (checked !== ids) {
      checked = ids
      reviews.clear()
      const current = ++generation
      if (waiting.length) void call('/api/goals').then(({ goals }) => {
        if (generation !== current || checked !== ids) return
        for (const goal of goals) if (waiting.includes(goal.id)) reviews.set(goal.id, needsReview(goal))
        show()
      }).catch(() => { if (generation === current) invalidate() })
    }
    const review = work => waiting.includes(work.id) && work.kind === 'goal' ? reviews.get(work.id) : false
    const next = JSON.stringify([all, home.helpers, visible.map(review)])
    if (next === shown) return
    shown = next
    if (all.length === 0) { el.replaceChildren(); return }
    // The numbers change while somebody goes through the strip, and the keyboard stays where it was.
    const nameOf = (/** @type {Element} */ item) => item.getAttribute('aria-label') ?? item.getAttribute('href') ?? item.tagName
    const focused = document.activeElement !== null && el.contains(document.activeElement) ? nameOf(document.activeElement) : ''
    const asking = all.filter(work => work.state === 'asks').length
    el.replaceChildren(h('details.fold.card', { open: localStorage.getItem('nyx.now') !== 'closed', ontoggle: (/** @type {any} */ event) => { if (event.target.open) localStorage.removeItem('nyx.now'); else localStorage.setItem('nyx.now', 'closed') } },
      h('summary.row', {}, h('span.dotted.busy'), h('span.main', {}, h('b', {}, 'At work now')), asking > 0 ? h('span.badge', { role: 'img', 'aria-label': `${asking} waiting for you` }, String(asking)) : h('span.value', {}, String(all.length)), icon('arrow')),
      visible.map(work => row(work, review(work), refresh)),
      all.length > MOST ? h('a.row.more', { href: '/activity', data: { nav: '1' } }, 'Show all') : ''))
    if (focused !== '') /** @type {HTMLElement | undefined} */ ([...el.querySelectorAll('summary, a, button')].find(item => nameOf(item) === focused))?.focus()
  }
  // Steps come without an event, so the numbers are read again while something runs.
  const timer = setInterval(() => { if (document.visibilityState === 'visible' && el.childElementCount > 0) void loadHome() }, 8000)
  return { el, show, close: () => { clearInterval(timer); invalidate(); for (const off of offs) off() } }
}

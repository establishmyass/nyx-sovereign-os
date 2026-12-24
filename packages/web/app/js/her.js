/** Her page: who she is, and four sides of her: what she did, what she plans, what she remembers, and how she works. */

import { activitySide } from './activity.js'
import { load } from './api.js'
import { home, onHome } from './chats.js'
import { h, icon } from './dom.js'
import { face, herName, setLook, setMood } from './face.js'
import { t } from './i18n.js'
import * as live from './live.js'
import { memorySide } from './memory.js'
import { bar } from './parts.js'
import { plansSide } from './plans.js'
import { playbooksSide } from './playbooks.js'

/** @type {Record<string, [any, string, () => { el: HTMLElement, close: () => void }]>} */
const SIDES = {
  activity: ['activity', 'Activity', activitySide],
  plans: ['clock', 'Plans', plansSide],
  memory: ['memory', 'Memory', memorySide],
  playbooks: ['book', 'Playbooks', playbooksSide],
}

/** @param {keyof typeof SIDES} side */
export function herScreen(side) {
  let closed = false
  const herFace = face(104)
  const name = h('h1', {}, herName())
  const state = h('p', { role: 'status' })
  const show = () => {
    const busy = home.chats.some(chat => chat.isBusy)
    name.textContent = herName()
    state.textContent = t(!live.isOnline ? 'Offline' : home.waiting > 0 ? `${home.waiting} waiting for you` : busy ? 'Working on it' : 'Online')
    setMood(herFace, home.waiting > 0 ? 'attention' : busy ? 'thinking' : 'idle')
  }
  show()
  const content = /** @type {typeof SIDES[string]} */ (SIDES[side])[2]()
  const el = h('div.scroll', {}, bar({ back: '/' }), h('div.page.her-page', {},
    h('header.profile', {},
      h('a.look', { href: '/settings?page=look', data: { nav: '1' }, 'aria-label': 'Change her look', title: 'Change her look' }, herFace, h('span.pen', {}, icon('edit'))),
      name, state),
    h('nav.sides', { 'aria-label': 'Her page' }, Object.entries(SIDES).map(([id, [image, label]]) => h('a', { href: `/${id}`, data: { nav: '1' }, 'aria-current': id === side ? 'page' : undefined }, icon(image), h('span', {}, label)))),
    content.el))
  const offs = [onHome(show), live.on('online', show)]
  void load('/api/nyx', ({ avatar, persona }) => { if (!closed) { setLook(avatar, persona.agentName); show() } }).catch(() => undefined)
  return { el, close() { closed = true; content.close(); for (const off of offs) off() } }
}

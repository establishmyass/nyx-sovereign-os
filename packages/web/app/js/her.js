/** Her page: who she is, and three sides of her: what she did, what she plans, and what she remembers. */

import { activitySide } from './activity.js'
import { load } from './api.js'
import { herState, onHome } from './chats.js'
import { h, icon } from './dom.js'
import { face, herName, setLook, setMood } from './face.js'
import { memorySide } from './memory.js'
import { bar, group, row } from './parts.js'
import { plansSide } from './plans.js'

/** @type {Record<string, [any, string, () => { el: HTMLElement, close: () => void }]>} */
const SIDES = {
  activity: ['activity', 'Activity', activitySide],
  plans: ['clock', 'Plans', plansSide],
  memory: ['memory', 'Memory', memorySide],
}

/** @param {keyof typeof SIDES} side */
export function herScreen(side) {
  let closed = false
  const herFace = face(88)
  const name = h('h1', {}, herName())
  const show = () => {
    name.textContent = herName()
    setMood(herFace, herState())
  }
  show()
  const content = /** @type {typeof SIDES[string]} */ (SIDES[side])[2]()
  const el = h('div.scroll', {}, bar({ back: '/' }), h('div.page.her-page', {},
    h('header.profile', {},
      h('div.look', {}, herFace, h('a.pen', { href: '/settings?page=look', data: { nav: '1' }, 'aria-label': 'Change her look', title: 'Change her look' }, icon('edit'))),
      name),
    h('nav.sides', { 'aria-label': 'Her page' }, Object.entries(SIDES).map(([id, [image, label]]) => h('a', { href: `/${id}`, data: { nav: '1' }, 'aria-current': id === side ? 'page' : undefined }, icon(image), h('span', {}, label)))),
    side === 'memory' ? group('', [row({ title: 'Library', sub: 'The pages, trackers and files that she made for you', lead: 'library', href: '/library' })]) : '',
    content.el))
  const offs = [onHome(show)]
  void load('/api/nyx', ({ avatar, persona }) => { if (!closed) { setLook(avatar, persona.agentName); show() } }).catch(() => undefined)
  return { el, close() { closed = true; content.close(); for (const off of offs) off() } }
}

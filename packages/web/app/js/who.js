/** Who she is: her names, and how the owner wants her to be. Everything else grows out of their work together. */

import { call } from './api.js'
import { h, say, toast } from './dom.js'
import { face, setLook } from './face.js'
import { t } from './i18n.js'
import { group, row, textRow } from './parts.js'

/** Wishes that many people have. A press writes one into the field. */
const IDEAS = ['Short answers.', 'Tell me when I\'m wrong.', 'Explain things simply.', 'A bit of humor is fine.']

/** @param {{ persona: any, avatar: any }} data */
export function whoPage({ persona, avatar }) {
  const save = async (/** @type {object} */ patch) => {
    const { persona: next } = await call('/api/nyx/her', patch)
    persona = next
    setLook(avatar, persona.agentName)
  }
  const wish = h('textarea', { id: 'charter', rows: 5, maxlength: 4000, placeholder: 'For example: Keep answers short. Ask before you change my calendar.', 'aria-label': 'Custom instructions', value: persona.customCharter,
    onchange: () => save({ customCharter: wish.value }).then(() => toast('Saved'), say) })
  const add = (/** @type {string} */ words) => {
    if (wish.value.includes(t(words))) return
    wish.value = [wish.value.trim(), t(words)].filter(Boolean).join('\n')
    save({ customCharter: wish.value }).then(() => toast('Saved'), say)
  }
  return [
    h('div.center', {}, face(104), h('a.button.small', { href: '/settings?page=look', data: { nav: '1' } }, 'Edit avatar')),
    group('', [
      textRow({ title: 'Bot name', id: 'her-name', value: persona.agentName, change: value => save({ agentName: value }) }),
      textRow({ title: 'Your name', id: 'your-name', value: persona.ownerTitle, placeholder: 'No name yet', change: value => save({ ownerTitle: value }) }),
    ]),
    h('section.group', {}, h('div.label', {}, h('h2', {}, 'Custom instructions')), h('div.card.write-card', {}, wish),
      h('div.starters.ideas', {}, IDEAS.map(words => h('button', { type: 'button', onclick: () => add(words) }, words))),
      h('p.note', {}, 'Optional. Set preferences for how Nyx responds and works with you.')),
    group('', [row({ title: 'Preferences', sub: 'Review or edit learned preferences', href: '/memory' })]),
  ]
}

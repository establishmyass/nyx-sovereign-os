/** Who she is: her names, and how the owner wants her to be. Everything else grows out of their work together. */

import { call } from './api.js'
import { h, say, toast } from './dom.js'
import { face, setLook } from './face.js'
import { t } from './i18n.js'
import { group, row, textRow } from './parts.js'

/** Wishes that many people have. A press writes one into the field. */
const IDEAS = ['Short answers.', 'Tell me when I\'m wrong.', 'Explain things simply.', 'A bit of humor is fine.']

/** @param {{ persona: any, avatar: any }} data @param {() => Promise<void>} refresh */
export function whoPage({ persona, avatar }, refresh) {
  const save = async (/** @type {object} */ patch) => {
    const { persona: next } = await call('/api/nyx/her', patch)
    persona = next
    setLook(avatar, persona.agentName)
  }
  const wish = h('textarea', { id: 'charter', rows: 5, maxlength: 4000, placeholder: 'For example: Keep answers short. Ask before you change my calendar.', 'aria-label': 'How she should be', value: persona.customCharter,
    onchange: () => save({ customCharter: wish.value }).then(() => toast('Saved'), say) })
  const add = (/** @type {string} */ words) => {
    if (wish.value.includes(t(words))) return
    wish.value = [wish.value.trim(), t(words)].filter(Boolean).join('\n')
    save({ customCharter: wish.value }).then(() => toast('Saved'), say)
  }
  const { earlier } = persona
  const answer = (/** @type {'keep' | 'drop'} */ character) => save({ character, words: t(earlier.words) }).then(refresh, say)
  return [
    h('div.center', {}, h('a.look', { href: '/settings?page=look', data: { nav: '1' }, 'aria-label': 'Change her look', title: 'Change her look' }, face(104)), h('a.button.small', { href: '/settings?page=look', data: { nav: '1' } }, 'Change her look')),
    earlier === undefined ? '' : h('div.question', {},
      h('h3', {}, h('span', {}, 'She has no character any more')),
      h('p', {}, t('Before the update she had this one:'), ' ', h('b', {}, earlier.label), '. ', t('Now she starts without one, and gets to know you from what you do together.')),
      h('div.buttons', {},
        h('button.primary', { type: 'button', onclick: () => answer('drop') }, 'Leave it like this'),
        h('button', { type: 'button', onclick: () => answer('keep') }, 'Bring it back'))),
    group('', [
      textRow({ title: 'Her name', id: 'her-name', value: persona.agentName, change: value => save({ agentName: value }) }),
      textRow({ title: 'She calls you', id: 'your-name', value: persona.ownerTitle, placeholder: 'No name yet', change: value => save({ ownerTitle: value }) }),
    ]),
    h('section.group', {}, h('div.label', {}, h('h2', {}, 'How she should be')), h('div.card.write-card', {}, wish),
      h('div.starters.ideas', {}, IDEAS.map(words => h('button', { type: 'button', onclick: () => add(words) }, words))),
      h('p.note', {}, 'You don\'t have to write anything. She starts plain and friendly, and learns how you like things.')),
    group('', [row({ title: 'What she learned', sub: 'How she works with you, and why', href: '/memory' })]),
  ]
}

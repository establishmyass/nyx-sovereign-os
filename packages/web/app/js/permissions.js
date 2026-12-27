/** Permissions: one choice for everything, and the owner's own for each kind of step. */

import { OfflineError, call, load } from './api.js'
import { ask, buzz, h, say, toast } from './dom.js'
import { t } from './i18n.js'
import { group, nothing, selectRow } from './parts.js'
import { workspacePart } from './workspace.js'

/** @type {Record<string, string>} */
const CHOICES = { allow: 'Always', ask: 'Ask', deny: 'Never' }

/** @param {() => boolean} isClosed */
export function permissionsPage(isClosed) {
  const body = h('div.stack')

  /** @param {any} data */
  function show({ active, presets, groups }) {
    const choose = async (/** @type {any} */ preset) => {
      if (preset.id === active) return
      const take = () => call('/api/autonomy/preset', { id: preset.id })
      try {
        if (preset.id === 'full-access') {
          if (!await ask({ title: 'Give her full access?', about: 'She then writes to people, signs in to websites and controls your other computers without asking. Something that she read could lead her to a mistake that can\'t be undone.', action: 'Full access', danger: true, submit: take })) return
        } else await take()
        buzz()
        toast('Saved')
        await refresh()
        const chosen = /** @type {any} */ (body.querySelector('[aria-checked=true]'))
        chosen?.focus()
      } catch (error) { say(error) }
    }
    body.replaceChildren(
      h('section.group', {}, h('div.card', { role: 'radiogroup', 'aria-label': 'How much she may do by herself' }, presets.map((/** @type {any} */ preset) =>
        h('button.row', { type: 'button', role: 'radio', 'aria-checked': String(preset.id === active), onclick: () => choose(preset) }, h('span.main', {}, h('b', {}, preset.label), h('small', {}, preset.summary)), h('span.pickmark')))),
      active === '' ? h('p.note', {}, 'You chose none of these yet, so what stands below counts.') : '', h('p.note', {}, 'A few dangerous commands stay blocked either way.')),
      group('Your own choice for each kind of step', groups.map((/** @type {any} */ item) => selectRow({
        title: item.label,
        options: [['', `${t(active === '' ? 'As usual' : 'As above')}: ${t(CHOICES[item.usual] ?? '')}`], ...Object.entries(CHOICES).filter(([id]) => id !== 'allow' || item.mayAlways)],
        value: item.isOwn ? item.choice : '',
        change: value => call('/api/nyx/policy', { id: item.id, choice: value }),
      })), { note: 'What you choose here stays when you take another preset. Always: she does it without asking. Ask: she shows you the exact step first. Never: she can\'t do it.' }),
    )
  }
  async function refresh() {
    try {
      await load('/api/autonomy/presets', (data) => { if (!isClosed()) show(data) })
    } catch (error) {
      if (!(error instanceof OfflineError)) say(error)
      else if (body.childElementCount === 0) body.append(nothing('This needs a connection the first time.'))
    }
  }
  void refresh()
  return [body, workspacePart(isClosed)]
}

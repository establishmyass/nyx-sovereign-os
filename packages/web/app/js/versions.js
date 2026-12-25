/** What a memory, a rule or a skill said before, and what was deleted, for the owner to bring back. */

import { call } from './api.js'
import { ask, h, leaveDialog, say, toast, when } from './dom.js'
import { t } from './i18n.js'
import { row } from './parts.js'

/** @typedef {'memory' | 'rule' | 'skill'} Kind */
/** @typedef {{ id: string, n: number, at: number, by: string, text: string }} Version */

/** @type {Record<string, string>} */
const BY = { owner: 'You changed it', nyx: 'She changed it', tidying: 'She tidied up', found: 'It was like this' }
/** @type {Record<string, string>} */
const GONE_BY = { owner: 'You deleted it', nyx: 'She deleted it', tidying: 'It was there twice', found: 'Deleted with another version of Nyx' }

/** @param {Version} version @param {Record<string, string>} words @param {...any} buttons */
const line = ({ at, by, text }, words, ...buttons) => h('div.row.wrap', {},
  h('span.main', {}, h('small', {}, `${t(words[by] ?? '')} · ${when(at)}`), h('p.as-written', { dir: 'auto' }, text)), h('div.buttons', {}, buttons))

/**
 * The button in a dialog that shows what stood there before. The dialog closes when one is brought back.
 * @param {Kind} kind @param {string} id @param {() => unknown} done
 */
export function earlierButton(kind, id, done) {
  const button = h('button.plain', { type: 'button', onclick: async (/** @type {any} */ event) => {
    try {
      /** @type {{ earlier: Version[] }} */
      const { earlier } = await call(`/api/versions?kind=${kind}&id=${encodeURIComponent(id)}`)
      if (earlier.length === 0) { button.replaceWith(h('p.note', {}, 'It never said anything else.')); return }
      leaveDialog(event)
      await ask({
        title: 'Earlier versions', cancel: null, action: 'Close', submit: () => undefined,
        fields: [h('div.card.versions', {}, earlier.map(version => line(version, BY, h('button.small', { type: 'button', onclick: async (/** @type {any} */ press) => {
          try {
            await call('/api/versions/back', { kind, id: version.id, n: version.n })
            leaveDialog(press)
            toast('It is like that again.')
          } catch (error) { say(error) }
        } }, 'Bring it back'))))],
      })
      await done()
    } catch (error) { say(error) }
  } }, 'Earlier versions')
  return button
}

/**
 * The line that leads to what was deleted. It stays away while there is nothing.
 * @param {Kind} kind @param {() => unknown} done
 */
export function goneRow(kind, done) {
  const place = h('div.card', { hidden: true })
  const open = async (/** @type {Version[]} */ gone) => {
    const act = (/** @type {string} */ path, /** @type {Version} */ version, /** @type {string} */ words) => async (/** @type {any} */ event) => {
      try {
        await call(path, { kind, id: version.id, n: version.n })
        event.target.closest('.row').remove()
        toast(words)
      } catch (error) { say(error) }
    }
    await ask({
      title: 'Recently deleted', about: 'She doesn\'t see these any more. After 30 days nothing of them is left.', cancel: null, action: 'Close', submit: () => undefined,
      fields: [h('div.card.versions', {}, gone.map(version => line(version, GONE_BY,
        h('button.small', { type: 'button', onclick: act('/api/versions/back', version, 'It is there again.') }, 'Bring it back'),
        h('button.small.danger', { type: 'button', onclick: act('/api/versions/forget', version, 'Nothing of it is left.') }, 'Delete for good'))))],
    })
    await refresh()
    await done()
  }
  const refresh = async () => {
    // Without a connection the line just stays away.
    const { gone } = await call(`/api/versions/gone?kind=${kind}`).catch(() => ({ gone: [] }))
    place.hidden = gone.length === 0
    place.replaceChildren(gone.length === 0 ? '' : row({ title: 'Recently deleted', value: String(gone.length), onclick: () => { void open(gone) } }))
  }
  void refresh()
  return { el: place, refresh }
}

/** What a memory, a rule or a skill said before, and what was deleted, for the owner to bring back. */

import { call } from './api.js'
import { ask, h, leaveDialog, say, toast, when } from './dom.js'
import { t } from './i18n.js'
import { row } from './parts.js'

/** @typedef {'memory' | 'rule' | 'skill' | 'other'} Kind `other` is a promise, or how two people belong together */
/** @typedef {{ id: string, n: number, at: number, by: string, text: string, category?: string, pinned?: boolean }} Version */
/** @typedef {(version: Version) => string} More what else to say about one, such as its kind */

/** @type {Record<string, string>} */
export const BY = { owner: 'You changed it', nyx: 'She changed it', tidying: 'She tidied up', found: 'It was like this' }
/** @type {Record<string, string>} */
export const GONE_BY = { owner: 'You deleted it', nyx: 'She deleted it', tidying: 'It was there twice', found: 'Deleted with another version of Nyx' }

/** @param {Version} version @param {Record<string, string>} words @param {More} more @param {...any} buttons */
const line = (version, words, more, ...buttons) => h('div.row.wrap', {},
  h('span.main', {}, h('small', {}, [t(words[version.by] ?? ''), when(version.at), more(version)].filter(Boolean).join(' · ')), h('p.as-written', { dir: 'auto' }, version.text)), h('div.buttons', {}, buttons))

/** For what changes a lot or can't be taken back, so it needs a second press. @param {string} label @param {string} sure @param {(event: any) => Promise<unknown>} work */
export function twice(label, sure, work) {
  const button = h('button.small.plain.danger', { type: 'button', onclick: (/** @type {any} */ event) => {
    if (button.classList.contains('plain')) {
      button.classList.remove('plain')
      button.textContent = t(sure)
    } else void work(event)
  } }, label)
  return button
}
/** @param {(event: any) => Promise<unknown>} work */
const forGood = work => twice('Delete for good', 'Really delete it?', work)

/** Do something with one line, and take it off the list. @param {string} path @param {object} body @param {string} words */
const act = (path, body, words) => async (/** @type {any} */ event) => {
  try {
    await call(path, body)
    event.target.closest('.row').remove()
    toast(words)
  } catch (error) { say(error) }
}

/**
 * The button in a dialog that shows what stood there before. It opens on top, so nothing that is typed there gets lost,
 * and both close when one is brought back.
 * @param {Kind} kind @param {string} id @param {() => unknown} done @param {More} [more]
 */
export function earlierButton(kind, id, done, more = () => '') {
  const button = h('button.plain', { type: 'button', onclick: async (/** @type {any} */ event) => {
    try {
      /** @type {{ earlier: Version[] }} */
      const { earlier } = await call(`/api/versions?kind=${kind}&id=${encodeURIComponent(id)}`)
      if (earlier.length === 0) { button.replaceWith(h('p.note', {}, 'It never said anything else.')); return }
      let isBack = false
      await ask({
        title: 'Earlier versions', cancel: null, action: 'Close', submit: () => undefined,
        fields: [h('div.card.versions', {}, earlier.map(version => line(version, BY, more, h('button.small', { type: 'button', onclick: async (/** @type {any} */ press) => {
          try {
            await call('/api/versions/back', { kind, id: version.id, n: version.n })
            isBack = true
            leaveDialog(press)
            toast('It is like that again.')
          } catch (error) { say(error) }
        } }, 'Bring it back'), forGood(act('/api/versions/forget', { kind, id: version.id, n: version.n }, 'Removed from version history.')))))],
      })
      if (!isBack) return
      leaveDialog(event)
      await done()
    } catch (error) { say(error) }
  } }, 'Earlier versions')
  return button
}

/**
 * The line that leads to what was deleted. It stays away while there is nothing.
 * @param {Kind} kind @param {() => unknown} done @param {More} [more]
 */
export function goneRow(kind, done, more = () => '') {
  const place = h('div.card', { hidden: true })
  const open = async (/** @type {Version[]} */ gone) => {
    await ask({
      title: 'Recently deleted', about: 'You can restore these for 30 days. Original chats and backups remain. Other services may retain earlier requests.', cancel: null, action: 'Close', submit: () => undefined,
      fields: [h('div.card.versions', {}, gone.map(version => line(version, GONE_BY, more,
        h('button.small', { type: 'button', onclick: act('/api/versions/back', { kind, id: version.id, n: version.n }, 'It is there again.') }, 'Bring it back'),
        forGood(act('/api/versions/forget', { kind, id: version.id }, 'Removed from version history.')))))],
    })
    await refresh()
    await done()
  }
  const refresh = async () => {
    // Without a connection the line just stays away.
    const { gone } = await call(`/api/versions/gone?kind=${kind}`).catch(() => ({ gone: [] }))
    place.hidden = gone.length === 0
    place.replaceChildren(gone.length === 0 ? '' : row({ title: kind === 'other' ? 'Deleted promises and relations' : 'Recently deleted', value: String(gone.length), onclick: async () => {
      try {
        const fresh = await call(`/api/versions/gone?kind=${kind}`)
        await open(fresh.gone)
      } catch (error) { say(error) }
    } }))
  }
  void refresh()
  return { el: place, refresh }
}

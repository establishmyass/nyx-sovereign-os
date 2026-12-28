/** A private, on-demand view of the conversation ledger. */
import { call } from './api.js'
import { h, iconButton, when } from './dom.js'
import { t } from './i18n.js'
import { group, row } from './parts.js'

const fixed = (/** @type {number} */ value) => '$' + value.toFixed(value === 0 || value >= 0.1 ? 2 : 6)
const states = /** @type {Record<string, string>} */ ({ '': 'Working', done: 'Done', failed: 'Failed', stopped: 'Stopped' })

/** @param {string} sessionId */
export function chatDetails(sessionId) {
  const body = h('div.stack')
  const panel = h('dialog.chat-details', { 'aria-label': 'Usage and memory' },
    h('header', {}, h('h2', {}, 'Usage and memory'), iconButton('close', 'Close', () => panel.close())), body)
  panel.addEventListener('click', (/** @type {MouseEvent} */ event) => {
    if (event.target === panel && !panel.matches(':hover')) panel.close()
    if (event.target instanceof Element && event.target.closest('a[data-nav]')) panel.close()
  })
  panel.addEventListener('close', () => body.replaceChildren())
  let generation = 0
  async function show() {
    const count = ++generation
    body.replaceChildren(h('p.note', { role: 'status' }, 'Loading…'))
    if (!panel.open) panel.showModal()
    try {
      const { recent, sources } = await call('/api/conversation/details', { sessionId })
      if (!panel.open || generation !== count) return
      body.replaceChildren(
        group('Recent model calls', recent.length ? recent.map((/** @type {any} */ item) => row({
          title: h('span', { dir: 'auto' }, item.route),
          sub: h('small', {}, when(item.at), ' · ', states[item.ended] ?? item.ended, ' · ', item.effort === 'max' ? 'Max' : item.effort, h('br'), item.why,
            item.destinations?.length ? h('span', { dir: 'auto' }, h('br'), item.destinations.join(' · ')) : ''),
          value: fixed(item.costUsd),
        })) : [row({ title: 'No usage recorded yet' })], { note: 'Estimates for the last ten turns in this chat. Your provider sets the final price.' }),
        sources.length ? group('Recent memory sources', sources.map((/** @type {any} */ item) => row({
          title: h('span', { dir: 'auto' }, item.title), sub: h('small', {}, item.kind === 'rule' ? 'Correction' : 'Memory', ' · v', String(item.version)),
        })), { note: 'Only current versions still available to this chat are shown.' }) : '',
        group('', [row({ title: 'Models and usage', href: '/settings?page=model' }), row({ title: 'Memory', href: '/memory' }), row({ title: 'Permissions', href: '/settings?page=permissions' })]),
      )
    } catch (error) {
      if (panel.open) body.replaceChildren(h('p.bad', { role: 'alert' }, t(error instanceof Error ? error.message : String(error))), h('button', { type: 'button', onclick: show }, 'Try again'))
    }
  }
  return { panel, button: iconButton('activity', 'Usage and memory', show) }
}

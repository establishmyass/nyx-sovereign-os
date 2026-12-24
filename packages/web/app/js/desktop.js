/** What the app does only in its desktop window. In a browser all of this stays quiet. */

import { h, toast } from './dom.js'
import * as live from './live.js'

const desktop = window.nyxDesktop

const say = (/** @type {unknown} */ error) => toast(error instanceof Error ? error.message : String(error))

/** @param {string[] | undefined} tags */
const chatOf = tags => tags?.filter(tag => tag.startsWith('chat:')).map(tag => `/?chat=${encodeURIComponent(tag.slice(5))}`)[0]

/** Show alerts of the computer while the window is hidden or behind another one. */
export function startDesktopAlerts() {
  if (desktop === undefined) return
  const alert = (/** @type {string} */ title, /** @type {string} */ body, /** @type {string} */ url) => {
    // The app shows it only when its window isn't the one in use.
    desktop.notify({ title, body, url }).catch(() => undefined)
  }
  live.on('sentinel:approval-requested', question => alert('Nyx needs your answer', [question.reason, question.detail].filter(Boolean).join('\n'), '/activity'))
  live.on('forge:draft-staged', draft => alert('Nyx prepared something for you', draft.title ?? '', '/activity'))
  live.on('pulse:notify', message => alert(message.title ?? 'Nyx', message.body ?? '', chatOf(message.tags) ?? '/activity'))
  live.on('agent:answer', (answer) => {
    if (answer.actor.startsWith('web-app')) alert('Nyx answered', answer.text.slice(0, 300), `/?chat=${encodeURIComponent(answer.sessionId)}`)
  })
}

/** @type {Record<string, string>} */
const KEYS = { ' ': 'Space', Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown' }

/** @param {KeyboardEvent} event @returns {string | undefined} such as `Control+Alt+N` */
export function readShortcut(event) {
  const held = [event.ctrlKey && 'Control', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Super'].filter(Boolean)
  // The key itself, not the sign that it makes together with Alt.
  const key = /^(?:Key|Digit)(.)$/.exec(event.code)?.[1] ?? (/^F\d+$/.test(event.key) ? event.key : KEYS[event.key])
  return key === undefined || !held.some(name => name !== 'Shift') ? undefined : [...held, key].join('+')
}

/** The desktop app's own settings, for the Devices screen. */
export function desktopSection() {
  if (desktop === undefined) return ''
  const about = h('small')
  const field = h('input', {
    type: 'text',
    readonly: true,
    'aria-label': 'Shortcut',
    onkeydown: (/** @type {KeyboardEvent} */ event) => {
      if (event.key === 'Tab') return
      event.preventDefault()
      const isOff = ['Backspace', 'Delete', 'Escape'].includes(event.key) && !event.ctrlKey && !event.altKey && !event.metaKey
      const shortcut = isOff ? '' : readShortcut(event)
      if (shortcut !== undefined) desktop.change({ shortcut }).then(show, say)
    },
  })
  const login = h('input', { type: 'checkbox', id: 'open-at-login', onchange: () => { desktop.change({ openAtLogin: login.checked }).then(show, say) } })
  /** @param {{ shortcut: string, shortcutWorks: boolean, openAtLogin: boolean }} state */
  const show = ({ shortcut, shortcutWorks, openAtLogin }) => {
    field.value = shortcut === '' ? 'Off' : shortcut.replaceAll('+', ' + ').replace('Control', 'Ctrl')
    login.checked = openAtLogin
    about.textContent = shortcut === ''
      ? 'Click the field and press the keys you want.'
      : shortcutWorks
        ? 'Opens and hides Nyx from any program. Click the field and press other keys to change it, or Delete to turn it off.'
        : 'Your desktop didn\'t give Nyx these keys. Try others, or set a shortcut in the system settings that runs: nyx-desktop --toggle'
  }
  desktop.settings().then((state) => { show(state); address.textContent = state.server }, say)
  const address = h('small')
  return h('section', {}, h('h2', {}, 'This app'), h('div.card', {},
    h('div.field', {}, h('label', {}, 'Shortcut'), field, about),
    h('div.item', {}, h('label.main', { for: 'open-at-login' }, 'Start with the computer, in the background'), login),
    h('div.item', {}, h('div.main', {}, h('b', {}, 'Server'), address), h('button.small', { type: 'button', onclick: () => desktop.disconnect().catch(say) }, 'Use another'))))
}

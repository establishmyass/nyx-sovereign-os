/** What the app does only in its desktop window. In a browser all of this stays quiet. */

import { call } from './api.js'
import { ask, h, say, toast } from './dom.js'
import { t } from './i18n.js'
import * as live from './live.js'
import { row } from './parts.js'
import { LIVE_PAGE, isHandOver } from './questions.js'

const desktop = window.nyxDesktop


/** @param {string[] | undefined} tags */
const chatOf = tags => tags?.filter(tag => tag.startsWith('chat:')).map(tag => `/?chat=${encodeURIComponent(tag.slice(5))}`)[0]

/** Show alerts of the computer while the window is hidden or behind another one. */
export function startDesktopAlerts() {
  if (desktop === undefined) return
  const alert = (/** @type {string} */ title, /** @type {string} */ body, /** @type {string} */ url) => {
    // The app shows it only when its window isn't the one in use.
    desktop.notify({ title, body, url }).catch(() => undefined)
  }
  live.on('sentinel:approval-requested', (question) => {
    if (isHandOver(question)) alert('Nyx needs you in her browser', question.reason, LIVE_PAGE)
    else alert('Nyx needs your answer', [question.reason, question.detail].filter(Boolean).join('\n'), '/activity')
  })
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

/** @type {Record<string, string>} */
const LINES = { connecting: 'It is connecting.', connected: 'Connected. She asks you each time before she uses an app.', away: 'Your server can\'t be reached right now.', blocked: 'Your server knows this computer, but no line opens. Update the Nyx app, or let your proxy pass WebSockets.' }

/** Whether she may use the apps on this computer. Empty where the app has no way to do that. */
function computerRow() {
  const computer = desktop?.computer
  const about = h('small')
  const input = h('input', { type: 'checkbox', role: 'switch', 'aria-label': 'Let her use this computer', onchange: async () => {
    const wanted = input.checked
    // Until it is really on, it stays off.
    input.checked = !wanted
    try {
      if (wanted) await ask({
        title: 'Let her use this computer',
        about: 'Type the six digits. On any of your devices, Nyx shows them under Connections, Connect a computer.',
        fields: [h('input', { type: 'text', name: 'code', inputmode: 'numeric', autocomplete: 'off', required: true, maxlength: 7, 'aria-label': 'Six digits' })],
        action: 'Connect', submit: async (form) => { await computer?.connect(String(form.get('code'))); toast('This computer is connected.') },
      })
      else {
        const id = await computer?.disconnect()
        if (id) await call('/api/computers/remove', { id })
      }
    } catch (error) { say(error) }
    await show()
  } })
  const el = h('label.row', { hidden: true }, h('span.main', {}, h('b', {}, 'Let her use this computer'), about), h('span.switch', {}, input, h('i')))
  async function show() {
    const state = await computer?.state()
    if (state === undefined) return
    el.hidden = !state.canBe
    input.checked = state.isOn
    about.textContent = t(!state.isOn ? 'She sees and uses only the apps that you allow, and you can take over at any moment.' : state.missing || LINES[state.line] || '')
  }
  show().catch(say)
  return el
}

/** The desktop app's own settings. In a browser there are none. @returns {any[]} */
export function desktopRows() {
  if (desktop === undefined) return []
  const about = h('small')
  const address = h('small')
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
  const login = h('input', { type: 'checkbox', role: 'switch', 'aria-label': 'Start with the computer', onchange: () => { desktop.change({ openAtLogin: login.checked }).then(show, say) } })
  /** @param {{ shortcut: string, shortcutWorks: boolean, openAtLogin: boolean }} state */
  const show = ({ shortcut, shortcutWorks, openAtLogin }) => {
    field.value = shortcut === '' ? t('Off') : shortcut.replaceAll('+', ' + ').replace('Control', 'Ctrl')
    login.checked = openAtLogin
    about.textContent = t(shortcut === ''
      ? 'Click the field and press the keys you want.'
      : shortcutWorks
        ? 'Opens and hides Nyx from any program. Click the field and press other keys to change it, or Delete to turn it off.'
        : 'Your desktop didn\'t give Nyx these keys. Try others, or set a shortcut in the system settings that runs: nyx-desktop --toggle')
  }
  desktop.settings().then((state) => { show(state); address.textContent = state.server }, say)
  return [
    h('div.row.write', {}, h('span.main', {}, h('b', {}, 'Shortcut'), about), field),
    h('label.row', {}, h('span.main', {}, h('b', {}, 'Start with the computer'), h('small', {}, 'In the background')), h('span.switch', {}, login, h('i'))),
    computerRow(),
    row({ title: 'Server', sub: address, value: 'Use another', onclick: () => desktop.disconnect().catch(say) }),
  ]
}

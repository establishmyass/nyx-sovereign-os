/** Small helpers for building the page. Text always goes in as text, never as HTML. */

import { isZh, t } from './i18n.js'

const TRANSLATED_ATTRS = new Set(['placeholder', 'aria-label', 'title'])

/**
 * @param {string} tag a tag name, with classes after dots: `div.card.wide`
 * @param {Record<string, unknown>} [props] attributes. `on…` adds a listener, `data` sets data attributes.
 * @param {...unknown} children nodes, text, or lists of them. Empty values are left out.
 * @returns {any}
 */
export function h(tag, props = {}, ...children) {
  const [name = 'div', ...classes] = tag.split('.')
  const el = document.createElement(name)
  if (classes.length > 0) el.className = classes.join(' ')
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue
    if (key.startsWith('on')) el.addEventListener(key.slice(2), /** @type {EventListener} */ (value))
    else if (key === 'data') Object.assign(el.dataset, value)
    else if (key === 'value' || key === 'checked' || key === 'disabled') /** @type {any} */ (el)[key] = value
    else el.setAttribute(key, value === true ? '' : TRANSLATED_ATTRS.has(key) ? t(String(value)) : String(value))
  }
  el.append(...nodes(children))
  return el
}

/** @param {unknown} value @returns {(Node | string)[]} */
function nodes(value) {
  if (Array.isArray(value)) return value.flatMap(nodes)
  if (value === undefined || value === null || value === false || value === '') return []
  return [value instanceof Node ? value : t(String(value))]
}

const ICONS = {
  chat: 'M4 5.5h16v11H9l-5 4z',
  activity: 'M3 12h4l3-7 4 14 3-7h4',
  moon: 'M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z',
  devices: 'M3 5h13v9H3zM7 18h5M18 9h3v11h-6v-3',
  send: 'M12 19V5M6 11l6-6 6 6',
  stop: 'M7 7h10v10H7z',
  plus: 'M12 5v14M5 12h14',
  menu: 'M4 7h16M4 12h16M4 17h10',
  clip: 'M19 11l-7.5 7.5a4.5 4.5 0 0 1-6.4-6.4L13 4.3a3 3 0 0 1 4.3 4.3l-7.6 7.6a1.5 1.5 0 0 1-2.1-2.1L14 7.5',
  mic: 'M12 4a2.5 2.5 0 0 1 2.5 2.5v5a2.5 2.5 0 0 1-5 0v-5A2.5 2.5 0 0 1 12 4zM6 11a6 6 0 0 0 12 0M12 17v3.5',
  phone: 'M6 4h3l1.5 4-2 1.5a12 12 0 0 0 6 6l1.5-2 4 1.5v3a2 2 0 0 1-2 2A16 16 0 0 1 4 6a2 2 0 0 1 2-2z',
  speaker: 'M4 10v4h3.5L12 18V6L7.5 10zM15.5 9a4 4 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11',
  copy: 'M8 8h11v12H8zM5 16V4h11',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  close: 'M6 6l12 12M18 6L6 18',
  trash: 'M5 7h14M10 7V4.5h4V7M7 7l1 13h8l1-13',
  edit: 'M5 19l1-4L16.5 4.5l3 3L9 18z',
  terminal: 'M5 7l5 5-5 5M12 17h7',
  globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18',
  file: 'M6 3h8l4 4v14H6zM14 3v4h4',
  spark: 'M12 4l1.8 5.2L19 11l-5.2 1.8L12 18l-1.8-5.2L5 11l5.2-1.8z',
  arrow: 'M9 6l6 6-6 6',
  mail: 'M3 6h18v12H3zM3.5 6.5l8.5 7 8.5-7',
  calendar: 'M4 6h16v14H4zM4 10.5h16M8 3.5v4M16 3.5v4',
  list: 'M9 6.5h11M9 12h11M9 17.5h11M4 6.5h.5M4 12h.5M4 17.5h.5',
  page: 'M4 4.5h16v15H4zM4 9h16M9.5 9v10.5',
  slides: 'M3.5 5h17v11h-17zM12 16v4M8 20h8',
  library: 'M5 4v16M9.5 4v16M13.5 4.5l5.5 15',
  save: 'M12 4v11M7 10.5l5 5 5-5M5 20h14',
  back: 'M15 6l-6 6 6 6',
  again: 'M19 12a7 7 0 1 1-2.2-5.1M19 4v4.5h-4.5',
  more: 'M4 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0M11 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0M18 12a1 1 0 1 0 2 0 1 1 0 1 0-2 0',
}

/** @param {keyof typeof ICONS} name */
export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('class', 'i')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', ICONS[name])
  svg.append(path)
  return svg
}

/** @param {keyof typeof ICONS} name @param {string} label @param {() => void} onclick @param {string} [classes] */
export function iconButton(name, label, onclick, classes = '') {
  return h(`button.icon${classes}`, { type: 'button', 'aria-label': label, title: label, onclick }, icon(name))
}

/** @param {string} message */
export function toast(message) {
  const el = h('div', {}, t(message))
  document.getElementById('toasts')?.append(el)
  setTimeout(() => el.remove(), 4000)
}

/**
 * Open a dialog with a form. `submit` may throw an error whose message is shown in the dialog.
 * @param {{ title: string, about?: unknown, fields?: any[], action: string, danger?: boolean, cancel?: string | null, submit: (form: FormData) => Promise<unknown> | unknown }} options
 * @returns {Promise<boolean>} whether it was submitted
 */
export function ask({ title, about, fields = [], action, danger = false, cancel = 'Cancel', submit }) {
  return new Promise((resolve) => {
    const error = h('p.error', { role: 'alert' })
    const button = h(`button${danger ? '.danger' : '.primary'}`, { type: 'submit' }, t(action))
    const form = h('form', {
      method: 'dialog',
      onsubmit: async (/** @type {Event} */ event) => {
        event.preventDefault()
        button.disabled = true
        error.textContent = ''
        try {
          await submit(new FormData(form))
          dialog.returnValue = 'done'
          dialog.close('done')
        } catch (problem) {
          error.textContent = t(problem instanceof Error ? problem.message : String(problem))
          button.disabled = false
        }
      },
    }, h('h2', {}, t(title)), typeof about === 'string' ? h('p', {}, t(about)) : about, fields, error,
    h('div.buttons', {}, cancel === null ? null : h('button', { type: 'button', onclick: () => dialog.close() }, t(cancel)), button))
    const dialog = h('dialog', { onclose: () => { resolve(dialog.returnValue === 'done'); dialog.remove() } }, form)
    document.body.append(dialog)
    dialog.showModal()
  })
}

const DAY = 86_400_000

/** "3:04 PM", "Yesterday, 3:04 PM" or "Dec 24, 3:04 PM". @param {number} at */
export function when(at) {
  const date = new Date(at)
  const locale = isZh() ? 'zh-CN' : []
  const time = date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
  const midnight = new Date().setHours(0, 0, 0, 0)
  if (at >= midnight && at < midnight + DAY) return time
  if (at >= midnight - DAY && at < midnight) return isZh() ? `昨天 ${time}` : `Yesterday, ${time}`
  if (at >= midnight + DAY && at < midnight + 2 * DAY) return isZh() ? `明天 ${time}` : `Tomorrow, ${time}`
  return `${date.toLocaleDateString(locale, { month: 'short', day: 'numeric' })}${isZh() ? ' ' : ', '}${time}`
}

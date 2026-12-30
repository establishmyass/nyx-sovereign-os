/** Small helpers for building the page. Text always goes in as text, never as HTML. */

import { isZh, locale, t } from './i18n.js'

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
  // `dir="auto"` marks what a person wrote, or she did. That stays as it is, in whatever language.
  el.append(...nodes(children, props.dir !== 'auto'))
  return el
}

/** @param {unknown} value @param {boolean} isOurs whether it is in the app's own words @returns {(Node | string)[]} */
function nodes(value, isOurs) {
  if (Array.isArray(value)) return value.flatMap(item => nodes(item, isOurs))
  if (value === undefined || value === null || value === false || value === '') return []
  return [value instanceof Node ? value : isOurs ? t(String(value)) : String(value)]
}

const ICONS = {
  home: 'M4.5 10.8 12 4.5l7.5 6.3V18a1.8 1.8 0 0 1-1.8 1.8H6.3A1.8 1.8 0 0 1 4.5 18zM9.7 19.5v-5h4.6v5',
  chat: 'M12 4.5c4.7 0 8.5 3.2 8.5 7.2s-3.8 7.2-8.5 7.2c-1 0-2-.1-2.9-.4L4.8 20l1-3.6c-1.4-1.3-2.3-2.9-2.3-4.7 0-4 3.8-7.2 8.5-7.2z',
  activity: 'M8.5 6.5h11M8.5 12h11M8.5 17.5h7M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01',
  clock: 'M12 3.8a8.2 8.2 0 1 0 0 16.4 8.2 8.2 0 0 0 0-16.4zM12 7.6V12l3 2',
  memory: 'M6.5 4.5h11v15.5L12 16.2 6.5 20z',
  helpers: 'M9 11.5a3.3 3.3 0 1 0 0-6.6 3.3 3.3 0 0 0 0 6.6zM3.2 19c.5-3 2.8-4.7 5.8-4.7s5.3 1.7 5.8 4.7M15.5 5.2a3.2 3.2 0 0 1 0 6M17.3 14.8c2 .5 3.2 2 3.5 4.2',
  plug: 'M8.8 3.8v4M15.2 3.8v4M6.2 7.8h11.6v3.4a5.8 5.8 0 0 1-11.6 0zM12 17v3.5',
  plugin: 'M9.7 6.5a2.3 2.3 0 1 1 4.6 0H18v4.2a2.3 2.3 0 1 0 0 4.6v4.2H5.5v-13z',
  gear: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19.2 13.5l1.3 1-1.7 3-1.6-.6a6.8 6.8 0 0 1-2 1.2l-.3 1.7h-3.5l-.3-1.7a6.8 6.8 0 0 1-2-1.2l-1.6.6-1.7-3 1.3-1a7 7 0 0 1 0-2.9l-1.3-1 1.7-3 1.6.6a6.8 6.8 0 0 1 2-1.2l.3-1.7h3.5l.3 1.7a6.8 6.8 0 0 1 2 1.2l1.6-.6 1.7 3-1.3 1a7 7 0 0 1 0 2.9z',
  search: 'M10.8 4.2a6.6 6.6 0 1 0 0 13.2 6.6 6.6 0 0 0 0-13.2zM15.7 15.7l4.3 4.3',
  compose: 'M12.5 5H6.8A1.8 1.8 0 0 0 5 6.8v10.4A1.8 1.8 0 0 0 6.8 19h10.4a1.8 1.8 0 0 0 1.8-1.8v-5.7M9.8 14.2l.6-2.6 7.3-7.3 2 2-7.3 7.3z',
  moon: 'M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z',
  devices: 'M4 5.5h12v9H4zM7.5 18h5M18 10h2.5v8.5H15V17',
  send: 'M12 19V5.5M6 11.2l6-6 6 6',
  stop: 'M8 8h8v8H8z',
  plus: 'M12 5v14M5 12h14',
  menu: 'M4.5 9h15M4.5 15h15',
  mic: 'M12 4a2.5 2.5 0 0 1 2.5 2.5v5a2.5 2.5 0 0 1-5 0v-5A2.5 2.5 0 0 1 12 4zM6 11a6 6 0 0 0 12 0M12 17v3.5',
  phone: 'M6 4h3l1.5 4-2 1.5a12 12 0 0 0 6 6l1.5-2 4 1.5v3a2 2 0 0 1-2 2A16 16 0 0 1 4 6a2 2 0 0 1 2-2z',
  speaker: 'M4 10v4h3.5L12 18V6L7.5 10zM15.5 9a4 4 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11',
  copy: 'M9 8.5h10.5V20H9zM5 15.5V4h10.5',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  close: 'M6 6l12 12M18 6L6 18',
  trash: 'M5 7h14M10 7V4.5h4V7M7 7l1 13h8l1-13',
  edit: 'M5 19l1-4L16.5 4.5l3 3L9 18z',
  terminal: 'M5 7l5 5-5 5M12 17h7',
  globe: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17zM3.5 12h17M12 3.5c3 3 3 14 0 17M12 3.5c-3 3-3 14 0 17',
  file: 'M6.5 3.5h7.5l3.5 3.5v13.5h-11zM14 3.5V7h3.5',
  eye: 'M2.8 12S6 5.8 12 5.8 21.2 12 21.2 12 18 18.2 12 18.2 2.8 12 2.8 12zM12 9.3a2.7 2.7 0 1 0 0 5.4 2.7 2.7 0 0 0 0-5.4z',
  hide: 'M2.8 12S6 5.8 12 5.8 21.2 12 21.2 12 18 18.2 12 18.2 2.8 12 2.8 12zM12 9.3a2.7 2.7 0 1 0 0 5.4 2.7 2.7 0 0 0 0-5.4zM4.5 4.5l15 15',
  spark: 'M12 4l1.8 5.2L19 11l-5.2 1.8L12 18l-1.8-5.2L5 11l5.2-1.8z',
  arrow: 'M9.5 6l6 6-6 6',
  out: 'M7.5 16.5l9-9M9 7.5h7.5V15',
  mail: 'M3.5 6h17v12h-17zM4 6.5l8 6.5 8-6.5',
  calendar: 'M4.5 6h15v14h-15zM4.5 10.5h15M8.5 3.5v4M15.5 3.5v4',
  list: 'M9 6.5h11M9 12h11M9 17.5h11M4 6.5h.5M4 12h.5M4 17.5h.5',
  page: 'M4 4.5h16v15H4zM4 9h16M9.5 9v10.5',
  slides: 'M3.5 5h17v11h-17zM12 16v4M8 20h8',
  library: 'M5 4.5v15M9.5 4.5v15M13.5 5l5.2 14.5',
  book: 'M12 6.5C10 5 7.2 4.5 4 4.5V18c3.2 0 6 .5 8 2 2-1.5 4.8-2 8-2V4.5c-3.2 0-6 .5-8 2zM12 6.5V20',
  shield: 'M12 3.5l7 2.6v5.2c0 4.3-2.9 7.6-7 9.2-4.1-1.6-7-4.9-7-9.2V6.1zM9 11.8l2.2 2.2 4-4.2',
  save: 'M12 4v11M7 10.5l5 5 5-5M5 20h14',
  back: 'M14.5 6l-6 6 6 6',
  forward: 'M9.5 6l6 6-6 6',
  again: 'M19 12a7 7 0 1 1-2.2-5.1M19 4v4.5h-4.5',
  differently: 'M8 14V5h7.6a2 2 0 0 1 2 1.6l1.2 5.6a1.8 1.8 0 0 1-1.8 2.3h-4.2v3a2 2 0 0 1-2 2zM8 5H5v9h3',
  more: 'M5.5 12h.01M12 12h.01M18.5 12h.01',
  sort: 'M8.5 10l3.5-3.5 3.5 3.5M8.5 14l3.5 3.5 3.5-3.5',
  alert: 'M12 7.5v5.5M12 16.5h.01',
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

/** Open another screen of the app. @param {string} url */
export const go = (url) => { dispatchEvent(new CustomEvent('nyx:go', { detail: url })) }

/** A short buzz on phones that can, so that a press feels like one. */
export function buzz() {
  if (localStorage.getItem('nyx.haptics') !== 'off') navigator.vibrate?.(9)
}

/** @param {string} message */
export function toast(message) {
  const toasts = document.getElementById('toasts')
  if (!toasts || toasts.lastElementChild?.textContent === t(message)) return
  const el = h('div', {}, t(message))
  toasts.append(el)
  setTimeout(() => el.remove(), 4000)
}

/** Safe URL parser for older Android WebViews (Chrome < 126 lacks URL.parse). @param {string} value @param {string} [base] */
export function parseUrl(value, base) {
  try { return new URL(value, base) } catch { return null }
}

/** Own-property check compatible with older Android WebViews (Chrome < 93 lacks Object.hasOwn). @param {object} obj @param {PropertyKey} key */
export const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

/** True when a tap or click lands on a modal dialog's backdrop outside its box (works reliably on touch screens without :hover). @param {HTMLDialogElement} dialog @param {MouseEvent} event */
export function isBackdropClick(dialog, event) {
  if (event.target !== dialog || (event.clientX === 0 && event.clientY === 0)) return false
  const box = dialog.getBoundingClientRect()
  return event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom
}

/**
 * Open a dialog with a form. `submit` may throw an error whose message is shown in the dialog.
 * @param {{ title: string, about?: unknown, fields?: any[], action: string, danger?: boolean, cancel?: string | null, dismissible?: boolean, submit: (form: FormData) => Promise<unknown> | unknown }} options
 * @returns {Promise<boolean>} whether it was submitted
 */
export function ask({ title, about, fields = [], action, danger = false, cancel = 'Cancel', dismissible = fields.length === 0, submit }) {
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
    if (cancel === null) button.classList.remove('primary')
    const dialog = h('dialog', { onclick: (/** @type {MouseEvent} */ event) => { if (dismissible && isBackdropClick(dialog, event)) dialog.close() }, onclose: () => { resolve(dialog.returnValue === 'done'); dialog.remove() } }, form)
    document.body.append(dialog)
    dialog.showModal()
  })
}

/** The name of a site as people know it, such as "github.com". Empty for what is no web address. @param {string} address */
export function siteOf(address) {
  try {
    const { protocol, hostname } = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `https://${address}`)
    return /^https?:$/.test(protocol) ? hostname.replace(/^www\./, '') : ''
  } catch {
    return ''
  }
}

const DAY = 86_400_000

/** "3:04 PM", "Yesterday, 3:04 PM" or "Dec 24, 3:04 PM". @param {number} at */
export function when(at) {
  const date = new Date(at)
  const time = date.toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' })
  const midnight = new Date().setHours(0, 0, 0, 0)
  if (at >= midnight && at < midnight + DAY) return time
  if (at >= midnight - DAY && at < midnight) return isZh() ? `昨天 ${time}` : `Yesterday, ${time}`
  if (at >= midnight + DAY && at < midnight + 2 * DAY) return isZh() ? `明天 ${time}` : `Tomorrow, ${time}`
  return `${date.toLocaleDateString(locale(), { month: 'short', day: 'numeric' })}${isZh() ? ' ' : ', '}${time}`
}

/** For lists: "3:04 PM" today, then "Yesterday", "Monday" and "Dec 17". @param {number} at */
export function shortWhen(at) {
  const midnight = new Date().setHours(0, 0, 0, 0)
  const date = new Date(at)
  if (at >= midnight) return date.toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' })
  if (at >= midnight - DAY) return t('Yesterday')
  if (at >= midnight - 6 * DAY) return date.toLocaleDateString(locale(), { weekday: isZh() ? 'short' : 'long' })
  return date.toLocaleDateString(locale(), { month: 'short', day: 'numeric' })
}

/** @param {unknown} error */
export const say = error => toast(error instanceof Error ? error.message : String(error))

/** Close the dialog that a button stands in. @param {any} event */
export const leaveDialog = event => event.target.closest('dialog').close()

/**
 * A dialog that is only a list of things to do. Resolves when the chosen one is done.
 * @param {{ title: string, about?: unknown, options: ([any, string, () => unknown, { sub?: string, danger?: boolean, face?: any }?] | undefined)[] }} options
 */
export async function chooseFrom({ title, about, options }) {
  /** @type {(() => unknown) | undefined} */
  let next
  await ask({
    title, about, dismissible: true,
    fields: [h('div.card.options', {}, options.filter(item => item !== undefined).map(([image, name, work, { sub, danger, face } = {}]) =>
      h(`button.row${danger ? '.danger' : ''}`, { type: 'button', onclick: (/** @type {any} */ event) => { next = work; leaveDialog(event) } }, face ?? icon(image), h('span.main', {}, h('b', {}, name), sub === undefined ? '' : h('small', {}, sub)))))],
    action: 'Close', cancel: null, submit: () => undefined,
  })
  await next?.()
  return next !== undefined
}

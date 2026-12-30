/** The few pieces that every screen is made of: the bar on top, groups, and rows. */

import { buzz, h, icon, iconButton, say, toast } from './dom.js'
import { t } from './i18n.js'

/**
 * The top of a screen. On a phone the left button opens the menu or goes back.
 * @param {{ title?: unknown, back?: string, right?: unknown }} options `back` is where to go when nothing was open before
 */
export function bar({ title = '', back, right = '' }) {
  return h('header.bar', {},
    back === undefined
      ? h('button.icon.round.menu-button', { type: 'button', 'aria-label': 'Menu', title: 'Menu', onclick: () => dispatchEvent(new Event('nyx:menu')) }, icon('menu'))
      : h(`button.icon.round${back === '/' ? '.to-home' : ''}`, { type: 'button', 'aria-label': 'Back', title: 'Back', onclick: () => dispatchEvent(new CustomEvent('nyx:back', { detail: back })) }, icon('back')),
    h('div.bar-title', {}, title),
    h('div.bar-right', {}, right))
}

/** A screen with a bar, a large title and a column of groups. @param {{ title: string, about?: string, back?: string, right?: unknown }} options @param {...unknown} children */
export function page({ title, about, back, right }, ...children) {
  const heading = h('h1', {}, title)
  const small = h('span.small-title', { 'aria-hidden': 'true' }, title)
  const body = h('div.page', {}, h('div.head', {}, heading, about === undefined ? '' : h('p', {}, about)), children)
  const top = bar({ title: small, right, ...(back === undefined ? {} : { back }) })
  const el = h('div.scroll', { onscroll: () => { top.classList.toggle('scrolled', el.scrollTop > 44) } }, top, body)
  return { el, body, heading }
}

/** @param {unknown} title @param {unknown} rows @param {{ note?: unknown, action?: unknown, id?: string }} [options] */
export function group(title, rows, { note, action, id } = {}) {
  return h('section.group', { id }, title === '' && action === undefined ? '' : h('div.label', {}, title === '' ? '' : h('h2', {}, title), action ?? ''), h('div.card', {}, rows), note === undefined || note === '' ? '' : h('p.note', {}, note))
}

/**
 * One line of a group. With `href` or `onclick` the whole line is the button.
 * @param {{ title: unknown, sub?: unknown, value?: unknown, href?: string, out?: boolean, onclick?: (event: any) => unknown, lead?: any, end?: any, danger?: boolean, label?: string }} options
 */
export function row({ title, sub, value, href, out = false, onclick, lead, end, danger = false, label }) {
  const isLink = href !== undefined
  const tag = isLink ? 'a.row' : onclick === undefined ? 'div.row' : 'button.row'
  const props = isLink
    ? out ? { href, target: '_blank', rel: 'noopener noreferrer' } : { href, data: { nav: '1' } }
    : onclick === undefined ? {} : { type: 'button', onclick }
  return h(`${tag}${danger ? '.danger' : ''}`, { ...props, 'aria-label': label },
    typeof lead === 'string' ? icon(/** @type {any} */ (lead)) : lead ?? '',
    h('span.main', {}, h('b', {}, title), sub === undefined || sub === '' ? '' : typeof sub === 'string' ? h('small', {}, sub) : sub),
    value === undefined || value === '' ? '' : h('span.value', {}, value),
    end ?? (isLink || (onclick !== undefined && !danger) ? icon(out ? 'out' : 'arrow') : ''))
}

/** One pending edit per control. Only acknowledge changes accepted by the server.
 * @param {HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement} field
 * @param {() => unknown} save @param {() => void} rollback @param {boolean} [quiet] */
export async function saveField(field, save, rollback, quiet = false) {
  if (field.disabled) return
  field.disabled = true
  field.setAttribute('aria-busy', 'true')
  try {
    await save()
    if (!quiet) toast('Saved')
  } catch (error) {
    rollback()
    say(error)
  } finally {
    field.removeAttribute('aria-busy')
    field.disabled = false
  }
}

/** A line with a switch. @param {{ title: string, sub?: string, on: boolean, change: (on: boolean) => unknown }} options */
export function switchRow({ title, sub, on, change }) {
  const input = h('input', {
    type: 'checkbox', role: 'switch', checked: on, 'aria-label': title,
    onchange: async () => {
      buzz()
      const next = input.checked
      await saveField(input, async () => { await change(next); on = next }, () => { input.checked = on })
    },
  })
  return h('label.row', {}, h('span.main', {}, h('b', {}, title), sub === undefined ? '' : h('small', {}, sub)), h('span.switch', {}, input, h('i')))
}

/**
 * A line whose value is chosen from a list. It uses the phone's own list, which everybody knows how to use.
 * @param {{ title: string, sub?: string, label?: string, options: [any, string][], value: any, change: (value: string) => unknown, quiet?: boolean }} options
 */
export function selectRow({ title, sub, label = title, options, value, change, quiet = false }) {
  const all = options.some(([id]) => id === value) ? options : [[value, String(value)], ...options]
  const shown = h('span.value')
  const select = h('select', { 'aria-label': label, onchange: async () => {
    buzz()
    show()
    const next = select.value
    await saveField(select, async () => { await change(next); before = next }, () => { select.value = before; show() }, quiet)
  } }, all.map(([id, name]) => h('option', { value: id, selected: id === value }, name)))
  const show = () => { shown.textContent = select.selectedOptions[0]?.textContent ?? '' }
  let before = select.value
  show()
  return h('div.row.pick', {}, h('span.main', {}, h('b', {}, title), sub === undefined ? '' : h('small', {}, sub)), shown, icon('sort'), select)
}

/** A line with a short text to write. It is saved when the owner leaves it. @param {{ title: string, id: string, value: string, maxlength?: number, placeholder?: string, change: (value: string) => unknown }} options */
export function textRow({ title, id, value, maxlength = 40, placeholder, change }) {
  const input = h('input', { id, type: 'text', maxlength, placeholder, value, autocomplete: 'off', onchange: () => saveField(input, async () => {
    const next = input.value.trim()
    await change(next)
    value = input.value = next
  }, () => { input.value = value }) })
  return h('label.row.write', { for: id }, h('span.main', {}, h('b', {}, title)), input)
}

/**
 * A field with an eye that hides or shows what is typed. The browser never offers to fill it in.
 * @param {Record<string, unknown>} props @param {boolean} [isHidden] how it begins
 */
export function secretField(props, isHidden = true) {
  const input = h('input', { autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', ...props })
  const eye = iconButton('eye', 'Show what is typed', () => { isHidden = !isHidden; show() })
  const show = () => {
    const words = t(isHidden ? 'Show what is typed' : 'Hide what is typed')
    input.type = isHidden ? 'password' : 'text'
    // With "off", browsers still fill in the password for this address, which is the one for Nyx.
    input.setAttribute('autocomplete', isHidden ? 'new-password' : 'off')
    eye.replaceChildren(icon(isHidden ? 'eye' : 'hide'))
    eye.setAttribute('aria-label', words)
    eye.title = words
  }
  show()
  return { el: h('div.secret', {}, input, eye), input }
}

/** What stands in a list that has nothing yet. @param {unknown} words */
export const nothing = words => h('p.none', {}, words)

/** Ideas stay optional, even on the first empty chat. @param {(text: string) => void} choose */
export function starters(choose) {
  if (localStorage.getItem('nyx.starters') === 'off') return ''
  const hide = () => {
    localStorage.setItem('nyx.starters', 'off')
    document.querySelectorAll('.starters.welcome-ideas').forEach(group => group.remove())
  }
  const ideas = ['What can you do for me?', 'Help me organize a rough idea']
  return h('div.starters.welcome-ideas', {}, ideas.map(text => h('button', { type: 'button', onclick: () => choose(t(text)) }, text)),
    iconButton('close', 'Hide suggestions', hide, '.close-ideas'))
}

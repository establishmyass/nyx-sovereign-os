/** Reads keys as people write them, such as "Control+S" or "Tab Enter", and knows the ones that lead out of an app. */

/** @typedef {'Control' | 'Alt' | 'Shift' | 'Meta'} Held Meta is the key with the Windows sign, or Command on a Mac */
/** @typedef {{ held: Held[], key: string }} Press */

/** @type {Record<string, Held>} */
const HELD = { control: 'Control', ctrl: 'Control', alt: 'Alt', option: 'Alt', shift: 'Shift', meta: 'Meta', super: 'Meta', cmd: 'Meta', command: 'Meta', win: 'Meta', windows: 'Meta' }
/** Every key that has a name. A single sign, such as "a" or "7", is a key too. */
export const KEYS = ['Enter', 'Tab', 'Escape', 'Space', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`)]
/** @type {Record<string, string>} */
const NAMES = { ...Object.fromEntries(KEYS.map(key => [key.toLowerCase(), key])), return: 'Enter', numpadenter: 'Enter', esc: 'Escape', spacebar: 'Space', del: 'Delete', ins: 'Insert', pgup: 'PageUp', pgdn: 'PageDown', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', plus: '+' }

/** @param {string} words @returns {Press[]} one after the other. An unknown key is an error. */
export function readKeys(words) {
  const plain = words.trim().replace(/\s*\+\s*/g, '+').replace(/\b(page|arrow) (?=up|down|left|right)/gi, '$1')
  return plain.split(/\s+/).map((press) => {
    // "Control++" ends in the key itself.
    const parts = press.endsWith('+') ? [...press.slice(0, -1).split('+').filter(Boolean), '+'] : press.split('+')
    const last = parts.pop() ?? ''
    const held = parts.flatMap(name => HELD[name.toLowerCase()] ?? [])
    const key = NAMES[last.toLowerCase()] ?? ([...last].length === 1 ? last : undefined)
    if (key === undefined || held.length < parts.length) throw new Error(`There is no key "${press.slice(0, 40)}".`)
    return { held: [...new Set(held)], key }
  })
}

/** These write nothing and set nothing off. @param {Press} press */
export const isQuiet = ({ held, key }) => /^(?:Tab|Escape|Home|End|Page|Arrow)/.test(key) && held.every(name => name === 'Shift' || (name === 'Control' && key !== 'Escape' && key !== 'Tab'))

/**
 * Whether the system itself takes these keys, to open something, to go to another app or to lock the screen. The owner
 * allowed a few apps, so she never gets out of them this way.
 * @param {Press} press @param {string} platform
 */
export function leavesApp({ held, key }, platform) {
  const has = (/** @type {Held} */ name) => held.includes(name)
  if (platform === 'darwin') {
    if (has('Meta')) return ['Space', 'Tab', 'Q', 'q', '`'].includes(key) || (has('Control') && /^[qfd]$/i.test(key)) || (has('Alt') && ['Escape', 'Space', 'd', 'D'].includes(key)) || (has('Shift') && /^[3-6q]$/i.test(key))
    return has('Control') && /^(?:Arrow|Space|F\d)/.test(key)
  }
  if (has('Meta')) return true
  if (has('Alt')) return has('Control') || ['Tab', 'Escape', 'Space', 'F1', 'F2', 'F4'].includes(key)
  return has('Control') && key === 'Escape'
}

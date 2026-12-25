/**
 * Turns "Enter" or "Control+A" into what the browser takes for a press on a real keyboard.
 * @module @nyx-os/browser/keys
 */

const NAMED: Readonly<Record<string, readonly [string, string, number, string?]>> = {
  enter: ['Enter', 'Enter', 13, '\r'], return: ['Enter', 'Enter', 13, '\r'], tab: ['Tab', 'Tab', 9], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27],
  backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], space: [' ', 'Space', 32, ' '], insert: ['Insert', 'Insert', 45],
  arrowup: ['ArrowUp', 'ArrowUp', 38], up: ['ArrowUp', 'ArrowUp', 38], arrowdown: ['ArrowDown', 'ArrowDown', 40], down: ['ArrowDown', 'ArrowDown', 40],
  arrowleft: ['ArrowLeft', 'ArrowLeft', 37], left: ['ArrowLeft', 'ArrowLeft', 37], arrowright: ['ArrowRight', 'ArrowRight', 39], right: ['ArrowRight', 'ArrowRight', 39],
  home: ['Home', 'Home', 36], end: ['End', 'End', 35], pageup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34],
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, [`F${i + 1}`, `F${i + 1}`, 112 + i] as const])),
}
const HELD: Readonly<Record<string, readonly [number, string, string, number]>> = {
  alt: [1, 'Alt', 'AltLeft', 18], option: [1, 'Alt', 'AltLeft', 18], control: [2, 'Control', 'ControlLeft', 17], ctrl: [2, 'Control', 'ControlLeft', 17],
  meta: [4, 'Meta', 'MetaLeft', 91], cmd: [4, 'Meta', 'MetaLeft', 91], command: [4, 'Meta', 'MetaLeft', 91], shift: [8, 'Shift', 'ShiftLeft', 16],
}
const EDITS: Readonly<Record<string, string>> = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo', y: 'redo' }

export interface KeyEvent { readonly type: 'keyDown' | 'rawKeyDown' | 'keyUp', readonly key: string, readonly code: string, readonly windowsVirtualKeyCode: number, readonly modifiers: number, readonly text?: string, readonly commands?: readonly string[] }

/** Which of the keys that are held down stand in this text, as a number. */
export const heldKeys = (names: readonly string[]): number => names.reduce((sum, name) => sum | (HELD[name.trim().toLowerCase()]?.[0] ?? 0), 0)

export function pressesOf(combination: string): KeyEvent[] {
  // "Control++" is Control and plus.
  const parts = combination.trim() === '+' ? ['+'] : combination.trim().split(/\+(?!$)/).map(part => part.trim())
  const name = parts.pop() ?? ''
  const held = parts.map(part => HELD[part.toLowerCase()])
  if (held.includes(undefined)) throw new Error(`I don't know the key "${parts[held.indexOf(undefined)] ?? ''}". Write a combination like Control+A or Shift+Tab.`)
  const modifiers = held.reduce((sum, key) => sum | (key?.[0] ?? 0), 0)
  const alone = HELD[name.toLowerCase()]
  const [key, code, number, text] = alone !== undefined ? [alone[1], alone[2], alone[3]] as const : NAMED[name.toLowerCase()] ?? plain(name)
  const isTyped = text !== undefined && (modifiers & 7) === 0
  const base = { key, code, windowsVirtualKeyCode: number, modifiers }
  const command = (modifiers & 6) !== 0 ? EDITS[key.toLowerCase()] : undefined
  return [
    ...held.map((item, i): KeyEvent => ({ type: 'rawKeyDown', key: item?.[1] ?? '', code: item?.[2] ?? '', windowsVirtualKeyCode: item?.[3] ?? 0, modifiers: held.slice(0, i + 1).reduce((sum, one) => sum | (one?.[0] ?? 0), 0) })),
    { type: isTyped ? 'keyDown' : 'rawKeyDown', ...base, ...(isTyped ? { text } : {}), ...(command === undefined ? {} : { commands: [command] }) },
    { type: 'keyUp', ...base },
    ...held.toReversed().map((item): KeyEvent => ({ type: 'keyUp', key: item?.[1] ?? '', code: item?.[2] ?? '', windowsVirtualKeyCode: item?.[3] ?? 0, modifiers: 0 })),
  ]
}

function plain(name: string): readonly [string, string, number, string] {
  if ([...name].length !== 1) throw new Error(`I don't know the key "${name}". There are Enter, Tab, Escape, Backspace, Delete, Space, ArrowUp, ArrowDown, ArrowLeft, ArrowRight, Home, End, PageUp, PageDown, F1 to F12, and single letters.`)
  const upper = name.toUpperCase()
  const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^\d$/.test(name) ? `Digit${name}` : ''
  return [name, code, /^[A-Z0-9]$/.test(upper) ? upper.charCodeAt(0) : 0, name]
}

const partsOf = (combination: string): string[] => combination.trim() === '+' ? ['+'] : combination.trim().split(/\+(?!$)/).map(part => part.trim().toLowerCase())
/** The key that a combination ends with, in one spelling. */
export function keyIn(combination: string): string {
  const name = combination === ' ' ? 'space' : partsOf(combination).at(-1) || 'enter'
  return name === 'return' ? 'enter' : name
}
const holds = (combination: string, key: RegExp): boolean => partsOf(combination).slice(0, -1).some(part => key.test(part))
const isHeld = (combination: string): boolean => holds(combination, /^(?:control|ctrl|meta|cmd|command|alt|option)$/)
/** Enter with one of these sends a mail or a comment from any field. */
export const isSending = (combination: string): boolean => isHeld(combination) && keyIn(combination) === 'enter'
/** Keys that a page can give any meaning. The ones for writing, for moving and for looking something up have theirs. */
export function isShortcut(combination: string): boolean {
  if (!isHeld(combination)) return false
  const key = keyIn(combination)
  if (/^(?:arrow\w+|up|down|left|right|home|end|page(?:up|down)|tab|escape|esc)$/.test(key)) return false
  return holds(combination, /^(?:alt|option)$/) || !/^(?:[acxvzyfbiuk+=0-]|backspace|delete|insert)$/.test(key)
}
/** One sign alone, which many web apps take for an order when no field has the cursor. */
export const isLetter = (combination: string): boolean => !isHeld(combination) && /^(?:delete|backspace|[^jk/?\d])$/u.test(keyIn(combination))
/** The sign that such a key writes into a field. */
export const signOf = (combination: string): string | undefined => isHeld(combination) ? undefined : keyIn(combination) === 'space' ? ' ' : [...keyIn(combination)].length === 1 ? keyIn(combination) : undefined
const isEdit = (combination: string, letters: RegExp): boolean => holds(combination, /^(?:control|ctrl|meta|cmd|command)$/) && letters.test(keyIn(combination))
const isOldEdit = (combination: string, key: string): boolean => holds(combination, /^shift$/) && keyIn(combination) === key
export const isPasting = (combination: string): boolean => isEdit(combination, /^v$/) || isOldEdit(combination, 'insert')
export const isCopying = (combination: string): boolean => isEdit(combination, /^(?:c|x|insert)$/) || isOldEdit(combination, 'delete')

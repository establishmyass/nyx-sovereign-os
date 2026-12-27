/** Which number the keys and letters have on Linux, the same for X11 and for the desktop's own door. */

/** @type {Record<string, number>} */
const NAMED = {
  Enter: 0xff0d, Tab: 0xff09, Escape: 0xff1b, Space: 0x20, Backspace: 0xff08, Delete: 0xffff, Insert: 0xff63, Home: 0xff50, End: 0xff57, PageUp: 0xff55, PageDown: 0xff56,
  ArrowUp: 0xff52, ArrowDown: 0xff54, ArrowLeft: 0xff51, ArrowRight: 0xff53, ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, 0xffbe + i])),
}
/** @type {Record<import('../keys.js').Held, number>} */
export const HELD_SIGNS = { Control: 0xffe3, Alt: 0xffe9, Shift: 0xffe1, Meta: 0xffeb }
export const ESCAPE = NAMED['Escape']

/** @param {string} letter one letter, or the name of a key */
export function signOf(letter) {
  if (NAMED[letter] !== undefined) return NAMED[letter]
  if (letter === '\n' || letter === '\r') return NAMED['Enter']
  if (letter === '\t') return NAMED['Tab']
  const code = letter.codePointAt(0) ?? 0
  return (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) ? code : 0x1000000 + code
}

/** The app's settings: one small file on this computer. Your sign-in isn't in it. */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { isShortcut, readServerAddress } from './address.js'

export const DEFAULTS = {
  /** @type {string} */
  server: '',
  /** An empty text turns the shortcut off. */
  shortcut: 'Control+Alt+N',
  openAtLogin: false,
  /** @type {{ x?: number, y?: number, width: number, height: number }} */
  window: { width: 1120, height: 780 },
}

/** @param {string} file */
export function openSettings(file) {
  let current = { ...DEFAULTS }
  try {
    current = { ...current, ...clean(JSON.parse(readFileSync(file, 'utf8'))) }
  } catch {
    // The first start, or a broken file.
  }
  return {
    get: () => ({ ...current }),
    /** @param {Record<string, unknown>} patch */
    set(patch) {
      current = { ...current, ...clean(patch) }
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(`${file}.new`, JSON.stringify(current, null, 2), { mode: 0o600 })
      renameSync(`${file}.new`, file)
      return { ...current }
    },
  }
}

/** Keep only what is a valid setting. @param {any} from */
function clean(from) {
  /** @type {Partial<typeof DEFAULTS>} */
  const to = {}
  if (typeof from !== 'object' || from === null) return to
  if (typeof from.server === 'string') {
    try { to.server = from.server === '' ? '' : readServerAddress(from.server) } catch { /* Ask for it again. */ }
  }
  if (from.shortcut === '' || isShortcut(from.shortcut)) to.shortcut = from.shortcut
  if (typeof from.openAtLogin === 'boolean') to.openAtLogin = from.openAtLogin
  const { x, y, width, height } = from.window ?? {}
  if (width >= 380 && height >= 480) to.window = { width, height, ...(Number.isInteger(x) && Number.isInteger(y) ? { x, y } : {}) }
  return to
}

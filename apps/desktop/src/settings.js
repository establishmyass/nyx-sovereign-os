/** The app's settings. New computer keys are always sealed. Older keys are migrated by the computer switch. */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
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
  /** Lets her use this computer. Without an id she may not. */
  computer: { id: '', key: '' },
}

/** @param {typeof DEFAULTS} state */
const copy = state => ({ ...state, window: { ...state.window }, computer: { ...state.computer } })

/** @param {string} file */
export function openSettings(file) {
  let current = copy(DEFAULTS)
  try {
    current = copy({ ...current, ...clean(JSON.parse(readFileSync(file, 'utf8'))) })
  } catch {
    // The first start, or a broken file.
  }
  return {
    get: () => copy(current),
    /** @param {Record<string, unknown>} patch */
    set(patch) {
      const pending = copy({ ...current, ...clean(patch) })
      if (pending.server !== current.server) pending.computer = { ...DEFAULTS.computer }
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      const next = `${file}.${randomUUID()}.new`
      writeFileSync(next, JSON.stringify(pending, null, 2), { mode: 0o600, flag: 'wx', flush: true })
      try {
        renameSync(next, file)
      } catch (error) {
        try { unlinkSync(next) } catch { /* The target directory is unavailable. */ }
        throw error
      }
      current = pending
      return copy(current)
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
  const { id, key } = from.computer ?? {}
  if (typeof id === 'string' && typeof key === 'string' && /^[a-z0-9-]{0,64}$/.test(id) && key.length <= 4096) to.computer = id === '' ? { id: '', key: '' } : { id, key }
  const { x, y, width, height } = from.window ?? {}
  if (Number.isInteger(width) && width >= 380 && width <= 16_384 && Number.isInteger(height) && height >= 480 && height <= 16_384) {
    const validPos = Number.isInteger(x) && Math.abs(x) <= 32_768 && Number.isInteger(y) && Math.abs(y) <= 32_768
    to.window = { width, height, ...(validPos ? { x, y } : {}) }
  }
  return to
}

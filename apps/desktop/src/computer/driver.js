/**
 * What a driver does for one system: it sees the screen, does a step on it, and hears the owner's own mouse and
 * keyboard. README.md beside this file says it in full. Nothing here needs Electron, and neither may a driver.
 */

import { existsSync } from 'node:fs'

/** @typedef {{ x: number, y: number, width: number, height: number }} Area in the points that the system itself counts in, over all screens */
/** @typedef {{ x: number, y: number }} Point the same */

/**
 * @typedef {object} Thing something that can be seen, pressed or filled
 * @property {string} key the same at each look, for as long as it is the same thing
 * @property {string} kind such as "button", "text field", "checkbox", "menu item", "link" or "text"
 * @property {string} name what stands on it
 * @property {string} [value] what stands in it
 * @property {boolean} [takesSecret] a password or a code belongs here
 * @property {boolean} [hasKeyboard] what is typed now goes here
 * @property {Area} [area]
 */

/**
 * @typedef {object} View
 * @property {string} app the app that stands in front, by its name from `apps`
 * @property {string} title of its window
 * @property {Thing[]} things in the order in which people read them. None for an app that isn't in `apps` of the question.
 * @property {{ app: string, area: Area, isOverlay?: boolean }[]} [windows] every window that can be seen, the one on top first. Left out where the system doesn't tell.
 */

/** @typedef {{ area: Area, width: number, height: number, pixels: Buffer } | { area: Area, png: Buffer }} Shot what an area of the screen shows, as RGBA or as PNG */

/**
 * @typedef {{ do: 'press', thing?: Thing, point?: Point, button: 'left' | 'right', times: 1 | 2 }
 *   | { do: 'focus', thing: Thing, point?: Point }
 *   | { do: 'type', text: string }
 *   | { do: 'keys', held: import('./keys.js').Held[], key: string }
 *   | { do: 'scroll', thing?: Thing, point?: Point, by: number }
 *   | { do: 'drag', from: Point, to: Point }
 *   | { do: 'open', app: string }} Step
 */

/**
 * @typedef {object} Ears what the driver calls when the owner does something with their own hands
 * @property {(what: { kind: 'move', by: number } | { kind: 'press' } | { kind: 'key', isEscape: boolean }) => void} hand
 * @property {(why: string) => void} deaf it can't hear them any more
 */

/**
 * @typedef {object} Driver
 * @property {() => Promise<string>} missing what the owner has to install or allow first, in plain words, or an empty text
 * @property {() => Promise<string[]>} apps the apps that can be named: what runs, and what can be opened
 * @property {(ears: Ears) => Promise<() => void>} listen begin to hear the owner's hands. Resolves once it does, with the way to stop.
 * @property {(apps: readonly string[], signal: AbortSignal) => Promise<View>} look
 * @property {(signal: AbortSignal) => Promise<{ app: string, takesSecret: boolean }>} front quick: the app in front, and whether what is typed now would go where a password belongs
 * @property {(signal: AbortSignal) => Promise<Shot>} [shoot] all screens, or the window in front where the system gives no more
 * @property {(step: Step, signal: AbortSignal) => Promise<void>} act
 * @property {() => Promise<void>} letGo release every key and button that it holds
 * @property {() => Promise<void>} close
 */

/** The title of the window that shows the owner what she does. A driver marks it, so that it doesn't hide what is below it. */
export const OVERLAY_TITLE = 'Nyx is using this computer'

/** @type {Record<string, string>} */
const DRIVERS = { linux: './linux.js', darwin: './mac.js', win32: './windows.js' }

/** The driver for this system, or nothing where there is none. @returns {Promise<Driver | undefined>} */
export async function openDriver(platform = process.platform) {
  const file = DRIVERS[platform]
  if (file === undefined || !existsSync(new URL(file, import.meta.url))) return undefined
  return (await import(file)).openDriver()
}

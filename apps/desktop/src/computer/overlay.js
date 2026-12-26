/**
 * What the owner sees while she uses their computer: a frame around every screen, what she does now, where she presses,
 * and how to stop her. Every click goes through it, and it never takes the keyboard.
 */

import { fileURLToPath } from 'node:url'
import { BrowserWindow, Notification, screen } from 'electron'
import { OVERLAY_TITLE } from './driver.js'

const here = (/** @type {string} */ path) => fileURLToPath(new URL(path, import.meta.url))
const isLinux = process.platform === 'linux'
/** Newer versions of macOS show it in a picture of the screen, whatever a window asks for. Linux knows no such wish. */
const isInPictures = process.platform !== 'win32'
const TO_VANISH_MS = 80
/** A step is over quickly. Its words stay long enough to be read. */
const TO_READ_MS = 1400
/** The words at the top, on Linux. The style sheet has the same numbers. */
const [WIDE, HIGH, TOP] = [560, 54, 10]
const TAKE_OVER = 'Move the mouse to take over. Press Escape twice to stop her.'

const time = (/** @type {number} */ until) => new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
/** Four thin sides. @param {Electron.Rectangle} area @param {number} thick */
const sides = ({ x, y, width, height }, thick) => [{ x, y, width, height: thick }, { x, y: y + height - thick, width, height: thick }, { x, y, width: thick, height }, { x: x + width - thick, y, width: thick, height }]

export function openOverlay() {
  /** @type {{ window: BrowserWindow, bounds: Electron.Rectangle }[]} */
  let windows = []
  /** @type {import('./desk.js').Shown | undefined} */
  let shown
  /** The step that still stands there. @type {{ doing: string, at: import('./driver.js').Area | undefined } | undefined} */
  let step
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let fades
  let isHidden = false

  /** The driver counts in points of the screen, and a window in points that the owner chose the size of. @param {{ x: number, y: number }} point */
  const toWindow = point => process.platform === 'darwin' ? point : screen.screenToDipPoint(point)
  /** Where she presses, with a little room around it. @param {import('./driver.js').Area} at @param {Electron.Rectangle} bounds */
  function around(at, bounds) {
    const [from, to] = [toWindow(at), toWindow({ x: at.x + at.width, y: at.y + at.height })]
    const [width, height] = [Math.max(34, to.x - from.x + 10), Math.max(34, to.y - from.y + 10)]
    return { x: Math.round((from.x + to.x - width) / 2 - bounds.x), y: Math.round((from.y + to.y - height) / 2 - bounds.y), width: Math.round(width), height: Math.round(height) }
  }
  function tell() {
    if (shown === undefined) return
    const { apps, until, isWithOwner } = shown
    for (const { window, bounds } of windows) {
      if (window.isDestroyed()) continue
      const spot = isWithOwner || step?.at === undefined ? undefined : around(step.at, bounds)
      window.webContents.send('nyx:overlay', {
        isHidden, isWithOwner, isCut: isLinux, ...(spot === undefined ? {} : { spot }),
        what: isWithOwner ? 'Mouse and keyboard are yours' : step?.doing ?? `Nyx is using ${apps.join(', ')} until ${time(until)}`,
        how: isWithOwner ? 'Give them back in Nyx when you are done, or press Escape twice to stop her.' : TAKE_OVER,
      })
      // On Linux some desktops can't show a window that is see-through. It would be black. So it is cut to what it shows.
      if (isLinux) window.setShape(isHidden ? [{ x: 0, y: 0, width: 1, height: 1 }] : [...sides({ x: 0, y: 0, width: bounds.width, height: bounds.height }, isWithOwner ? 1 : 3), { x: Math.round((bounds.width - WIDE) / 2), y: TOP, width: WIDE, height: HIGH }, ...(spot === undefined ? [] : sides(spot, 3))])
    }
  }
  /** @param {Electron.Display} display */
  function cover({ bounds }) {
    const window = new BrowserWindow({
      ...bounds, title: OVERLAY_TITLE, show: false, frame: false, transparent: true, hasShadow: false, focusable: false, skipTaskbar: true,
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false, enableLargerThanScreen: true, alwaysOnTop: true,
      webPreferences: { preload: here('overlay-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false, backgroundThrottling: false },
    })
    window.setIgnoreMouseEvents(true)
    window.setAlwaysOnTop(true, 'screen-saver')
    if (process.platform !== 'win32') window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    // Windows then leaves it out of every picture of the screen, also out of hers, and so does an older macOS.
    window.setContentProtection(true)
    window.webContents.once('did-finish-load', () => { tell(); if (!window.isDestroyed()) window.showInactive() })
    void window.loadFile(here('overlay.html')).catch(() => undefined)
    return { window, bounds }
  }
  function uncover() {
    for (const { window } of windows) if (!window.isDestroyed()) window.destroy()
    windows = []
    clearTimeout(fades)
    step = undefined
  }
  const again = () => { if (shown !== undefined) { uncover(); windows = screen.getAllDisplays().map(cover) } }
  for (const event of /** @type {const} */ (['display-added', 'display-removed', 'display-metrics-changed'])) screen.on(/** @type {any} */ (event), again)

  return {
    /** @param {import('./desk.js').Shown | undefined} next */
    show(next) {
      const isNew = shown === undefined && next !== undefined
      shown = next
      if (next === undefined) { uncover(); return }
      if (next.isWithOwner) step = undefined
      if (next.doing !== '') {
        step = { doing: next.doing, at: next.at }
        clearTimeout(fades)
        fades = setTimeout(() => { step = undefined; tell() }, TO_READ_MS)
      }
      if (!isNew) { tell(); return }
      again()
      // On Wayland no program may stay above the others, so the words also come as a message of the desktop.
      if (process.env.XDG_SESSION_TYPE === 'wayland' && Notification.isSupported()) new Notification({ title: `Nyx is using ${next.apps.join(', ')}`, body: 'Move the mouse to take over. Press Escape twice to stop her.' }).show()
    },
    /** Where the system can't leave it out of a picture, it is gone for that moment. @template T @param {() => Promise<T>} work @returns {Promise<T>} */
    async unseen(work) {
      if (!isInPictures || windows.length === 0) return work()
      isHidden = true
      tell()
      await new Promise((done) => { setTimeout(done, TO_VANISH_MS) })
      try { return await work() } finally { isHidden = false; tell() }
    },
  }
}

/**
 * What the owner sees while she uses their computer: a frame around every screen, what she does now, where she presses,
 * and how to stop her. Every click goes through it, and it never takes the keyboard.
 */

import { fileURLToPath } from 'node:url'
import { BrowserWindow, Notification, screen } from 'electron'
import { OVERLAY_TITLE } from './driver.js'

const here = (/** @type {string} */ path) => fileURLToPath(new URL(path, import.meta.url))
const TO_VANISH_MS = 80

export function openOverlay() {
  /** @type {{ window: BrowserWindow, bounds: Electron.Rectangle }[]} */
  let windows = []
  /** @type {import('./desk.js').Shown | undefined} */
  let shown
  let isHidden = false

  /** The driver counts in points of the screen, and a window in points that the owner chose the size of. @param {{ x: number, y: number }} point */
  const toWindow = point => process.platform === 'darwin' ? point : screen.screenToDipPoint(point)
  function tell() {
    for (const { window, bounds } of windows) {
      if (window.isDestroyed() || shown === undefined) continue
      const { at, apps, until, isWithOwner, doing } = shown
      const [from, to] = at === undefined ? [] : [toWindow(at), toWindow({ x: at.x + at.width, y: at.y + at.height })]
      window.webContents.send('nyx:overlay', { apps, until, isWithOwner, doing, isHidden, ...(from === undefined || to === undefined ? {} : { at: { x: from.x - bounds.x, y: from.y - bounds.y, width: to.x - from.x, height: to.y - from.y } }) })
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
    // Windows and macOS then leave it out of every picture of the screen, also out of hers.
    window.setContentProtection(true)
    window.webContents.once('did-finish-load', () => { tell(); if (!window.isDestroyed()) window.showInactive() })
    void window.loadFile(here('overlay.html')).catch(() => undefined)
    return { window, bounds }
  }
  function uncover() {
    for (const { window } of windows) if (!window.isDestroyed()) window.destroy()
    windows = []
  }
  const again = () => { if (shown !== undefined) { uncover(); windows = screen.getAllDisplays().map(cover) } }
  for (const event of /** @type {const} */ (['display-added', 'display-removed', 'display-metrics-changed'])) screen.on(/** @type {any} */ (event), again)

  return {
    /** @param {import('./desk.js').Shown | undefined} next */
    show(next) {
      const isNew = shown === undefined && next !== undefined
      shown = next
      if (next === undefined) { uncover(); return }
      if (!isNew) { tell(); return }
      again()
      // On Wayland no program may stay above the others, so the words also come as a message of the desktop.
      if (process.env.XDG_SESSION_TYPE === 'wayland' && Notification.isSupported()) new Notification({ title: `Nyx is using ${next.apps.join(', ')}`, body: 'Move the mouse to take over. Press Escape twice to stop her.' }).show()
    },
    /** Where the system can't leave it out of a picture, it is gone for that moment. @template T @param {() => Promise<T>} work @returns {Promise<T>} */
    async unseen(work) {
      if (process.platform !== 'linux' || windows.length === 0) return work()
      isHidden = true
      tell()
      await new Promise((done) => { setTimeout(done, TO_VANISH_MS) })
      try { return await work() } finally { isHidden = false; tell() }
    },
  }
}

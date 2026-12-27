/** Lets her use this computer, inside the desktop app: the owner's switch, the key, the frame on the screen and the menu. */

import { randomBytes } from 'node:crypto'
import tls from 'node:tls'
import { dialog, net, powerMonitor, safeStorage } from 'electron'
import { connectComputer, pair } from './computer.js'
import { openDriver } from './driver.js'
import { openOverlay } from './overlay.js'

/** The key opens a way to this computer, so it lies there sealed where the system has a place for that. @param {string} key */
const seal = key => safeStorage.isEncryptionAvailable() ? `sealed:${safeStorage.encryptString(key).toString('base64')}` : `plain:${key}`
/** Nothing while the system doesn't give it out, such as before the owner unlocked it. @param {string} kept @returns {string | undefined} */
function unseal(kept) {
  try { return kept.startsWith('sealed:') ? safeStorage.decryptString(Buffer.from(kept.slice(7), 'base64')) : kept.replace(/^plain:/, '') } catch { return undefined }
}
const TRY_AGAIN_MS = 15_000
const LOCKED = 'Your system keeps the key of this computer locked. Unlock its passwords, or turn the switch off and on.'

/**
 * @param {object} options
 * @param {ReturnType<typeof import('../settings.js').openSettings>} options.settings
 * @param {() => Electron.BrowserWindow | undefined} options.window for the question to the owner
 * @param {() => void} options.changed the menu has to change
 * @param {number} [options.tryAgainMs] how long it waits for a key that the system keeps locked
 */
export async function openComputer({ settings, window, changed, tryAgainMs = TRY_AGAIN_MS }) {
  // Also trust what the owner's system trusts, such as a certificate of their own network.
  try { tls.setDefaultCACertificates([...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])]) } catch { /* An older Electron can't. */ }
  const driver = await openDriver()
  const overlay = driver === undefined ? undefined : openOverlay()
  /** @type {ReturnType<typeof connectComputer> | undefined} */
  let computer
  /** What she uses now. */
  let apps = ''
  let hands = 'none'
  /** Set while the key is locked. @type {ReturnType<typeof setTimeout> | undefined} */
  let waits

  async function forget() {
    clearTimeout(waits)
    waits = undefined
    settings.set({ computer: { id: '', key: '' } })
    const old = computer
    computer = undefined
    await old?.close()
  }
  function start() {
    const { server, computer: { id, key } } = settings.get()
    waits = undefined
    if (driver === undefined || overlay === undefined || server === '' || id === '') return
    const mine = unseal(key)
    // The server would turn a wrong key away, and this computer would forget the right one for that.
    if (mine === undefined) { waits = setTimeout(start, tryAgainMs); return }
    computer = connectComputer({
      driver, server, id, key: mine, unseen: overlay.unseen,
      show: (shown) => {
        overlay.show(shown)
        const next = shown === undefined ? 'none' : shown.isWithOwner ? 'owner' : 'her'
        apps = shown?.apps.join(', ') ?? ''
        if (next !== hands) { hands = next; changed() }
      },
      // The owner removed this computer in Nyx.
      onState: (state) => { if (state === 'removed') void forget() },
    })
  }
  start()
  // Behind a locked screen nobody sees what she does.
  for (const event of /** @type {const} */ (['lock-screen', 'suspend'])) powerMonitor.on(/** @type {any} */ (event), () => computer?.desk.end())

  return {
    async state() {
      const isOn = settings.get().computer.id !== ''
      return { canBe: driver !== undefined, isOn, line: computer?.state ?? 'away', missing: waits !== undefined ? LOCKED : isOn && driver !== undefined ? await driver.missing().catch(error => error instanceof Error ? error.message : String(error)) : '' }
    },
    /** With the six digits. The page only asks: the owner says yes in a window of the app itself. @param {string} code */
    async connect(code) {
      if (driver === undefined) throw new Error('This app can\'t do that on your system.')
      const { server } = settings.get()
      const on = window()
      const question = { type: /** @type {const} */ ('question'), buttons: ['Let her use it', 'Cancel'], defaultId: 1, cancelId: 1, message: 'Let Nyx use this computer?', detail: 'She can then see and use the apps that you allow, each time for as long as you say. A frame around the screen shows when she does. Move the mouse to take over, or press Escape twice to stop her.' }
      const { response } = await (on === undefined ? dialog.showMessageBox(question) : dialog.showMessageBox(on, question))
      if (response !== 0) throw new Error('You said no, so nothing changed.')
      const { id, key } = await pair(server, code, `computer-${randomBytes(4).toString('hex')}`, (url, options) => net.fetch(url, { ...options, credentials: 'omit' }))
      await forget()
      settings.set({ computer: { id, key: seal(key) } })
      start()
    },
    /** @returns {Promise<string>} what the server calls this computer, so that it can forget it too */
    async disconnect() { const { id } = settings.get().computer; await forget(); return id },
    /** What the menu of the app shows while she is at it. @returns {Electron.MenuItemConstructorOptions[]} */
    menu() {
      if (hands === 'none') return []
      return [
        { label: hands === 'owner' ? 'Mouse and keyboard are yours' : `Nyx is using ${apps}`, enabled: false },
        ...(hands === 'owner' ? [{ label: 'Give them back to her', click: () => computer?.desk.giveBack() }] : []),
        { label: 'Stop her', click: () => computer?.desk.stop() },
        { type: 'separator' },
      ]
    },
    close: async () => { clearTimeout(waits); const old = computer; computer = undefined; await old?.close() },
  }
}

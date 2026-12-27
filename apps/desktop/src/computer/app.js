/** Lets her use this computer, inside the desktop app: the owner's switch, the key, the frame on the screen and the menu. */

import { randomBytes } from 'node:crypto'
import tls from 'node:tls'
import { dialog, net, powerMonitor, safeStorage } from 'electron'
import { connectComputer, pair } from './computer.js'
import { openDriver } from './driver.js'
import { openOverlay } from './overlay.js'

const TRY_AGAIN_MS = 15_000
const LOCKED = 'Your system keeps the key of this computer locked. Unlock the system keyring. Nyx will try again automatically.'
const UNAVAILABLE = 'Unlock or enable the system keyring before connecting this computer. You can still chat.'
const LEGACY = 'An older key is saved without encryption. Unlock or enable the system keyring so Nyx can protect it before reconnecting.'
const SAVE_FAILED = 'Nyx could not save the protected key. Check that the app can write its settings.'
const AFTER_PAIRING = 'Nyx could not keep the new key safely. Remove the new computer on the server, unlock the system keyring and try again with new digits.'

/** Electron can report encryption available even with Linux's basic_text fallback. */
function hasKeyring() {
  try {
    return safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' ||
      ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(safeStorage.getSelectedStorageBackend()))
  } catch { return false }
}

/** A locked keyring may be discovered only when the app actually uses it. @param {string} key */
function seal(key) {
  if (!key || !hasKeyring()) return undefined
  try {
    const bytes = safeStorage.encryptString(key)
    if (!bytes.length || safeStorage.decryptString(bytes) !== key) return undefined
    const sealed = `sealed:${bytes.toString('base64')}`
    return sealed.length <= 4096 ? sealed : undefined
  } catch { return undefined }
}

/** @param {string} kept */
function unseal(kept) {
  if (!hasKeyring()) return undefined
  try { return safeStorage.decryptString(Buffer.from(kept.slice(7), 'base64')) || undefined } catch { return undefined }
}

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
  let missing = ''

  async function replace(next = { id: '', key: '' }) {
    // Commit before dropping a previous connection, also when a replacement fails.
    settings.set({ computer: next })
    clearTimeout(waits)
    waits = undefined
    missing = ''
    const old = computer
    computer = undefined
    await old?.close()
  }
  /** @param {string} why */
  function waitForKey(why) {
    missing = why
    waits = setTimeout(start, tryAgainMs)
  }
  function start() {
    const { server, computer: { id, key } } = settings.get()
    waits = undefined
    missing = ''
    if (driver === undefined || overlay === undefined || server === '' || id === '') return
    const sealed = key.startsWith('sealed:')
    const mine = sealed ? unseal(key) : key.replace(/^plain:/, '')
    if (!mine) return waitForKey(sealed ? LOCKED : LEGACY)
    if (!sealed) {
      // Older versions stored the key as plain text. Never send it until the protected copy is on disk.
      const protectedKey = seal(mine)
      if (!protectedKey) return waitForKey(LEGACY)
      try { settings.set({ computer: { id, key: protectedKey } }) } catch { return waitForKey(SAVE_FAILED) }
    }
    computer = connectComputer({
      driver, server, id, key: mine, unseen: overlay.unseen,
      show: (shown) => {
        overlay.show(shown)
        const next = shown === undefined ? 'none' : shown.isWithOwner ? 'owner' : 'her'
        apps = shown?.apps.join(', ') ?? ''
        if (next !== hands) { hands = next; changed() }
      },
      // The owner removed this computer in Nyx.
      onState: (state) => { if (state === 'removed') void replace() },
    })
  }
  start()
  // Behind a locked screen nobody sees what she does.
  for (const event of /** @type {const} */ (['lock-screen', 'suspend'])) powerMonitor.on(/** @type {any} */ (event), () => computer?.desk.end())

  return {
    async state() {
      const isOn = settings.get().computer.id !== ''
      const why = missing || (!isOn && driver !== undefined && !hasKeyring() ? UNAVAILABLE : '')
      return { canBe: driver !== undefined, isOn, line: computer?.state ?? 'away', missing: why || (isOn && driver !== undefined ? await driver.missing().catch(error => error instanceof Error ? error.message : String(error)) : '') }
    },
    /** With the six digits. The page only asks: the owner says yes in a window of the app itself. @param {string} code */
    async connect(code) {
      if (driver === undefined) throw new Error('This app can\'t do that on your system.')
      if (missing || !hasKeyring()) throw new Error(missing || UNAVAILABLE)
      const { server } = settings.get()
      const on = window()
      const question = { type: /** @type {const} */ ('question'), buttons: ['Let her use it', 'Cancel'], defaultId: 1, cancelId: 1, message: 'Let Nyx use this computer?', detail: 'She can then see and use the apps that you allow, each time for as long as you say. A frame around the screen shows when she does. Move the mouse to take over, or press Escape twice to stop her.' }
      const { response } = await (on === undefined ? dialog.showMessageBox(question) : dialog.showMessageBox(on, question))
      if (response !== 0) throw new Error('You said no, so nothing changed.')
      // The six digits are single use. Check both operations after the dialog and before sending them.
      if (!seal(randomBytes(32).toString('hex'))) throw new Error(UNAVAILABLE)
      const { id, key } = await pair(server, code, `computer-${randomBytes(4).toString('hex')}`, (url, options) => net.fetch(url, { ...options, credentials: 'omit' }))
      const protectedKey = seal(key)
      if (!protectedKey || !/^[a-z0-9-]{1,64}$/.test(id)) throw new Error(AFTER_PAIRING)
      try { await replace({ id, key: protectedKey }) } catch { throw new Error(AFTER_PAIRING) }
      start()
    },
    /** @returns {Promise<string>} what the server calls this computer, so that it can forget it too */
    async disconnect() { const { id } = settings.get().computer; await replace(); return id },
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

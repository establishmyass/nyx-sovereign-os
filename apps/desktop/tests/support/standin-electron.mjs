/** As much of Electron as the part for her hand on this computer needs. A test decides what the owner and the system do. */

export const system = { isLocked: false, available: true, backend: 'gnome_libsecret', answer: 1 }

const turn = (/** @type {string} */ text) => [...text].reverse().join('')
export const safeStorage = {
  isEncryptionAvailable: () => system.available,
  getSelectedStorageBackend() {
    if (process.platform !== 'linux') throw new Error('Only on Linux.')
    return system.backend
  },
  encryptString: (/** @type {string} */ text) => Buffer.from(turn(text)),
  decryptString(/** @type {Buffer} */ bytes) { if (system.isLocked) throw new Error('The keyring is locked.'); return turn(bytes.toString()) },
}
export const dialog = { showMessageBox: async () => ({ response: system.answer }) }
export const net = { fetch }
export const powerMonitor = { on: () => undefined }
export const screen = { on: () => undefined, getAllDisplays: () => [], screenToDipPoint: (/** @type {object} */ point) => point }
export class BrowserWindow {}
export class Notification { static isSupported() { return false } }

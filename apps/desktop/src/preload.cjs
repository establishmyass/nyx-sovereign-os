/** The few things that Nyx's pages may ask of the desktop app. The app checks each call again. */

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('nyxDesktop', {
  supportsScreenShare: true,
  /** @returns {Promise<{ version: string, server: string, shortcut: string, shortcutWorks: boolean, openAtLogin: boolean }>} */
  settings: () => ipcRenderer.invoke('nyx:settings'),
  openInBrowser: () => ipcRenderer.invoke('nyx:voice-browser'),
  /** @param {{ shortcut?: string, openAtLogin?: boolean }} patch */
  change: patch => ipcRenderer.invoke('nyx:change', patch),
  /** @param {{ title: string, body: string, url: string }} alert */
  notify: alert => ipcRenderer.invoke('nyx:notify', alert),
  /** @param {string} address */
  connect: address => ipcRenderer.invoke('nyx:connect', address),
  disconnect: () => ipcRenderer.invoke('nyx:disconnect'),
  /** Whether she may use this computer. */
  computer: {
    /** @returns {Promise<{ canBe: boolean, isOn: boolean, line: string, missing: string }>} */
    state: () => ipcRenderer.invoke('nyx:computer'),
    /** @param {string} code the six digits */
    connect: async (code) => { const problem = await ipcRenderer.invoke('nyx:computer-connect', code); if (problem !== '') throw new Error(problem) },
    /** @returns {Promise<string>} what the server calls this computer */
    disconnect: () => ipcRenderer.invoke('nyx:computer-disconnect'),
  },
})

// The page hears that the window was opened, so that the owner can write at once.
ipcRenderer.on('nyx:shown', () => { window.dispatchEvent(new Event('nyx:shown')) })
ipcRenderer.on('nyx:hidden', () => { window.dispatchEvent(new Event('nyx:hidden')) })

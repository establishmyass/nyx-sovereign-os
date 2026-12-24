/** The few things that Nyx's pages may ask of the desktop app. The app checks each call again. */

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('nyxDesktop', {
  /** @returns {Promise<{ version: string, server: string, shortcut: string, shortcutWorks: boolean, openAtLogin: boolean }>} */
  settings: () => ipcRenderer.invoke('nyx:settings'),
  /** @param {{ shortcut?: string, openAtLogin?: boolean }} patch */
  change: patch => ipcRenderer.invoke('nyx:change', patch),
  /** @param {{ title: string, body: string, url: string }} alert */
  notify: alert => ipcRenderer.invoke('nyx:notify', alert),
  /** @param {string} address */
  connect: address => ipcRenderer.invoke('nyx:connect', address),
  disconnect: () => ipcRenderer.invoke('nyx:disconnect'),
})

// The page hears that the window was opened, so that the owner can write at once.
ipcRenderer.on('nyx:shown', () => { window.dispatchEvent(new Event('nyx:shown')) })

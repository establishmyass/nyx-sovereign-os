/** The page of the frame only hears what to show. It can ask for nothing. */

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('nyxOverlay', { hear: then => { ipcRenderer.on('nyx:overlay', (_event, shown) => then(shown)) } })

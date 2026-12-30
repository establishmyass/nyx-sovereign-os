/**
 * Nyx on the desktop. It shows the same screens as the browser, from the owner's own server,
 * and adds a window, a tray icon, a shortcut that works in any program, and alerts.
 *
 * The pages get no access to this computer. They can only use the calls in preload.cjs.
 */

import { isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeTheme, net, Notification, screen, session, shell, systemPreferences, Tray } from 'electron'
import { isOnServer, mayOpenOutside, readServerAddress } from './address.js'
import { setAutostart } from './autostart.js'
import { openComputer } from './computer/app.js'
import { openSettings } from './settings.js'

const here = (/** @type {string} */ path) => fileURLToPath(new URL(path, import.meta.url))
const ICON = here('../assets/icon.png')
const isMac = process.platform === 'darwin'
const CONNECT_PAGE = here('connect.html')
const PARTITION = 'persist:nyx'

if (process.platform === 'linux') {
  // The voices that Linux itself has.
  app.commandLine.appendSwitch('enable-speech-dispatcher')
  // On Wayland the desktop asks the owner whether the app may have a shortcut.
  app.commandLine.appendSwitch('enable-features', 'GlobalShortcutsPortal')
}
// A hidden window would sleep, and she couldn't show an alert.
app.commandLine.appendSwitch('disable-renderer-backgrounding')

const developer = app.getVersion().includes('-developer.')
app.setName(developer ? 'Nyx Developer' : 'Nyx')
if (developer) app.setPath('userData', join(app.getPath('appData'), 'Nyx Developer'))
// Windows shows alerts only for a program that it knows. The setup program writes the same name into the start menu.
app.setAppUserModelId(developer ? 'os.nyx.desktop.developer' : 'os.nyx.desktop')
const settings = openSettings(join(app.getPath('userData'), 'settings.json'))

/** @type {BrowserWindow | undefined} */
let win
/** @type {Tray | undefined} */
let tray
/** Lets her use this computer, once the owner wants that. @type {Awaited<ReturnType<typeof openComputer>> | undefined} */
let computer
/** @type {Promise<void> | undefined} */
let preparingComputer
let switching = false
let isQuitting = false
let shortcutWorks = false
/** Alerts that show now. Without this list they would be collected, and a click would do nothing. @type {Set<Notification>} */
const alerts = new Set()

const isServerPage = (/** @type {string} */ url) => !switching && isOnServer(url, settings.get().server)
const isConnectPage = (/** @type {string} */ url) => url.split(/[?#]/)[0] === pathToFileURL(CONNECT_PAGE).href

function openNyx(path = '/') {
  const { server } = settings.get()
  if (server === '') return showConnectPage()
  let target
  try {
    target = new URL(path, server)
  } catch {
    return showConnectPage()
  }
  if (!isOnServer(target.href, server)) return win?.loadURL(server).catch(() => undefined)
  return win?.loadURL(target.href).catch(() => undefined)
}

/** @param {string} [problem] */
function showConnectPage(problem) {
  return win?.loadFile(CONNECT_PAGE, problem === undefined ? {} : { query: { problem } }).catch(() => undefined)
}

/** @param {string} [path] a screen to open, such as `/activity` */
function show(path) {
  if (win === undefined) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  win.webContents.send('nyx:shown')
  if (path !== undefined) void openNyx(path)
}

function toggle() {
  if (win?.isVisible() && win.isFocused()) win.hide()
  else show()
}

function registerShortcut() {
  globalShortcut.unregisterAll()
  const { shortcut } = settings.get()
  shortcutWorks = shortcut !== '' && globalShortcut.register(shortcut, toggle)
}

function createWindow() {
  const { window: bounds } = settings.get()
  // A screen that is gone would leave the window where nobody can see it.
  const isSeen = bounds.x === undefined || screen.getAllDisplays().some(({ workArea: area }) =>
    (bounds.x ?? 0) < area.x + area.width - 80 && (bounds.x ?? 0) + bounds.width > area.x + 80
    && (bounds.y ?? 0) < area.y + area.height - 80 && (bounds.y ?? 0) >= area.y - 10)
  win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    ...(isSeen && bounds.x !== undefined && bounds.y !== undefined ? { x: bounds.x, y: bounds.y } : {}),
    minWidth: 380,
    minHeight: 480,
    show: false,
    title: 'Nyx',
    icon: ICON,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#121214' : '#f4f3f0',
    webPreferences: {
      preload: here('preload.cjs'),
      partition: PARTITION,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
      backgroundThrottling: false,
    },
  })
  win.webContents.setUserAgent(`${win.webContents.getUserAgent().replace(/ (nyx-desktop|Nyx|Electron)\/\S+/g, '')} NyxDesktop/${app.getVersion()}`)
  // Background throttling is off for alerts, so visibilitychange alone may miss the tray.
  const endCalls = () => win?.webContents.send('nyx:hidden')
  win.on('hide', endCalls)
  win.on('minimize', endCalls)

  const keepBounds = () => { if (win && !win.isMaximized() && !win.isFullScreen()) settings.set({ window: win.getBounds() }) }
  win.on('close', (event) => {
    keepBounds()
    // She stays in the tray, so that her questions still reach the owner. Without a tray, the shortcut or a new start opens her.
    if (!isQuitting) { event.preventDefault(); win?.hide() }
  })
  win.webContents.on('did-fail-load', (_event, code, _text, url, isMainFrame) => {
    // -3 is a page that was left before it was ready.
    if (isMainFrame && code !== -3 && isServerPage(url)) void showConnectPage('Nyx can\'t be reached right now. Check the address and your connection.')
  })
  return win
}

/** Only the owner's server shows in the window. Every other link opens in the browser. */
function guard(/** @type {Electron.WebContents} */ contents) {
  const outside = (/** @type {string} */ url) => {
    if (!mayOpenOutside(url)) return
    try {
      void shell.openExternal(new URL(url).href).catch(() => {
        if (win && !win.isDestroyed()) void dialog.showMessageBox(win, { type: 'warning', message: 'Could not open the link. Check your default browser or mail app.' })
      })
    } catch { /* ignore malformed URL */ }
  }
  // Electron dispatches will-frame-navigate first. Cancelling it prevents will-navigate.
  contents.on('will-frame-navigate', (event) => {
    if (isServerPage(event.url)) return
    event.preventDefault()
    if (event.isMainFrame) outside(event.url)
  })
  contents.on('will-redirect', (event) => {
    if (!isServerPage(event.url)) event.preventDefault()
  })
  contents.on('will-attach-webview', event => event.preventDefault())
  contents.setWindowOpenHandler(({ url }) => {
    outside(url)
    return { action: 'deny' }
  })
}

function setUpSession() {
  const nyx = session.fromPartition(PARTITION)
  // Write the sign-in to disk at once, so that a power cut right after it doesn't lose it.
  nyx.cookies.on('changed', () => { void nyx.cookies.flushStore() })
  // Both would fetch word lists from Google.
  for (const each of [nyx, session.defaultSession]) {
    each.setSpellCheckerEnabled(false)
    each.setSpellCheckerLanguages([])
  }
  const may = (/** @type {string} */ permission, /** @type {string} */ url, /** @type {{ isMainFrame?: boolean, mediaTypes?: string[], mediaType?: string }} */ details) => {
    if (details?.isMainFrame === false || !isServerPage(url)) return false
    if (permission === 'media') {
      if (!win?.isVisible() || win.isMinimized()) return false
      const types = details?.mediaTypes ?? (details?.mediaType ? [details.mediaType] : [])
      return types.length > 0 && types.every(type => type === 'audio')
    }
    return ['clipboard-sanitized-write', 'screen-wake-lock', 'persistent-storage'].includes(permission)
  }
  nyx.setPermissionRequestHandler((contents, permission, answer, details) => {
    const isAllowed = contents === win?.webContents && isServerPage(contents.getURL())
      && may(permission, details.requestingUrl ?? contents.getURL(), /** @type {any} */ (details))
    // macOS asks the owner too, once.
    if (isAllowed && isMac && permission === 'media') void systemPreferences.askForMediaAccess('microphone')
      .then(allowed => answer(allowed && !!win?.isVisible() && !win.isMinimized() && contents === win.webContents && isServerPage(contents.getURL())), () => answer(false))
    else answer(isAllowed)
  })
  nyx.setPermissionCheckHandler((contents, permission, origin, details) => contents === win?.webContents
    && isServerPage(contents.getURL()) && may(permission, origin, /** @type {any} */ (details)))

  let pickingDisplay = false
  nyx.setDisplayMediaRequestHandler((request, callback) => {
    void (async () => {
      const canShare = () => !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()
        && !switching && request.frame === win.webContents.mainFrame && isServerPage(win.webContents.getURL())
      if (pickingDisplay || !canShare()) { callback({}); return }
      pickingDisplay = true
      try {
        const raw = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } })
        const sources = raw.filter(source => source.name.trim() !== '').slice(0, 8)
        if (sources.length === 0 || !canShare() || !win) { callback({}); return }
        const zh = app.getLocale().startsWith('zh')
        const labels = sources.map(source => {
          const kind = source.id.startsWith('screen:') ? (zh ? '屏幕' : 'Screen') : (zh ? '窗口' : 'Window')
          const clean = source.name.replace(/\p{Cc}/gu, ' ').trim().slice(0, 60)
          return `[${kind}] ${clean}`
        })
        const { response } = await dialog.showMessageBox(win, {
          type: 'question',
          message: zh ? '选择要预览的屏幕或窗口' : 'Choose a screen or window to preview',
          detail: zh
            ? '画面会先在本地预览，不会自动发送，也不包含系统声音。'
            : 'The selection stays in local preview until you share it. System audio is never captured.',
          buttons: [zh ? '取消' : 'Cancel', ...labels],
          cancelId: 0,
          defaultId: 0,
        })
        const chosen = response > 0 ? sources[response - 1] : undefined
        callback(chosen && canShare() ? { video: chosen } : {})
      } catch {
        callback({})
      } finally {
        pickingDisplay = false
      }
    })()
  })
}

/** Only one server may occupy the persistent partition, even if its replacement uses another port on the same host.
 * @param {string} server */
async function changeServer(server) {
  if (switching) throw new Error('The server is changing. Try again.')
  if (server === settings.get().server) return
  switching = true
  try {
    await preparingComputer
    await computer?.disconnect()
    settings.set({ server: '' })
    for (const alert of alerts) { alerts.delete(alert); alert.close() }
    // Unload the previous origin before clearing storage. A live form here would allow
    // a fast reconnect to race the still-pending clearData() on Windows.
    if (win && !isConnectPage(win.webContents.getURL())) await win.loadURL('about:blank')
    const nyx = session.fromPartition(PARTITION)
    await nyx.closeAllConnections()
    await nyx.clearAuthCache()
    await nyx.clearData()
    await nyx.cookies.flushStore()
    win?.webContents.navigationHistory.clear()
    if (server) settings.set({ server })
  } finally {
    switching = false
  }
}

/** @param {string} server @returns {Promise<string>} what is wrong, or an empty text */
async function checkServer(server) {
  try {
    const answer = await net.fetch(`${server}/api/health`, { signal: AbortSignal.timeout(10_000), credentials: 'omit', redirect: 'error' })
    const health = await answer.json().catch(() => ({}))
    return health?.name === 'Nyx OS' ? '' : 'Something answers there, but it isn\'t Nyx.'
  } catch (error) {
    const code = error instanceof Error ? error.message : ''
    if (/CERT/.test(code)) return 'The certificate of this address isn\'t valid, so the app can\'t be sure that it is your server.'
    return 'Nobody answers at this address. Is the server running?'
  }
}

/**
 * @param {string} name
 * @param {(url: string) => boolean} mayAsk which pages may use this call
 * @param {(value: any) => unknown} run
 */
function handle(name, mayAsk, run) {
  ipcMain.handle(name, (event, value) => {
    const frame = event.senderFrame
    if (event.sender !== win?.webContents || frame === null || frame !== event.sender.mainFrame
      || frame.parent !== null || !mayAsk(frame.url) || !mayAsk(event.sender.getURL())) throw new Error('This page may not do that.')
    return run(value)
  })
}

function registerCalls() {
  const anyPage = (/** @type {string} */ url) => isServerPage(url) || isConnectPage(url)
  // A mounted AppImage disappears when the last window exits.
  const { APPDIR, APPIMAGE } = process.env
  const executable = process.platform === 'linux' && APPDIR && APPIMAGE && isAbsolute(APPIMAGE)
    && process.execPath === join(APPDIR, 'usr/bin/nyx-desktop') ? APPIMAGE : process.execPath
  const command = app.isPackaged ? [executable] : [process.execPath, app.getAppPath()]
  const state = () => {
    const { server, shortcut, openAtLogin } = settings.get()
    return { version: app.getVersion(), server, shortcut, shortcutWorks, openAtLogin }
  }
  handle('nyx:settings', anyPage, state)
  handle('nyx:voice-browser', isServerPage, async () => {
    const origin = settings.get().server
    if (!win?.isFocused() || !mayOpenOutside(origin)) return
    const zh = app.getLocale().startsWith('zh')
    const { response } = await dialog.showMessageBox(win, {
      message: zh ? '在浏览器中打开 Nyx？' : 'Open Nyx in your browser?',
      detail: origin + '\n' + (zh ? '在浏览器中登录后重新发起通话。应用登录状态不会转移。' : 'Sign in there to start a separate call. Your app session stays here.'),
      buttons: zh ? ['取消', '打开'] : ['Cancel', 'Open'], cancelId: 0, defaultId: 0,
    })
    // Pass only the original server origin. No URL, credentials or task context from the renderer.
    if (response === 1 && win?.isVisible() && !switching && origin === settings.get().server) await shell.openExternal(origin + '/')
  })
  handle('nyx:change', isServerPage, (patch) => {
    const { shortcut, openAtLogin } = patch ?? {}
    const before = settings.get()
    const wantsAutostart = typeof openAtLogin === 'boolean' && openAtLogin !== before.openAtLogin
    if (wantsAutostart) {
      if (process.platform === 'linux') setAutostart(openAtLogin, command, developer)
      else app.setLoginItemSettings({ openAtLogin, path: process.execPath, args: [...command.slice(1), '--hidden'] })
    }
    const after = settings.set({ shortcut, openAtLogin })
    if (after.shortcut !== before.shortcut) registerShortcut()
    return state()
  })
  handle('nyx:notify', isServerPage, (payload) => {
    if (win?.isFocused() || !Notification.isSupported()) return
    const url = payload?.url
    // Older servers also send private text. The OS may retain notification history beyond sign-out.
    const body = app.getLocale().startsWith('zh') ? '打开 Nyx 查看更新。' : 'Open Nyx to see the update.'
    const alert = new Notification({ title: 'Nyx', body, icon: ICON })
    const path = typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') && !url.includes('\\') && !/\p{Cc}/u.test(url) ? url : '/'
    alerts.add(alert)
    alert.on('click', () => { if (alerts.delete(alert) && !switching) show(path) })
    alert.on('close', () => { alerts.delete(alert) })
    alert.show()
  })
  handle('nyx:connect', isConnectPage, async (typed) => {
    let server
    try {
      server = readServerAddress(String(typed))
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
    const problem = await checkServer(server)
    if (problem !== '') return problem
    if (switching || !win || !isConnectPage(win.webContents.getURL())) return 'The server changed. Try again.'
    try { await changeServer(server) } catch { return 'Could not clear the previous session. Restart Nyx and try again.' }
    void openNyx()
    return ''
  })
  // The page only asks for it. Whether she may use this computer, the owner says in a window of the app itself.
  handle('nyx:computer', isServerPage, async () => {
    await preparingComputer
    return await computer?.state() ?? { canBe: false, isOn: false, line: 'away', missing: 'Restart the desktop app to load computer control.' }
  })
  handle('nyx:computer-connect', isServerPage, async (code) => {
    await preparingComputer
    if (!computer) return 'Restart the desktop app to load computer control.'
    try { await computer.connect(String(code)) } catch (error) { return error instanceof Error ? error.message : String(error) }
    return ''
  })
  handle('nyx:computer-disconnect', isServerPage, async () => await computer?.disconnect() ?? '')
  handle('nyx:disconnect', isServerPage, async () => {
    try {
      await changeServer('')
    } catch {
      await showConnectPage('Could not clear the previous session. Restart Nyx and try again.')
      return
    }
    await showConnectPage()
    win?.webContents.navigationHistory.clear()
  })
}

function createTray() {
  // The menu bar of macOS colors a plain black shape itself.
  tray = new Tray(here(isMac ? '../assets/trayTemplate.png' : '../assets/tray.png'))
  tray.setToolTip('Nyx')
  setTrayMenu()
  // On macOS a click opens the menu.
  if (!isMac) tray.on('click', toggle)
}

function setTrayMenu() {
  const zh = app.getLocale().startsWith('zh')
  tray?.setContextMenu(Menu.buildFromTemplate([
    ...(computer?.menu() ?? []),
    { label: zh ? '打开 Nyx' : 'Open Nyx', click: () => show() },
    { label: zh ? '动态' : 'Activity', click: () => show('/activity') },
    { type: 'separator' },
    { label: zh ? '退出' : 'Quit', click: () => app.quit() },
  ]))
}

function createMenu() {
  const zh = app.getLocale().startsWith('zh')
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Nyx', submenu: [
      { label: zh ? '重新加载' : 'Reload', accelerator: 'CommandOrControl+R', click: () => { void openNyx() } },
      { type: 'separator' },
      { label: zh ? '关闭窗口' : 'Close the window', accelerator: 'CommandOrControl+W', click: () => win?.close() },
      ...(isMac ? /** @type {Electron.MenuItemConstructorOptions[]} */ ([{ role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }]) : []),
      { label: zh ? '退出' : 'Quit', accelerator: 'CommandOrControl+Q', click: () => app.quit() },
    ] },
    { role: 'editMenu' },
    { label: zh ? '视图' : 'View', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
  ]))
}

if (!app.requestSingleInstanceLock()) {
  // The app runs already. It hears of this start and opens its window.
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => { if (argv.includes('--toggle')) toggle(); else show() })
  app.on('before-quit', () => { isQuitting = true })
  app.on('will-quit', () => { globalShortcut.unregisterAll(); void computer?.close() })
  app.on('web-contents-created', (_event, contents) => guard(contents))
  app.on('activate', () => show())
  void app.whenReady().then(() => {
    setUpSession()
    registerCalls()
    createMenu()
    createTray()
    const window = createWindow()
    registerShortcut()
    const isQuiet = process.argv.includes('--hidden') || (isMac && app.getLoginItemSettings().wasOpenedAtLogin)
    if (!isQuiet) window.once('ready-to-show', () => show())
    void openNyx()
    preparingComputer = openComputer({ settings, zh: app.getLocale().startsWith('zh'), window: () => win, changed: setTrayMenu }).then((opened) => { computer = opened; setTrayMenu() }, () => { console.error('Computer control failed to initialize.') })
  })
}

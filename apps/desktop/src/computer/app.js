/** Lets her use this computer, inside the desktop app: the owner's switch, the key, the frame on the screen and the menu. */

import { randomBytes } from 'node:crypto'
import tls from 'node:tls'
import { dialog, net, powerMonitor, safeStorage } from 'electron'
import { connectComputer, pair } from './computer.js'
import { grantProject, projectOf } from './developer.js'
import { openDriver } from './driver.js'
import { openOverlay } from './overlay.js'

const TRY_AGAIN_MS = 15_000
const LOCKED = 'Your system keeps the key of this computer locked. Unlock the system keyring. Nyx will try again automatically.'
const UNAVAILABLE = process.platform === 'linux'
  ? 'Unlock the system keyring (GNOME Keyring with libsecret or KWallet), then restart Nyx.'
  : 'Unlock or enable the system keyring before connecting this computer. You can still chat.'
const LEGACY = 'An older key is saved without encryption. Unlock or enable the system keyring so Nyx can protect it before reconnecting.'
const SAVE_FAILED = 'Nyx could not save the protected key. Check that the app can write its settings.'
const WRONG_PAIR = 'This key belongs to a different server or computer. Disconnect and pair again.'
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

/** Bind the destination and computer identity inside the system keyring's encrypted record.
 * @param {string} server @param {string} id @param {string} key */
function sealPair(server, id, key) {
  return key ? seal(JSON.stringify({ version: 1, server, id, key })) : undefined
}

/**
 * @param {object} options
 * @param {ReturnType<typeof import('../settings.js').openSettings>} options.settings
 * @param {() => Electron.BrowserWindow | undefined} options.window for the question to the owner
 * @param {() => void} options.changed the menu has to change
 * @param {boolean} [options.zh] system language for native confirmations
 * @param {number} [options.tryAgainMs] how long it waits for a key that the system keeps locked
 */
export async function openComputer({ settings, window, changed, zh = false, tryAgainMs = TRY_AGAIN_MS }) {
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
  let revision = 0
  /** @type {ReturnType<typeof grantProject> | undefined} */
  let project
  /** @type {NodeJS.Timeout | undefined} */
  let expiry
  function revoke() {
    clearTimeout(expiry)
    project?.revoke()
    project = undefined
    changed()
  }
  async function chooseProject() {
    const server = settings.get().server
    const before = revision
    const same = () => !!computer && before === revision && server === settings.get().server && !project
    if (!same()) return
    try {
      const picked = await dialog.showOpenDialog({ title: zh ? '选择 Nyx 项目根目录' : 'Choose the Nyx repository', properties:['openDirectory'] })
      if (!same() || picked.canceled || !picked.filePaths[0]) return
      const repo = projectOf(picked.filePaths[0])
      const { response } = await dialog.showMessageBox({
        type:'question',defaultId:1,cancelId:1,buttons: zh ? ['授权 30 分钟','取消'] : ['Allow for 30 minutes','Cancel'],
        message: zh ? '允许此服务器在本机发起 Nyx 全项目开发任务？' : 'Allow this server to start development tasks across Nyx here?',
        detail: [server,repo.root,repo.base.slice(0,12),'Codex · GPT-6.3 Astra · Medium',zh
          ? '仅授权你信任的服务器和项目。任务使用本机 ChatGPT 额度，Codex 可读取项目内容。独立推进最多调用两次，一起工作调用一次。每次从该提交的副本开始，允许跨模块修改源码与测试。服务器保留补丁和 Android 测试包 24 小时。不会自动合并。在托盘菜单中可随时撤销并停止任务。'
          : 'Only approve a trusted server and project. Codex can read project content and uses your local ChatGPT account. Independent work uses up to two Codex calls, collaboration uses one. Each task starts from this commit. Changes can span source and tests in multiple modules. The server keeps Android test APKs and patches for 24 hours. No automatic merge. Revoke from the tray to stop work.'].join('\\n\\n')
      })
      if (response !== 0 || !same()) return
      project = grantProject(repo)
      expiry = setTimeout(revoke, Math.max(0, project.until-Date.now()))
      changed()
    } catch { dialog.showErrorBox('Nyx Developer', zh ? '请选择包含 packages/agent 和 packages/web 的 Nyx Git 根目录，提交中不能包含密钥、链接或子模块。' : 'Select a Nyx Git root with packages/agent and packages/web and no committed keys, links or submodules.') }
  }

  async function replace(next = { id: '', key: '' }) {
    // Commit before dropping a previous connection, also when a replacement fails.
    settings.set({ computer: next })
    revision++
    clearTimeout(waits)
    waits = undefined
    missing = ''
    const old = computer
    computer = undefined
    revoke()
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
    const opened = sealed ? unseal(key) : key.replace(/^plain:/, '')
    if (!opened) return waitForKey(sealed ? LOCKED : LEGACY)
    let mine = opened
    if (sealed && mine.startsWith('{')) {
      let record
      try { record = JSON.parse(mine) } catch { /* A broken record cannot be a legacy key. */ }
      if (record?.version !== 1 || record.server !== server || record.id !== id || typeof record.key !== 'string' || !record.key) {
        missing = WRONG_PAIR
        return
      }
      mine = record.key
    } else {
      // Legacy records did not bind the key to a server. Protect the pairing before allowing any requests.
      const protectedKey = sealPair(server, id, mine)
      if (!protectedKey) return waitForKey(sealed ? LOCKED : LEGACY)
      try { settings.set({ computer: { id, key: protectedKey } }) } catch { return waitForKey(SAVE_FAILED) }
    }
    computer = connectComputer({
      developer: request => project?.answer(request) ?? Promise.resolve({state:'unknown'}),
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
    changed()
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
      const before = revision
      const question = { type: /** @type {const} */ ('question'), buttons: zh ? ['连接', '取消'] : ['Connect', 'Cancel'], defaultId: 1, cancelId: 1, message: zh ? '将这台电脑连接至 Nyx？' : 'Connect this computer to Nyx?', detail: zh ? `${server}\n\n每次会话都需确认可用应用和时限。移动鼠标即可接管，连续按两次 Esc 可停止会话。` : `${server}\n\nApprove the apps and time limit for each session. Move the mouse to take over or press Escape twice to stop.` }
      const { response } = await (on === undefined ? dialog.showMessageBox(question) : dialog.showMessageBox(on, question))
      if (response !== 0) throw new Error('You said no, so nothing changed.')
      if (before !== revision || settings.get().server !== server) throw new Error('The server changed. Try again.')
      // The six digits are single use. Check both operations after the dialog and before sending them.
      if (!seal(randomBytes(32).toString('hex'))) throw new Error(UNAVAILABLE)
      const { id, key } = await pair(server, code, `computer-${randomBytes(4).toString('hex')}`, (url, options) => net.fetch(url, { ...options, credentials: 'omit' }))
      if (before !== revision || settings.get().server !== server) throw new Error('The server changed. Try again.')
      const protectedKey = sealPair(server, id, key)
      if (!protectedKey || !/^[a-z0-9-]{1,64}$/.test(id)) throw new Error(AFTER_PAIRING)
      try { await replace({ id, key: protectedKey }) } catch { throw new Error(AFTER_PAIRING) }
      start()
    },
    /** @returns {Promise<string>} what the server calls this computer, so that it can forget it too */
    async disconnect() { const { id } = settings.get().computer; await replace(); return id },
    /** What the menu of the app shows while she is at it. @returns {Electron.MenuItemConstructorOptions[]} */
    menu() {
      /** @type {Electron.MenuItemConstructorOptions[]} */
      const actions = process.platform === 'linux' && computer ? [
        project
          ? {label: zh ? '撤销项目授权并停止任务' : 'Revoke project and stop work', click: revoke}
          : {label: zh ? '授权 Nyx 项目…' : 'Allow Nyx project…', click: () => { void chooseProject() }},
        {type:'separator'},
      ] : []
      if (hands === 'none') return actions
      return [
        ...actions,
        { label: hands === 'owner' ? (zh ? '鼠标和键盘由你控制' : 'Mouse and keyboard are yours') : zh ? `Nyx 正在使用 ${apps}` : `Nyx is using ${apps}`, enabled: false },
        ...(hands === 'owner' ? [{ label: zh ? '让 Nyx 继续操作' : 'Resume control', click: () => computer?.desk.giveBack() }] : []),
        { label: zh ? '停止会话' : 'Stop session', click: () => computer?.desk.stop() },
        { type: 'separator' },
      ]
    },
    close: async () => { clearTimeout(waits); clearTimeout(expiry); project?.revoke(); const old = computer; computer = undefined; await old?.close() },
  }
}

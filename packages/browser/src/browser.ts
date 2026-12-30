/**
 * Her browser: a real Chromium that she sees and uses with mouse and keyboard, also inside frames, menus and drawings.
 * Each conversation has a tab of its own in it.
 * @module @nyx-os/browser/browser
 */

import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import type { PersonalVault, SavedCard, SavedProfile, SettingsStore } from '@nyx-os/kernel'
import type { Workspace } from '@nyx-os/workspace'
import { Connection, PageError, type Answer } from './cdp.ts'
import { effectOf, effectOfLink, givesAccess, isOnTheWay, isUnclear, isWayOut, namesPrice, showsPrice, stricter, type Effect } from './effects.ts'
import { heldKeys, isCopying, isLetter, isPasting, isSending, isShortcut, keyIn, pressesOf, signOf } from './keys.ts'
import { LoginBook, LoginError, loginSite, makePassword, type SavedLogin } from './logins.ts'
import { AGAIN, CARD_FIELDS, CHOOSE, CLEAR, DRAW, FIELD, GUARD, KEYBOARD, LOGIN_FIELDS, LOGIN_READY, POINT, PROFILE_FIELDS, READ, SET, SET_LOGIN, SET_VAULT_FIELD, THING, UNDER, UNDRAW, type Keyboard, type Mark, type PageText } from './page-scripts.ts'
import { isTransition, lostDocument, observe } from './transition.ts'
import { stopBrowserProfile, doorSocket, knock, type BrowserAddress } from './wire.ts'
import { fileRoot, profileId } from './door/start.ts'

export interface BrowserOptions {
  readonly address: BrowserAddress
  readonly workspace: () => Workspace
  readonly downloadFolder?: string
  readonly logins: LoginBook
  /** Owner's encrypted payment cards and contact/shipping/identity profiles. */
  readonly personalVault?: PersonalVault
  /** Keeps which chat has which page, so that a restart of Nyx takes none away. Without it that lasts as long as the program. */
  readonly settings?: () => SettingsStore
}

/** A page in the browser, and the conversation that it belongs to. */
interface KeptTab { readonly id: string, readonly owner: string, readonly isCurrent: boolean }
const KEPT = 'browserTabs'

/** A place on the page: the number of something, or a point on the picture. */
export type Target = number | { readonly x: number, readonly y: number }
export interface View { readonly text: string, readonly picture?: { readonly mimeType: string, readonly dataBase64: string } }
/** A step that presses something, writes something or hands something over. */
export interface Step {
  readonly op: string
  readonly target?: Target | undefined
  readonly to?: Target | undefined
  /** What is typed, or the key. */
  readonly text?: string
  readonly isEnter?: boolean
  readonly isYes?: boolean
}
/** What a step does to others, the thing that it presses, whose site that is, and in which tab. */
export interface StepEffect {
  readonly effect: Effect | undefined
  readonly name: string
  readonly host: string
  readonly tab: string
  /** The number of what is pressed. */
  readonly on?: number
  /** What comes of it isn't clear from its words, so that a yes to another one says nothing about it. */
  readonly isUnclear?: boolean
  /** It may give an app or a device access to an account. */
  readonly givesAccess?: boolean
  /** What the page says that it all costs. */
  readonly total?: string
}
/** What the words and the form say, before it is known whose page it is. */
type Judgement = Pick<StepEffect, 'effect' | 'name' | 'isUnclear' | 'givesAccess'>
export interface Frame { readonly mimeType: string, readonly dataBase64: string, readonly url: string, readonly title: string, readonly width: number, readonly height: number, readonly dialog?: Dialog, readonly tab: string }

interface FrameAt { readonly session: string, readonly frameId: string, readonly url: string, readonly parents: readonly string[] }
interface FoundMark extends Mark { readonly frame: FrameAt, readonly host: string }
interface FieldState { readonly isText: boolean, readonly isRich: boolean, readonly disabled: boolean, readonly readOnly: boolean, readonly focused: boolean, readonly isEmpty: boolean, readonly isDate: boolean }
interface Dialog { readonly type: string, readonly message: string }
interface Tab {
  readonly targetId: string
  readonly session: string
  /** The conversation that it belongs to. */
  owner: string
  url: string
  title: string
  isLoading: boolean
  revision: number
  lastScreen?: { readonly digest: string, readonly pending: boolean, readonly isScreen: boolean }
  usedAt: number
  /** What stands on the screen, and everything that has a number on this page. */
  marks: FoundMark[]
  things: Map<number, FoundMark>
  next: number
  /** What has the keyboard, in each page inside this one. The page can hold several, and one of them really has it. */
  keyboard: readonly { readonly on: FoundMark, readonly isHere: boolean }[]
  /** A card is asked for somewhere on it, an amount of money stands there, or somebody began a message. */
  takesCard: boolean
  showsPrice: boolean
  hasDraft: boolean
  /** The line with the sum, as in "Total: $77.00". */
  total: string
  /** A password can be read on it. */
  showsSecret: boolean
  /** A code just entered. Keep it out of the result even when a new document has replaced the form. */
  filledCode?: string
  /** Frames of other sites are pages of their own to the browser: their session, and the one of the page around them. */
  readonly frames: Map<string, { readonly frameId: string, readonly parent: string }>
  dialog: Dialog | undefined
  /** She goes away from this page, so whatever it asks from now on gets a no. */
  isLeaving?: boolean
  chooser: { readonly session: string, readonly node: number, readonly takesMany: boolean, readonly host: string } | undefined
  pointer: { x: number, y: number }
  readonly news: string[]
}

const MOST_TABS = 12
const MOST_TEXT = 6000
const LARGEST_FILE = 100_000_000
// Compare exactly what was shown, including same-URL replacements, without retaining a second copy of the page.
const digestOf = (tab: Tab, text: string): string => createHash('sha256').update(JSON.stringify([tab.url, tab.title, text, tab.marks.map(mark => mark.number)])).digest('hex')
const cut = (text: string, most: number): string => text.length > most ? `${text.slice(0, most - 1)}…` : text
const hostOf = (url: string): string => URL.parse(url)?.host ?? ''
const loginAt = (address: string): string => { const page = URL.parse(address); return page === null ? '' : loginSite(page) }
const changedLogin = () => new LoginError('The sign-in form changed or sends to another site. Please sign in by hand.')
/** Whose a frame is. One without an address of its own was written by the page around it. */
const siteOfFrame = (frame: FrameAt): string => [...frame.parents, frame.url].map(hostOf).findLast(host => host !== '') ?? ''

export class HerBrowser {
  readonly logins: LoginBook
  readonly personalVault: PersonalVault | undefined
  private readonly options: BrowserOptions
  private connection: Connection | undefined
  private opening: Promise<Connection> | undefined
  private readonly tabs = new Map<string, Tab>()
  /** Which tab each conversation looks at. */
  private readonly current = new Map<string, string>()
  private readonly downloads = new Map<string, { readonly name: string, readonly tab: string }>()
  private readonly ending = new Set<{ readonly tab: Tab, readonly end: () => void }>()
  /** One step after the other, because there is one mouse and one keyboard. */
  private queue: Promise<unknown> = Promise.resolve()
  /** Observation state stays in this process, never in the page text or the tool result. */
  private readonly pending = new WeakMap<View, {
    readonly tab: Tab, readonly revision: number, readonly receipt: string, readonly withPicture: boolean, readonly filled: readonly string[]
  }>()
  /** The next free number in each tab, also after a break in the line. */
  private readonly nextNumbers = new Map<string, number>()
  /** Whose hand was last on the clipboard, which all pages share. */
  private copiedBy = ''
  /** The conversations whose page the owner has in hand, or is asked to take. They see the one that they are asked about, or else the first. */
  private readonly inHands: string[] = []
  /** What was last written down about the tabs. */
  private kept: readonly KeptTab[] | undefined
  /** The tabs that have the size of the owner's phone, and its width. */
  private readonly phones = new Map<string, number>()
  private temporary: string | undefined
  /** What the last look said. */
  private isAnswering = false

  constructor(options: BrowserOptions) {
    this.options = options
    this.logins = options.logins
    this.personalVault = options.personalVault
  }

  /** Whether there is a browser, as far as that is known without a look. */
  get isThere(): boolean { return this.connection?.isOpen === true || this.isAnswering }

  /** Look whether there is a browser. Says why not, as a step in it would. */
  async missing(): Promise<string | undefined> {
    if (this.connection?.isOpen === true) return undefined
    const problem = await knock(this.options.address).then(() => undefined, (error: unknown) => error instanceof Error ? error.message : String(error))
    this.isAnswering = problem === undefined
    return problem
  }

  // ── The line, and what the browser tells by itself ──

  private get folder(): string { return this.temporary ??= mkdtempSync(join(tmpdir(), 'nyx-browser-')) }

  private switching = false

  /** A route change cannot overtake an action already using the page. */
  async stopForRouteChange(): Promise<void> {
    if (this.switching || this.inHands.length) throw new PageError('Finish the current browser handoff or network change first.')
    this.switching = true
    try {
      await this.queue
      await this.opening?.catch(() => undefined)
      if (this.inHands.length) throw new PageError('Finish the current browser handoff first.')
      await stopBrowserProfile(this.options.address)
      this.close()
      this.tabs.clear()
      this.current.clear()
      this.keepTabs()
    } finally { this.switching = false }
  }

  private line(): Promise<Connection> {
    if (this.switching) return Promise.reject(new PageError('The browser route is changing.'))
    if (this.connection?.isOpen === true) return Promise.resolve(this.connection)
    this.opening ??= (async () => {
      const kept = new Map(this.readKept().map(tab => [tab.id, tab]))
      this.tabs.clear()
      this.downloads.clear()
      const connection = new Connection((method, params, session) => { this.hear(method, params, session) })
      await connection.open(this.options.address, () => { if (this.connection === connection) this.connection = undefined })
      this.connection = connection
      await connection.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: this.options.address.door === undefined ? this.folder : join(fileRoot(this.options.address.profile), 'out'), eventsEnabled: true }).catch(() => undefined)
      const { targetInfos = [] } = await connection.send('Target.getTargets')
      // After a break in the line, or a restart of Nyx, her pages are still there. After a restart of the browser they are gone.
      for (const info of targetInfos as Answer[]) if (isPage(info)) await this.adopt(info, kept.get(String(info.targetId))?.owner ?? '').catch(() => undefined)
      this.current.clear()
      for (const tab of this.tabs.values()) if (tab.owner !== '' && (kept.get(tab.targetId)?.isCurrent === true || !this.current.has(tab.owner))) this.current.set(tab.owner, tab.targetId)
      this.keepTabs()
      await connection.send('Target.setDiscoverTargets', { discover: true })
      return connection
    })().finally(() => { this.opening = undefined })
    return this.opening
  }

  private get tabsKey(): string {
    return this.options.address.profile ? KEPT + '_' + this.options.address.profile : KEPT
  }

  get handoffs(): readonly string[] { return [...this.inHands] }

  private readKept(): readonly KeptTab[] {
    if (this.kept !== undefined) return this.kept
    const saved = this.options.settings?.().get(this.tabsKey)
    return Array.isArray(saved) ? saved.filter((tab): tab is KeptTab => typeof tab?.id === 'string' && typeof tab.owner === 'string') : []
  }

  /** Write down which chat has which page, when that changed. */
  private keepTabs(): void {
    const now = [...this.tabs.values()].filter(({ owner }) => owner !== '').map(({ targetId: id, owner }): KeptTab => ({ id, owner, isCurrent: this.current.get(owner) === id }))
    if (JSON.stringify(now) === JSON.stringify(this.readKept())) return
    this.kept = now
    this.options.settings?.().set(this.tabsKey, now)
  }

  private send(method: string, params: Answer, session: string, timeoutMs?: number): Promise<Answer> {
    if (this.connection === undefined) return Promise.reject(new PageError('The browser started again. Open the page once more.'))
    return this.connection.send(method, params, session, timeoutMs)
  }

  private async adopt(info: Answer, owner: string): Promise<Tab> {
    const known = this.tabs.get(String(info.targetId))
    if (known !== undefined) return known
    const { sessionId } = await this.send('Target.attachToTarget', { targetId: info.targetId, flatten: true }, '')
    const again = this.tabs.get(String(info.targetId))
    if (again !== undefined) return again
    const tab: Tab = {
      targetId: String(info.targetId), session: String(sessionId), owner, url: String(info.url ?? ''), title: String(info.title ?? ''), isLoading: false, revision: 0, usedAt: Date.now(),
      marks: [], things: new Map(), next: this.nextNumbers.get(String(info.targetId)) ?? 1, keyboard: [], takesCard: false, showsPrice: false, hasDraft: false, total: '', showsSecret: false, frames: new Map(), dialog: undefined, chooser: undefined, pointer: { x: 1, y: 1 }, news: [],
    }
    this.tabs.set(tab.targetId, tab)
    await Promise.all([
      this.send('Page.enable', {}, tab.session),
      this.send('DOM.enable', {}, tab.session),
      this.send('Page.setInterceptFileChooserDialog', { enabled: true }, tab.session),
      this.watchFrames(tab.session),
      // Several chats have pages at once, and only one window can really be in front. A page that thinks it was left closes its menus.
      this.send('Emulation.setFocusEmulationEnabled', { enabled: true }, tab.session).catch(() => undefined),
    ])
    return tab
  }

  private watchFrames(session: string): Promise<Answer> {
    return this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe', exclude: false }, { exclude: true }] }, session)
  }

  private hear(method: string, params: Answer, session: string): void {
    const quietly = (work: Promise<unknown>): void => { work.catch(() => undefined) }
    const info = (params.targetInfo ?? {}) as Answer
    if (method === 'Target.targetCreated' && isPage(info)) {
      const opener = this.tabs.get(String(info.openerId ?? ''))
      // At the start the browser names all that are open, also the ones that she knows.
      if (opener === undefined || this.tabs.has(String(info.targetId))) return
      quietly(this.adopt(info, opener.owner).then((tab) => {
        tell(opener, 'A new tab opened, and you are in it now.')
        tab.news.push(...opener.news.splice(0))
        this.current.set(opener.owner, tab.targetId)
        this.keepTabs()
      }))
      return
    }
    if (method === 'Target.targetInfoChanged') {
      const tab = this.tabs.get(String(info.targetId))
      if (tab !== undefined) { tab.url = String(info.url ?? ''); tab.title = String(info.title ?? '') }
      return
    }
    if (method === 'Target.targetDestroyed' || method === 'Target.targetCrashed') { this.forget(String(params.targetId)); return }
    const tab = [...this.tabs.values()].find(item => item.session === session || item.frames.has(session))
    if (method === 'Target.attachedToTarget' && tab !== undefined && info.type === 'iframe') {
      const child = String(params.sessionId)
      tab.frames.set(child, { frameId: String(info.targetId), parent: session })
      quietly(Promise.all([this.send('Page.enable', {}, child), this.send('DOM.enable', {}, child), this.send('Page.setInterceptFileChooserDialog', { enabled: true }, child), this.watchFrames(child)]))
    } else if (method === 'Target.detachedFromTarget') {
      tab?.frames.delete(String(params.sessionId))
    } else if ((method === 'Page.frameStartedLoading' || method === 'Page.frameStoppedLoading') && tab !== undefined && tab.targetId === params.frameId) {
      tab.isLoading = method === 'Page.frameStartedLoading'
    } else if (method === 'Page.javascriptDialogOpening' && tab !== undefined) {
      let message = 'Message unavailable'
      // Never truncate first. A partial password cannot be recognised later.
      try { message = cut(this.mask(tab, String(params.message ?? '')), 1000) } catch { /* The vault is unavailable. */ }
      const dialog = { type: String(params.type), message }
      // An alert only wants to be read, and leaving a page is what she asked for.
      if (dialog.type === 'alert' || dialog.type === 'beforeunload') {
        if (dialog.type === 'alert') tell(tab, `The page showed a message: "${dialog.message}"`)
        quietly(this.send('Page.handleJavaScriptDialog', { accept: true }, session))
      } else if (tab.isLeaving === true) {
        quietly(this.send('Page.handleJavaScriptDialog', { accept: false }, session))
      } else {
        tab.dialog = dialog
        for (const one of this.ending) if (one.tab === tab) one.end()
      }
    } else if (method === 'Page.javascriptDialogClosed' && tab !== undefined) {
      tab.dialog = undefined
    } else if (method === 'Page.fileChooserOpened' && tab !== undefined) {
      const frame = [...tab.things.values()].find(mark => mark.frame.frameId === params.frameId)
      tab.chooser = { session, node: Number(params.backendNodeId), takesMany: params.mode === 'selectMultiple', host: frame?.host ?? hostOf(tab.url) }
      tell(tab, 'The page asks for a file. Hand it one with `upload`.')
    } else if (method === 'Browser.downloadWillBegin') {
      const from = [...this.tabs.values()].find(item => item.targetId === params.frameId) ?? [...this.tabs.values()].toSorted((a, b) => b.usedAt - a.usedAt)[0]
      if (from !== undefined && /^[\w-]{8,64}$/.test(String(params.guid))) this.downloads.set(String(params.guid), { name: String(params.suggestedFilename ?? 'file'), tab: from.targetId })
    } else if (method === 'Browser.downloadProgress') {
      const download = this.downloads.get(String(params.guid))
      if (download === undefined || params.state === 'inProgress') return
      this.downloads.delete(String(params.guid))
      const from = this.tabs.get(download.tab)
      if (params.state === 'completed') quietly(this.fetchDownload(String(params.guid), download.name).then(path => tell(from, `Downloaded: ${path}`), (error: unknown) => tell(from, `The download of "${download.name}" could not be saved: ${error instanceof Error ? error.message : String(error)}`)))
      else tell(from, `The download of "${download.name}" broke off.`)
    }
  }

  private forget(targetId: string): void {
    this.tabs.delete(targetId)
    this.nextNumbers.delete(targetId)
    this.phones.delete(targetId)
    for (const [owner, current] of this.current) {
      if (current !== targetId) continue
      const left = this.tabsOf(owner).toSorted((a, b) => b.usedAt - a.usedAt)[0]
      if (left === undefined) this.current.delete(owner)
      else this.current.set(owner, left.targetId)
    }
    this.keepTabs()
  }

  // ── Files ──

  private async fetchDownload(id: string, name: string): Promise<string> {
    const { door } = this.options.address
    const content = door === undefined ? await readLocal(join(this.folder, id)) : await fromDoor(door, this.options.address.profile, `/file?id=${id}`)
    const { profile } = this.options.address
    const folder = this.options.downloadFolder ?? (profile === undefined ? 'downloads' : `downloads/${profileId(profile)}`)
    return this.options.workspace().save(folder, name, content)
  }

  private async handOver(name: string, content: Buffer): Promise<string> {
    const { door } = this.options.address
    if (door !== undefined) return (await fromDoor(door, this.options.address.profile, `/file?name=${encodeURIComponent(name)}`, content)).toString('utf8')
    const folder = join(this.folder, randomBytes(6).toString('hex'))
    mkdirSync(folder)
    writeFileSync(join(folder, name), content)
    return join(folder, name)
  }

  // ── Tabs ──

  private tabsOf(owner: string): Tab[] { return [...this.tabs.values()].filter(tab => tab.owner === owner) }

  private tabFor(owner: string): Tab {
    const tab = this.tabs.get(this.current.get(owner) ?? '')
    if (tab === undefined) throw new PageError('You have no page open here. Use `open` with an address.')
    tab.usedAt = Date.now()
    return tab
  }

  private async newTab(owner: string): Promise<Tab> {
    const connection = await this.line()
    // The oldest tab makes room, but never one that somebody works in right now.
    const old = [...this.tabs.values()].toSorted((a, b) => a.usedAt - b.usedAt)
    for (const tab of old.slice(0, Math.max(0, old.length - MOST_TABS + 1))) if (!this.inHands.includes(tab.owner) && (Date.now() - tab.usedAt > 600_000 || tab.owner === owner)) await connection.send('Target.closeTarget', { targetId: tab.targetId }).catch(() => undefined)
    const empty = [...this.tabs.values()].find(tab => tab.owner === '' && /^(?:about:blank|chrome:\/\/new-?tab)/.test(tab.url))
    // In a window of its own: a page behind another one of the same window stands still, and the owner may have that one in hand.
    const tab = empty ?? await this.adopt({ ...(await connection.send('Target.createTarget', { url: 'about:blank', newWindow: true })), url: 'about:blank' }, owner)
    tab.owner = owner
    this.current.set(owner, tab.targetId)
    this.keepTabs()
    if (empty === undefined && this.options.address.door !== undefined) await this.toCorner(tab.targetId)
    await this.toFront(tab)
    return tab
  }

  /** In the container the screen is as large as a window, and a new one would begin a little further in. */
  private async toCorner(targetId: string): Promise<void> {
    try {
      const { windowId } = await this.send('Browser.getWindowForTarget', { targetId }, '')
      await this.send('Browser.setWindowBounds', { windowId, bounds: { left: 0, top: 0 } }, '')
    } catch { /* It works there too. */ }
  }

  /** A page behind another one stands still: it draws nothing, and a press on it waits for ever. */
  private async toFront(tab: Tab): Promise<void> { if (tab.dialog === undefined && (this.inHands.length === 0 || this.inHands.includes(tab.owner))) await this.send('Page.bringToFront', {}, tab.session).catch(() => undefined) }

  private queued<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work)
    this.queue = next.catch(() => undefined)
    return next
  }

  /** Run one step after the steps before it. While the owner has a page in hand, she doesn't touch it, and other chats go on with theirs. `isFree` for a step that a question of the page doesn't hold up. */
  private step<T>(owner: string, work: () => Promise<T>, isFree = false): Promise<T> {
    return this.queued(async () => {
      if (this.inHands.includes(owner)) throw new PageError('The owner is using this page right now. Wait until they are done.')
      await this.line()
      const tab = this.tabs.get(this.current.get(owner) ?? '')
      const dialog = tab?.dialog
      if (tab !== undefined) { tab.revision += 1; await this.toFront(tab) }
      if (dialog !== undefined && !isFree) throw new PageError(`The page waits for an answer to: "${dialog.message}". Use \`answer\` with yes or no first, or go away with \`open\` or \`tabs\`.`)
      return work()
    })
  }

  /** Do something that leads away from a page, whatever it asks: some ask over and over, so that nobody gets out. */
  private async leaving<T>(tab: Tab, work: () => Promise<T>): Promise<T> {
    tab.isLeaving = true
    if (tab.dialog !== undefined) {
      tab.dialog = undefined
      await this.send('Page.handleJavaScriptDialog', { accept: false }, tab.session).catch(() => undefined)
    }
    try { return await work() } finally { tab.isLeaving = false }
  }

  // ── Looking ──

  /** Every frame that this tab consists of, the page itself first. */
  private async framesOf(tab: Tab): Promise<FrameAt[]> {
    const found: FrameAt[] = []
    const visit = async (session: string, parents: readonly string[]): Promise<void> => {
      const { frameTree } = await this.send('Page.getFrameTree', {}, session)
      const add = (tree: Answer, above: readonly string[]): void => {
        const frame: FrameAt = { session, frameId: String(tree.frame.id), url: String(tree.frame.url ?? ''), parents: above }
        found.push(frame)
        for (const child of (tree.childFrames ?? []) as Answer[]) add(child, [...above, frame.url])
      }
      add(frameTree as Answer, parents)
      for (const [child, { frameId, parent }] of tab.frames) {
        if (parent !== session) continue
        const around = found.findLast(frame => frame.session === session)
        // One that is just going away is none any more.
        await visit(child, [...parents, ...(around === undefined ? [] : [around.url])]).catch(() => undefined)
        void frameId
      }
    }
    await visit(tab.session, [])
    return found.slice(0, 40)
  }

  /** Where a frame begins on the picture of the whole page. Undefined when it isn't shown. */
  private async cornerOf(tab: Tab, session: string, frameId: string): Promise<{ readonly x: number, readonly y: number } | undefined> {
    if (frameId === tab.targetId) return { x: 0, y: 0 }
    const outer = tab.frames.get(session)
    const isRoot = outer?.frameId === frameId
    const around = isRoot ? outer.parent : session
    try {
      const { backendNodeId } = await this.send('DOM.getFrameOwner', { frameId }, around)
      const { model } = await this.send('DOM.getBoxModel', { backendNodeId }, around)
      const [x = 0, y = 0] = model.content as number[]
      const root = around === tab.session ? tab.targetId : tab.frames.get(around)?.frameId ?? tab.targetId
      const base = await this.cornerOf(tab, around, root)
      return base === undefined || model.width === 0 || model.height === 0 ? undefined : { x: base.x + x, y: base.y + y }
    } catch {
      return undefined
    }
  }

  /** Run one of our own functions in a frame, where the page's scripts don't see it. */
  private async inFrame(frame: FrameAt, expression: string, isValue = true): Promise<Answer> {
    const { executionContextId } = await this.send('Page.createIsolatedWorld', { frameId: frame.frameId, worldName: 'nyx' }, frame.session)
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, contextId: executionContextId, returnByValue: isValue }, frame.session)
    if (exceptionDetails !== undefined) throw new PageError(`The page could not be read: ${cut(String(exceptionDetails.exception?.description ?? exceptionDetails.text), 300)}`)
    return result as Answer
  }

  private async onElement(session: string, objectId: string, code: string, args: readonly unknown[] = []): Promise<unknown> {
    const { result, exceptionDetails } = await this.send('Runtime.callFunctionOn', { objectId, functionDeclaration: code, arguments: args.map(value => ({ value })), returnByValue: true }, session)
    if (exceptionDetails !== undefined) throw new PageError(cut(String(exceptionDetails.exception?.description ?? exceptionDetails.text), 300))
    return (result as Answer).value
  }

  private async read(tab: Tab, isScreen: boolean): Promise<{ readonly text: string, readonly view: PageText['view'], readonly showsSecret: boolean, readonly busy: boolean, readonly interactive: boolean }> {
    const marks: FoundMark[] = []
    const texts: string[] = []
    const keyboards: { on: FoundMark, isHere: boolean }[] = []
    let [takesCard, hasDraft] = [false, false]
    let view: PageText['view'] = { width: 0, height: 0, top: 0, full: 0 }
    let showsSecret = false
    let busy = false
    let interactive = false
    let sum = ''
    for (const frame of await this.framesOf(tab)) {
      const isMain = frame.frameId === tab.targetId
      const corner = await this.cornerOf(tab, frame.session, frame.frameId)
      const host = siteOfFrame(frame) || hostOf(tab.url)
      const found = (mark: Mark): FoundMark => ({ ...mark, x: mark.x + (corner?.x ?? 0), y: mark.y + (corner?.y ?? 0), frame, host })
      const note = ({ keyboard, next }: { readonly keyboard: Keyboard, readonly next: number }): void => {
        tab.next = next
        takesCard ||= keyboard.takesCard && corner !== undefined
        hasDraft ||= keyboard.hasDraft && corner !== undefined
        if (keyboard.on !== undefined) keyboards.push({ on: found(keyboard.on), isHere: keyboard.isHere })
      }
      // One that nobody sees can still have the keyboard.
      if (corner === undefined || (isScreen && !isMain && (corner.y > view.height || corner.x > view.width))) {
        const answer = await this.inFrame(frame, `${KEYBOARD}(${tab.next})`).catch(() => undefined)
        if (answer !== undefined) note(answer.value as { keyboard: Keyboard, next: number })
        continue
      }
      const answer = await this.inFrame(frame, `${READ}(${JSON.stringify({ isScreen, next: tab.next })})`).catch((error: unknown) => { if (isMain) throw error; return undefined })
      if (answer === undefined) continue
      const page = answer.value as PageText
      if (isMain) { busy = page.busy; view = page.view; tab.url = page.url; tab.title = page.title; if (page.isNew) { tab.things.clear(); tab.showsPrice = false } }
      interactive ||= page.marks.length > 0 && !(isMain && page.waitingForMain)
      showsSecret ||= page.showsSecret
      sum = page.sum || sum
      note(page)
      marks.push(...page.marks.map(found))
      if (isMain) texts.push(page.text)
      else if (page.text !== '') texts.push(`— The page inside${hostOf(frame.url) === '' || hostOf(frame.url) === hostOf(tab.url) ? '' : `, from ${hostOf(frame.url)}`}:\n${page.text}`)
    }
    Object.assign(tab, { marks, takesCard, hasDraft, showsSecret, total: sum, showsPrice: tab.showsPrice || texts.some(showsPrice), keyboard: keyboards.some(({ isHere }) => isHere) ? keyboards.filter(({ isHere }) => isHere) : keyboards })
    for (const mark of [...marks, ...keyboards.map(({ on }) => on)]) tab.things.set(mark.number, mark)
    this.nextNumbers.set(tab.targetId, tab.next)
    return { text: texts.join('\n'), view, showsSecret, busy, interactive }
  }

  private mask(tab: Tab, text: string, filled: readonly string[] = []): string {
    const masked = this.logins.maskPasswords(text, tab.filledCode ? [...filled, tab.filledCode] : filled)
    return this.personalVault === undefined ? masked : this.personalVault.maskCardSecrets(masked, filled)
  }

  private async viewOf(tab: Tab, isScreen: boolean, from = 0, withPicture = false, filled: readonly string[] = [], receipt = ''): Promise<View> {
    // Navigation may replace the first document after an action, before we even get a snapshot.
    const page = await this.read(tab, isScreen).catch((error: unknown) => {
      if (isScreen && lostDocument(error)) return undefined
      throw error
    })
    if (page === undefined) {
      const interrupted = { text: receipt + 'The document changed. Check the current page without repeating the action.' }
      tab.lastScreen = { pending: true, digest: '', isScreen }
      this.pending.set(interrupted, { tab, revision: tab.revision, withPicture, filled, receipt })
      return interrupted
    }
    const { view } = page
    // The page may show a copy after the field is cleared. Inspect the full text before clipping or taking a picture.
    const hide = (words: string): string => {
      const safe = this.mask(tab, words, filled)
      if (safe !== words) tab.showsSecret = true
      return safe
    }
    const text = hide(page.text)
    const tabs = this.tabsOf(tab.owner)
    const most = isScreen ? MOST_TEXT : 9000
    const part = text.slice(from, from + most)
    const pending = isTransition(text, page.busy || tab.isLoading, page.interactive || tab.dialog !== undefined || tab.chooser !== undefined)
    tab.lastScreen = { digest: digestOf(tab, text), pending, isScreen }
    const news = tab.news.splice(0).map(hide)
    const head = [
      `${tabs.length > 1 ? `Tab ${tabs.indexOf(tab) + 1} of ${tabs.length}: ` : ''}"${cut(hide(tab.title), 150)}" ${cut(hide(this.shownAddress(tab.url)), 300)}`,
      ...news,
      ...(isScreen && view.full > view.height + 5 ? [`Screen ${Math.round(view.top / view.height) + 1} of ${Math.ceil(view.full / view.height)}.${view.top + view.height < view.full - 5 ? ' Scroll down for more, or use `read` for the whole page.' : ''}`] : []),
      ...(tab.isLoading ? ['It is still loading.'] : []),
    ]
    const more = text.length > from + most ? `\n[The text goes on. Use \`read\` with from: ${isScreen ? 0 : from + most}.]` : ''
    const picture = withPicture && !pending ? await this.pictureOf(tab, tab.showsSecret) : undefined
    const result = { text: `${receipt}${head.join('\n')}\n\n${part === '' ? 'The page shows no text. It may be drawn as a picture: use `look` with picture: true.' : part}${more}${withPicture && !pending && picture === undefined ? '\n[No picture, because a password can be read on the page.]' : ''}`, ...(picture === undefined ? {} : { picture }) }
    if (isScreen && pending) this.pending.set(result, { tab, revision: tab.revision, withPicture, filled, receipt: receipt + news.map(line => `${line}\n`).join('') })
    return result
  }

  /** Sleep outside the mouse queue. A different tab, new step or owner takeover invalidates this observation. */
  private watch<T>(tab: Tab, revision: number, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.queued(async () => {
      const check = (): void => {
        signal?.throwIfAborted()
        if (this.inHands.includes(tab.owner) || this.tabs.get(tab.targetId) !== tab || this.current.get(tab.owner) !== tab.targetId || tab.revision !== revision) {
          throw new PageError('Control of the page changed. Look again before continuing. Do not repeat the previous action.')
        }
      }
      check()
      const result = await work()
      check()
      return result
    })
  }

  /** Follow only a passive transition. Never call the operation which produced the original receipt again. */
  async follow(view: View, signal?: AbortSignal): Promise<View> {
    const state = this.pending.get(view)
    if (state === undefined) return view
    const { tab, revision, withPicture, filled } = state
    let receipt = state.receipt
    const ready = await observe(until => this.watch(tab, revision, async () => {
      if (tab.dialog !== undefined) return { text: receipt + this.mask(tab, this.asksOf(tab.dialog), filled) }
      if (tab.isLoading) return undefined
      const fresh = await this.viewOf(tab, true, 0, withPicture, filled, receipt)
      const next = this.pending.get(fresh)
      if (next === undefined) return fresh
      receipt = next.receipt
      return undefined
    }, until), signal)
    return ready ?? { text: receipt + 'The page is still in transition. The outcome is unknown. Use `wait` or `look` to check again. Do not repeat the action or request a handoff just for loading.' }
  }

  private async pictureOf(tab: Tab, showsSecret: boolean): Promise<View['picture']> {
    if (showsSecret) return undefined
    const main = (await this.framesOf(tab))[0]
    if (main === undefined) return undefined
    await this.inFrame(main, `${DRAW}(${JSON.stringify(tab.marks.slice(0, 200).map(mark => [mark.number, Math.round(mark.x), Math.round(mark.y)]))})`)
    try {
      const { data } = await this.send('Page.captureScreenshot', { format: 'jpeg', quality: 75, captureBeyondViewport: false }, tab.session, 30_000)
      return { mimeType: 'image/jpeg', dataBase64: String(data) }
    } finally {
      await this.inFrame(main, UNDRAW).catch(() => undefined)
    }
  }

  /** Wait until the page has done what a press asked for. */
  private async settle(tab: Tab, longest = 10_000): Promise<Tab> {
    await pause(250)
    for (const end = Date.now() + longest; Date.now() < end && tab.isLoading && tab.dialog === undefined; await pause(100));
    await pause(250)
    // The press may have opened another tab.
    const now = this.tabFor(tab.owner)
    if (now !== tab) await this.toFront(now)
    return now
  }

  /** Do something with the mouse or the keyboard. A question of the page keeps the browser from answering, and is an end too. */
  private async act(tab: Tab, work: (isOver: () => boolean) => Promise<unknown>): Promise<void> {
    let end = (): void => undefined
    const interrupted = new Promise<void>((done) => { end = done })
    const one = { tab, end }
    this.ending.add(one)
    // Whatever is left of it must not run on after the end.
    const doing = work(() => !this.ending.has(one))
    doing.catch(() => undefined)
    try { await Promise.race([doing, interrupted]) } finally { this.ending.delete(one) }
  }

  /** The page as it is, or what it asks right now. Nothing on it can be read until that is answered. */
  private async show(tab: Tab, withPicture = false): Promise<View> {
    return tab.dialog === undefined ? this.viewOf(tab, true, 0, withPicture) : { text: this.asksOf(tab.dialog) }
  }
  private asksOf(dialog: Dialog): string { return `The page asks: "${dialog.message}". Use \`answer\` with yes or no${dialog.type === 'prompt' ? ', and `text` for what to write there' : ''}.` }

  private async after(tab: Tab, did: string): Promise<View> {
    const now = await this.settle(tab)
    if (now.dialog !== undefined) return { text: `${did}\n${this.asksOf(now.dialog)}` }
    return this.viewOf(now, true, 0, false, [], `${did}\n`)
  }

  // ── Mouse and keyboard ──

  private async elementOf(tab: Tab, number: number): Promise<{ readonly mark: FoundMark, readonly objectId: string }> {
    const mark = tab.things.get(number)
    if (mark === undefined) throw new PageError(tab.things.size === 0 ? 'Look at the page first, then use its numbers.' : `There is no number ${number} on this page. Look again.`)
    const { objectId } = await this.inFrame(mark.frame, THING(number), false).catch(() => ({ objectId: undefined }))
    if (typeof objectId !== 'string') throw new PageError(`The page changed, and number ${number} is gone. Look again.`)
    return { mark, objectId }
  }

  private async pointOf(tab: Tab, target: Target, measurePane = false): Promise<{ readonly x: number, readonly y: number, readonly name: string, readonly height?: number }> {
    if (typeof target !== 'number') return { ...target, name: `the point ${Math.round(target.x)},${Math.round(target.y)}` }
    const { mark, objectId } = await this.elementOf(tab, target)
    const measure = async () => {
      const point = await this.onElement(mark.frame.session, objectId, POINT, [measurePane]) as { x?: number, y?: number, height?: number, over?: string, isGone?: boolean }
      if (point.isGone === true) throw new PageError(`The page changed, and number ${target} is gone. Look again.`)
      return point
    }
    // Scrolling can trigger layout or move a frame. Re-measure the same element, never repeat a press.
    let point = await measure()
    for (let i = 0; i < 3; i += 1) {
      await pause(80)
      const previous = point
      point = await measure()
      if (point.x === previous.x && point.y === previous.y) break
    }
    if (point.x === undefined || point.y === undefined) throw new PageError(`Something lies over "${mark.name}"${point.over === undefined || point.over === '' ? '' : `: "${point.over}"`}. Close that first, or press at a point with x and y.`)
    const corner = await this.cornerOf(tab, mark.frame.session, mark.frame.frameId)
    if (corner === undefined) throw new PageError(`Number ${target} isn't shown any more. Look again.`)
    return { x: corner.x + point.x, y: corner.y + point.y, ...(point.height === undefined ? {} : { height: point.height }), name: `the ${mark.what} "${mark.name}"` }
  }

  private async mouse(tab: Tab, type: string, at: { readonly x: number, readonly y: number }, more: Answer = {}): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, ...more }, tab.session)
    tab.pointer = { x: at.x, y: at.y }
  }

  /** Move there as a hand would, because menus open along the way. */
  private async glide(tab: Tab, to: { readonly x: number, readonly y: number }, buttons = 0, steps = 6): Promise<void> {
    const from = tab.pointer
    const extra = { buttons, ...(buttons === 1 ? { button: 'left' } : {}) }
    for (let i = 1; i <= steps; i += 1) await this.mouse(tab, 'mouseMoved', { x: from.x + (to.x - from.x) * i / steps, y: from.y + (to.y - from.y) * i / steps }, extra)
  }

  private async press(tab: Tab, at: { readonly x: number, readonly y: number }, button: 'left' | 'right' = 'left', count = 1, modifiers = 0, check?: () => Promise<void>): Promise<void> {
    await this.glide(tab, at)
    const buttons = button === 'left' ? 1 : 2
    for (let i = 1; i <= count; i += 1) {
      // The first press may bring something else under the mouse, and so may the way there.
      await check?.()
      await this.mouse(tab, 'mousePressed', at, { button, buttons, clickCount: i, modifiers })
      await this.mouse(tab, 'mouseReleased', at, { button, buttons: 0, clickCount: i, modifiers })
    }
  }

  private async keys(tab: Tab, combination: string): Promise<void> {
    for (const event of pressesOf(combination)) await this.send('Input.dispatchKeyEvent', { ...event, nativeVirtualKeyCode: event.windowsVirtualKeyCode }, tab.session)
  }

  /** A new line in a text sends nothing: only Enter as a key of its own does. */
  private async typeText(tab: Tab, text: string, isRich = false, isOver = (): boolean => false, check?: () => Promise<void>): Promise<void> {
    // Key by key, as many pages expect it. A long text goes in as if it was pasted.
    if (text.length > 400) {
      await check?.()
      if (!isOver()) await this.send('Input.insertText', { text }, tab.session)
      return
    }
    for (const sign of text.replace(/\r\n?/g, '\n')) {
      if (isOver()) return
      await check?.()
      if (isOver()) return
      if (sign === '\n' && isRich) await this.keys(tab, 'Shift+Enter')
      else if (/^[\x20-\x7e]$/.test(sign)) await this.keys(tab, sign === ' ' ? 'Space' : sign)
      else await this.send('Input.insertText', { text: sign }, tab.session)
    }
  }

  // ── What she can do ──

  open(owner: string, address: string, isNew = false): Promise<View> {
    return this.step(owner, async () => {
      const url = addressIn(address)
      if (url === undefined || !/^https?:$/.test(url.protocol)) throw new PageError('Only web addresses can be opened: http:// or https://.')
      const tab = isNew || this.current.get(owner) === undefined ? await this.newTab(owner) : this.tabFor(owner)
      Object.assign(tab, { marks: [], keyboard: [], takesCard: false, showsPrice: false, hasDraft: false, total: '', showsSecret: false })
      tab.things.clear()
      const { errorText } = await this.leaving(tab, () => this.send('Page.navigate', { url: url.href }, tab.session, 45_000))
      if (typeof errorText === 'string' && errorText !== '' && errorText !== 'net::ERR_ABORTED') throw new PageError(whyNot(errorText, url.host))
      return this.after(tab, errorText === 'net::ERR_ABORTED' ? 'The address gave a file, and no page.' : `Opened ${url.host}.`)
    }, true)
  }

  look(owner: string, withPicture: boolean): Promise<View> { return this.step(owner, async () => this.show(await this.settleShortly(this.tabFor(owner)), withPicture), true) }
  readAll(owner: string, from: number): Promise<View> { return this.step(owner, async () => this.viewOf(await this.settleShortly(this.tabFor(owner)), false, Math.max(0, from))) }
  private async settleShortly(tab: Tab): Promise<Tab> { for (const end = Date.now() + 5000; Date.now() < end && tab.isLoading && tab.dialog === undefined; await pause(100)); return tab }

  /**
   * Look right before a step whether it still does what was asked about. The owner may have thought about it for a while,
   * and a page can put other words on the same button, or something else under the same point.
   */
  private async isStill(tab: Tab, step: Step, asked: StepEffect = this.effectOfStep(tab.owner, step), at?: { readonly x: number, readonly y: number }): Promise<void> {
    this.mustBe(tab, asked)
    if (typeof step.target === 'number') {
      const { mark, objectId } = await this.elementOf(tab, step.target)
      const corner = at === undefined ? undefined : await this.cornerOf(tab, mark.frame.session, mark.frame.frameId)
      const now = await this.onElement(mark.frame.session, objectId, AGAIN, at === undefined || corner === undefined ? [] : [at.x - corner.x, at.y - corner.y]) as Mark & { readonly isUnder: boolean } | undefined
      if (now === undefined) throw new PageError(`The page changed, and number ${step.target} is gone. Look again.`)
      if (!now.isUnder) throw new PageError('The page moved, and something else lies there now. Look again.')
      // Where it lies is no matter here, and the page may have moved since.
      tab.things.set(step.target, { ...mark, ...now, x: mark.x, y: mark.y })
      // The sum may have changed while the owner thought about it.
      if (asked.effect === 'money' && tab.dialog === undefined) await this.read(tab, true)
    } else if (tab.dialog === undefined) {
      await this.read(tab, true)
    }
    this.compare(asked, this.effectOfStep(tab.owner, step))
    for (const place of [step.target, step.op === 'drag' ? step.to : undefined]) if (/^(?:click|drag|type)$/.test(step.op) && typeof place === 'object') await this.lookUnder(tab, place, asked)
  }

  /** At a point where nothing has a number, only the words right there tell what a press does. */
  private async lookUnder(tab: Tab, at: { readonly x: number, readonly y: number }, asked: StepEffect): Promise<void> {
    // Hit-test the outer document first. A child frame may be hidden by a sibling or a parent overlay.
    const main = (await this.framesOf(tab))[0]
    const found = main && await this.inFrame(main, `${UNDER}(${at.x}, ${at.y})`).catch(() => undefined)
    const under = found?.value as { readonly words: string, readonly isFrame?: boolean, readonly isDrawn?: boolean } | null | undefined
    if (!under || typeof under.words !== 'string') throw new PageError('This point cannot be checked. Look again or hand over.')
    if (under?.isFrame) throw new PageError('This point is in an embedded page. Choose a numbered control or hand over.')
    const { effect } = judgeWords(tab, under?.words ?? '')
    const isGuess = under?.isDrawn === true && (tab.showsPrice || tab.takesCard || tab.hasDraft)
    if (stricter(asked.effect, isGuess ? 'messages' : effect) === asked.effect) return
    throw new PageError(isGuess ? 'There is only a picture at this point, and the page is about money or a message. Say in `effect` what this press does: pays, or sends. Then the owner is asked.' : `At this point stands "${under?.words ?? ''}". Say in \`effect\` what this press does: ${effect === 'money' ? 'pays' : effect === 'accounts' ? 'account' : 'sends'}. Then the owner is asked.`)
  }

  private mustBe(tab: Tab, asked: StepEffect): void {
    if (asked.tab !== '' && (asked.tab !== tab.targetId || asked.tab !== this.current.get(tab.owner))) throw new PageError('Another page came up in the meantime. Look again.')
  }

  private compare(asked: StepEffect, now: StepEffect): void {
    if (asked.tab !== now.tab) throw new PageError('Another page came up in the meantime. Look again.')
    if (asked.host !== now.host) throw new PageError(`The page changed: this would go to ${now.host || 'another page'} now. Look again.`)
    if (now.givesAccess === true && asked.givesAccess !== true) throw new PageError('The page changed: this may give somebody access to an account now. Look again.')
    if (asked.effect === 'money' && amountsIn(asked.total ?? '') !== amountsIn(now.total ?? '')) throw new PageError(`The page changed: it says "${now.total ?? 'no sum'}" now. Look again.`)
    if (stricter(asked.effect, now.effect) !== asked.effect || ((asked.effect ?? now.effect) !== undefined && (!isSameName(asked.name, now.name) || asked.on !== now.on))) throw new PageError(`The page changed: this would press ${now.name} now. Look again.`)
  }

  click(owner: string, target: Target, how: { readonly button?: 'left' | 'right', readonly count?: number, readonly held?: readonly string[] } = {}, asked?: StepEffect): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      const step: Step = { op: 'click', target }
      const before = asked ?? this.effectOfStep(owner, step)
      this.mustBe(tab, before)
      const at = await this.pointOf(tab, target)
      await this.act(tab, () => this.press(tab, at, how.button, how.count, heldKeys(how.held ?? []), () => this.isStill(tab, step, before, at)))
      // A button of a page can copy something too, and then it says so.
      if (/cop(?:y|ied)|kopie|copi[ae]r|复制|複製|sao chép/i.test(this.lastSeen(owner, target)?.name ?? '')) this.copiedBy = owner
      return this.after(tab, `Pressed ${at.name}.`)
    })
  }

  hover(owner: string, target: Target): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      const at = await this.pointOf(tab, target)
      await this.glide(tab, at)
      return this.after(tab, `The mouse is over ${at.name}.`)
    })
  }

  drag(owner: string, from: Target, to: Target, asked?: StepEffect): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      const before = asked ?? this.effectOfStep(owner, { op: 'drag', target: from, to })
      this.mustBe(tab, before)
      const start = await this.pointOf(tab, from)
      await this.glide(tab, start)
      await this.isStill(tab, { op: 'drag', target: from, to }, before, start)
      await this.mouse(tab, 'mousePressed', start, { button: 'left', buttons: 1, clickCount: 1 })
      // Both ends may not fit on the screen together, so the second one is looked up while the button is held.
      const end = await this.pointOf(tab, to)
      await this.glide(tab, end, 1, 15)
      await this.act(tab, () => this.mouse(tab, 'mouseReleased', end, { button: 'left', buttons: 0, clickCount: 1 }))
      return this.after(tab, `Dragged ${start.name} to ${end.name}.`)
    })
  }

  type(owner: string, text: string, how: { readonly into?: Target, readonly isAdded?: boolean, readonly withEnter?: boolean } = {}, asked?: StepEffect): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      const step: Step = { op: 'type', text, target: how.into, isEnter: how.withEnter === true }
      const before = asked ?? this.effectOfStep(owner, step)
      this.mustBe(tab, before)
      if (how.into === undefined) await this.isStill(tab, step, before)
      let [name, isRich] = ['what has the cursor', false]
      let submit = step
      let check: (() => Promise<void>) | undefined
      if (how.into !== undefined) {
        const found = typeof how.into === 'number' ? await this.elementOf(tab, how.into) : undefined
        let field = found === undefined ? undefined : await this.onElement(found.mark.frame.session, found.objectId, FIELD) as FieldState
        const opensSearch = field?.readOnly === true && field.isText && !field.isDate && found?.mark.isSearch === true && found.mark.what === 'field'
        if (field?.disabled === true || (field?.readOnly === true && !opensSearch)) throw new PageError(`"${found?.mark.name ?? ''}" cannot be edited right now.`)
        if (field?.isDate === true && found !== undefined) {
          const value = await this.onElement(found.mark.frame.session, found.objectId, SET, [text])
          return this.after(tab, value === '' ? `"${found.mark.name}" didn't take "${text}". Write a date as 2026-12-31, and a time as 18:30.` : `Set "${found.mark.name}" to ${String(value)}.`)
        }
        // On a button, a space would press it.
        const thing = this.lastSeen(owner, how.into)
        if (field?.isText === false || (thing !== undefined && !isField(thing))) throw new PageError(`"${thing?.name ?? found?.mark.name ?? ''}" is no field for text.`)
        const at = await this.pointOf(tab, how.into)
        name = at.name
        await this.press(tab, at, 'left', 1, 0, () => this.isStill(tab, step, before, at))
        // The page may have put the keyboard somewhere else in that moment.
        await this.read(tab, true)
        const strays = tab.keyboard.filter(({ on }) => !isField(on) || on.host !== before.host)
        if (tab.keyboard.length > 0 && strays.length === tab.keyboard.length) throw new PageError(`The page took the cursor away to ${strays[0]?.on.what ?? ''} "${strays[0]?.on.name ?? ''}". Look again.`)
        const { effect } = this.effectOfStep(owner, { ...step, target: undefined })
        if (tab.keyboard.length > 0 && stricter(before.effect, effect) !== before.effect) throw new PageError('The page put the cursor into another field. Look again.')
        // Some shops use a read-only search launcher. Only follow it to a visible search
        // field in the same frame, and pin that destination before sending any input.
        let destination = found
        if (opensSearch && found !== undefined) {
          const active = tab.keyboard.find(item => item.isHere)?.on
          if (active?.isSearch !== true || active.what !== 'field' || active.isSecret === true || active.frame.frameId !== found.mark.frame.frameId || !tab.marks.some(item => item.number === active.number)) {
            throw new PageError('The search box did not receive the cursor. Look again.')
          }
          submit = { ...step, target: active.number }
          this.compare(before, this.effectOfStep(owner, submit))
          destination = await this.elementOf(tab, active.number)
          field = await this.onElement(destination.mark.frame.session, destination.objectId, FIELD) as FieldState
        }
        isRich = field?.isRich === true
        // A same-origin field can steal focus on click or in response to a single character.
        if (destination !== undefined) {
          const { mark, objectId } = destination
          check = async () => {
            const now = await this.onElement(mark.frame.session, objectId, FIELD) as FieldState
            if (!now.focused || !now.isText || now.disabled || now.readOnly) throw new PageError('The page moved the cursor or locked the selected field. Look again before typing.')
          }
        }
        if (how.isAdded !== true && field?.isEmpty !== true) {
          await check?.()
          await this.keys(tab, 'Control+A')
          if (text === '') { await check?.(); await this.keys(tab, 'Delete') }
        }
      }
      await this.act(tab, async (isOver) => {
        await this.typeText(tab, text, isRich, isOver, check)
        if (how.withEnter === true && !isOver()) {
          // The input handler can change the submit action while the cursor stays in this field.
          await this.isStill(tab, submit, before)
          if (isOver()) return
          await check?.()
          if (!isOver()) await this.keys(tab, 'Enter')
        }
      })
      return this.after(tab, `Typed into ${name}${how.withEnter === true ? ' and pressed Enter' : ''}.`)
    })
  }

  /** Press a key where the keyboard is, or in something with a number. */
  key(owner: string, combination: string, times = 1, target?: number, asked?: StepEffect): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      const before = asked ?? this.effectOfStep(owner, { op: 'key', text: combination, target })
      this.mustBe(tab, before)
      if (target !== undefined) {
        const { mark, objectId } = await this.elementOf(tab, target)
        await this.send('DOM.focus', { objectId }, mark.frame.session).catch(() => { throw new PageError(`"${mark.name}" takes no keys. Press it first.`) })
      }
      const check = (): Promise<void> => this.isStill(tab, { op: 'key', text: combination }, before)
      await check()
      if (isPasting(combination) && this.copiedBy !== owner) throw new PageError('Nothing that you copied in this chat is there any more. Copy it once more.')
      if (isCopying(combination) && (tab.showsSecret || tab.keyboard.some(({ on }) => on.isSecret === true))) throw new PageError('A password stands there, so nothing is copied from it.')
      if (isCopying(combination)) this.copiedBy = owner
      await this.act(tab, async (isOver) => { for (let i = 0; i < Math.max(1, Math.min(50, times)) && !isOver(); i += 1) { if (i > 0 && /^(?:enter|space)$/.test(keyIn(combination))) await check(); await this.keys(tab, combination) } })
      return this.after(tab, `Pressed ${combination}${times > 1 ? ` ${times} times` : ''}.`)
    })
  }

  /** A number of screens, down or up, at the mouse or over something that scrolls by itself. */
  scroll(owner: string, screens: number, at?: Target): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      const { cssLayoutViewport: port = {} } = await this.send('Page.getLayoutMetrics', {}, tab.session)
      const [width, height] = [Number(port.clientWidth) || 1280, Number(port.clientHeight) || 800]
      const point = at === undefined ? { x: width / 2, y: height / 2, height } : await this.pointOf(tab, at, true)
      await this.mouse(tab, 'mouseMoved', point)
      await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: 0, deltaY: Math.max(-50, Math.min(50, screens)) * Math.min(height, point.height ?? height) * 0.85 }, tab.session)
      await pause(350)
      return this.viewOf(tab, true)
    })
  }

  choose(owner: string, number: number, wanted: readonly string[], asked?: StepEffect): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      await this.isStill(tab, { op: 'choose', target: number }, asked)
      const { mark, objectId } = await this.elementOf(tab, number)
      const answer = await this.onElement(mark.frame.session, objectId, CHOOSE, [wanted]) as { isNone?: boolean, missing?: string, options?: string[], chosen?: string[] }
      if (answer.isNone === true) throw new PageError(`"${mark.name}" isn't a plain list. Press it, look, and press the choice.`)
      if (answer.missing !== undefined) throw new PageError(`"${mark.name}" has no choice "${answer.missing}". It has: ${answer.options?.join(' | ') ?? ''}`)
      return this.after(tab, `Set "${mark.name}" to "${answer.chosen?.join('", "') ?? ''}".`)
    })
  }

  upload(owner: string, paths: readonly string[], number?: number, asked?: StepEffect): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      const step: Step = { op: 'upload', target: number }
      const before = asked ?? this.effectOfStep(owner, step)
      await this.isStill(tab, step, before)
      if (paths.length === 0 || paths.length > 20) throw new PageError('Name one to twenty files of your workspace.')
      const files: string[] = []
      for (const path of paths) { const { name, content } = await this.options.workspace().take(path, LARGEST_FILE); files.push(await this.handOver(name, content)) }
      let where: { readonly session: string, readonly params: Answer } | undefined
      if (number !== undefined) {
        const { mark, objectId } = await this.elementOf(tab, number)
        if (mark.what === 'file field') where = { session: mark.frame.session, params: { objectId } }
        else { tab.chooser = undefined; const at = await this.pointOf(tab, number); await this.act(tab, () => this.press(tab, at, 'left', 1, 0, () => this.isStill(tab, step, before, at))); for (let i = 0; i < 30 && tab.chooser === undefined; i += 1) await pause(100) }
      }
      const { chooser } = tab
      where ??= chooser === undefined ? undefined : { session: chooser.session, params: { backendNodeId: chooser.node } }
      if (where === undefined) throw new PageError('The page asks for no file. Give the number of its file field, or of the button that asks for one.')
      if (chooser?.takesMany === false && files.length > 1) throw new PageError('The page takes one file at a time here.')
      await this.send('DOM.setFileInputFiles', { files, ...where.params }, where.session)
      tab.chooser = undefined
      tab.news.length = 0
      return this.after(tab, `Handed over ${paths.join(', ')}.`)
    })
  }

  tab(owner: string, what: 'list' | 'go' | 'close', number = 0): Promise<View> {
    return this.step(owner, async () => {
      const tabs = this.tabsOf(owner)
      const tab = tabs[number - 1] ?? (what === 'close' && number === 0 ? this.tabFor(owner) : undefined)
      if (what === 'list' || tab === undefined) return { text: tabs.length === 0 ? 'No page is open.' : tabs.map((item, i) => `${i + 1}. "${cut(this.mask(item, item.title), 100)}" ${cut(this.mask(item, this.shownAddress(item.url)), 200)}${item.targetId === this.current.get(owner) ? ' (you are here)' : ''}`).join('\n') }
      if (what === 'go') { this.current.set(owner, tab.targetId); this.keepTabs(); await this.toFront(tab); return this.show(this.tabFor(owner)) }
      await this.leaving(tab, () => this.send('Target.closeTarget', { targetId: tab.targetId }, ''))
      this.forget(tab.targetId)
      if (this.tabsOf(owner).length === 0) return { text: 'Closed. No page is open any more.' }
      await this.toFront(this.tabFor(owner))
      return this.show(this.tabFor(owner))
    }, true)
  }

  go(owner: string, where: 'back' | 'forward' | 'reload'): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      if (where === 'reload') { await this.send('Page.reload', {}, tab.session); return this.after(tab, 'Loaded the page again.') }
      const { currentIndex, entries } = await this.send('Page.getNavigationHistory', {}, tab.session)
      const entry = (entries as Answer[])[Number(currentIndex) + (where === 'back' ? -1 : 1)]
      if (entry === undefined) throw new PageError(`There is no page to go ${where} to.`)
      await this.send('Page.navigateToHistoryEntry', { entryId: entry.id }, tab.session)
      return this.after(tab, `Went ${where}.`)
    })
  }

  async wait(owner: string, seconds: number, text?: string, signal?: AbortSignal): Promise<View> {
    const { tab, revision } = await this.step(owner, async () => {
      signal?.throwIfAborted()
      const tab = this.tabFor(owner)
      return { tab, revision: tab.revision }
    })
    const budget = Math.max(1, Math.min(60, seconds)) * 1000
    const wanted = text?.toLowerCase()
    const found = await observe(until => this.watch(tab, revision, async () => {
      if (tab.dialog !== undefined || tab.chooser !== undefined) return false
      if (wanted !== undefined && !tab.isLoading && this.mask(tab, (await this.read(tab, false)).text).toLowerCase().includes(wanted)) return true
      return undefined
    }, until), signal, budget)
    return this.watch(tab, revision, async () => {
      const view = await this.show(tab)
      return text === undefined || found === false ? view : { ...view, text: `${found ? `"${text}" is there.` : `"${text}" didn't come.`}\n${view.text}` }
    }, signal)
  }

  answer(owner: string, isYes: boolean, text?: string, asked?: StepEffect): Promise<View> {
    const answer = async (): Promise<View> => {
      const tab = this.tabFor(owner)
      if (tab.dialog === undefined) throw new PageError('The page asks nothing.')
      if (asked !== undefined) this.compare(asked, this.effectOfStep(owner, { op: 'answer', isYes }))
      tab.dialog = undefined
      await this.send('Page.handleJavaScriptDialog', { accept: isYes, ...(text === undefined ? {} : { promptText: text }) }, tab.session)
      return this.after(tab, `Answered ${isYes ? 'yes' : 'no'}.`)
    }
    return this.step(owner, answer, true)
  }

  // ── Logins ──

  /** What a sign-in here would use, without anything secret. For the question to the owner. */
  loginFor(owner: string, id?: string): { readonly host: string, readonly login: SavedLogin | undefined, readonly isKnownPage: boolean } {
    const tab = this.tabs.get(this.current.get(owner) ?? '')
    const host = loginAt(tab?.url ?? '')
    const all = this.logins.list()
    const login = id === undefined ? all.find(item => this.logins.isFor(item, host)) : all.find(item => item.id === id)
    return { host, login, isKnownPage: login !== undefined && this.logins.isFor(login, host) }
  }

  /**
   * Fill a saved login into the page. It goes only into fields of a page of its own site, with nothing of another site
   * around them, and she never sees it.
   */
  signIn(owner: string, id?: string, asked?: StepEffect): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      if (asked !== undefined) this.compare(asked, { ...asked, host: hostOf(tab.url), tab: tab.targetId })
      const { host, login } = this.loginFor(owner, id)
      if (login === undefined) throw new LoginError(`There is no saved login for ${host}. The owner can add one in the app under Settings, Website sign-ins. Or hand the page over to them with \`hand_over\`.`)
      const { frame, fields } = await this.loginFrame(tab, false, url => this.logins.isFor(login, url))
      const origin = new URL(fields.page).origin
      const { password, code } = this.logins.secrets(login.id)
      const filled: string[] = []
      const values: [string, string, boolean][] = []
      const row = fields.codes > 3 ? [...code ?? ''] : code === undefined ? [] : [code]
      if (fields.hasUser && login.user !== '') values.push(['user', login.user, false])
      if (fields.passwords > 0 && password !== '') values.push(['password[0]', password, true])
      if (fields.codes > 0) row.slice(0, fields.codes).forEach((signs, i) => { values.push([`code[${i}]`, signs, true]) })
      if (fields.codes > 0 && code === undefined && values.length === 0) throw new LoginError('The page asks for a code, and there is no authenticator key saved for this login. A code by mail you may find in the mailbox. Otherwise hand the page over to the owner with `hand_over`.')
      if (values.length === 0) throw new LoginError('There is no field for a user name or a password on this page. Go to the page where one signs in.')
      const secrets: string[] = []
      let now: Tab
      try {
        for (const [name, value, isSecret] of values) {
          const { objectId } = await this.inFrame(frame, `globalThis.__nyxLogin?.${name}`, false)
          if (typeof objectId !== 'string') throw changedLogin()
          const kind = name === 'user' ? 'user' : name.startsWith('code') ? 'code' : 'password'
          if (isSecret) secrets.push(objectId)
          if (kind === 'code' && code) tab.filledCode = code
          if (await this.onElement(frame.session, objectId, SET_LOGIN, [value, origin, kind, kind === 'code' ? code : '']) !== true) throw changedLogin()
          await this.send('DOM.focus', { objectId }, frame.session)
          const what = kind === 'user' ? 'the user name' : kind === 'code' ? 'the code' : 'the password'
          if (!filled.includes(what)) filled.push(what)
        }
        if ((await this.inFrame(frame, `${LOGIN_READY}(${JSON.stringify(origin)})`)).value !== true) throw changedLogin()
        await this.act(tab, () => this.keys(tab, 'Enter'))
        now = await this.settle(tab)
        await pause(1500)
      } finally {
        for (const objectId of secrets) await this.onElement(frame.session, objectId, CLEAR).catch(() => undefined)
      }
      // They are signed in there now, and what the pages show may be meant for them alone.
      if (login.isHers !== true) this.noteUse(now)
      // The owner may have removed or changed the saved login while the server answered.
      const receipt = `Filled in ${filled.join(' and ')} for ${login.site} and pressed Enter. Check the outcome before continuing. Use \`sign_in\` again only for a new sign-in step, such as a code.\n`
      return this.viewOf(now, true, 0, false, [password, code ?? ''], receipt)
    })
  }

  /** Make a password for a new account, save it, and fill it in. She never sees it. */
  newLogin(owner: string, user: string, asked?: StepEffect): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      if (asked !== undefined) this.compare(asked, { ...asked, host: hostOf(tab.url), tab: tab.targetId })
      const page = new URL(tab.url)
      if (page.protocol !== 'https:' && !(page.protocol === 'http:' && page.hostname === 'localhost')) throw new LoginError('This page needs https before a password can go there.')
      const site = loginSite(page)
      const { frame, fields } = await this.loginFrame(tab, true, url => URL.parse(url)?.origin === page.origin)
      if (fields.passwords === 0) throw new LoginError('There is no field for a password on this page yet. Go to the page where a new account gets one.')
      const old = this.logins.list().find(login => this.logins.isFor({ ...login, alsoAt: [] }, site) && login.user === user)
      if (old !== undefined && old.isHers !== true) throw new LoginError(`The owner saved a login for ${user} at ${site} already. A new password would take its place, so use \`sign_in\`, or another name for the new account.`)
      const password = makePassword()
      let login: SavedLogin
      const secrets: string[] = []
      try {
        for (let i = 0; i < Math.min(3, fields.passwords); i += 1) {
          const { objectId } = await this.inFrame(frame, `globalThis.__nyxLogin?.password[${i}]`, false)
          if (typeof objectId !== 'string') throw changedLogin()
          secrets.push(objectId)
          if (await this.onElement(frame.session, objectId, SET_LOGIN, [password, page.origin, 'password', '']) !== true) throw changedLogin()
        }
        if ((await this.inFrame(frame, `${LOGIN_READY}(${JSON.stringify(page.origin)})`)).value !== true) throw changedLogin()
        login = this.logins.save({ ...(old === undefined ? {} : { id: old.id }), site, user, password, isHers: true })
      } catch (error) {
        for (const objectId of secrets) await this.onElement(frame.session, objectId, CLEAR).catch(() => undefined)
        throw error
      }
      return this.viewOf(tab, true, 0, false, [password], `Made a password for ${user} at ${site}, saved it for later sign-ins (login ${login.id}), and filled it in. Nothing is sent yet: fill in the rest and press the button.\n`)
    })
  }

  // ── Personal Vault Autofill (Cards & Profiles) ──

  /** Which saved card would be used on the current page, without exposing PAN or CVC. */
  cardFor(owner: string, query?: string): { readonly host: string, readonly card: SavedCard | undefined } {
    const tab = this.tabs.get(this.current.get(owner) ?? '')
    return { host: loginAt(tab?.url ?? ''), card: this.personalVault?.findCard(query) }
  }

  /** Which saved contact/shipping profile would be used on the current page. */
  profileFor(owner: string, query?: string): { readonly host: string, readonly profile: SavedProfile | undefined } {
    const tab = this.tabs.get(this.current.get(owner) ?? '')
    return { host: loginAt(tab?.url ?? ''), profile: this.personalVault?.findProfile(query) }
  }

  /**
   * Blind-fill a saved payment card into visible card fields (including HTTPS cross-origin payment iframes
   * such as Stripe Elements or Shopify). Never exposes the full card number or CVC to the model and never auto-submits.
   */
  fillCard(owner: string, query?: string, asked?: StepEffect): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      if (asked !== undefined) this.compare(asked, { ...asked, host: hostOf(tab.url), tab: tab.targetId })
      const page = URL.parse(tab.url)
      const isSecure = (u: URL | null): boolean => u !== null && (u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))
      if (!isSecure(page)) throw new LoginError('Payment card autofill requires an HTTPS page.')
      const card = this.personalVault?.findCard(query)
      if (card === undefined) throw new LoginError('No matching saved card found. The owner can add cards under Settings, Cards and profiles.')
      const secrets = this.personalVault?.cardSecrets(card.id) ?? { number: '', cvc: '' }
      if (secrets.number === '') throw new LoginError(`Saved card "${card.label}" is missing its encrypted card number.`)

      type FieldMeta = { tag: string, maxLength: number, placeholder: string }
      const filledFields: string[] = []
      const labelMap: Readonly<Record<string, string>> = {
        number: 'card number', cvc: 'security code', exp: 'expiry', expMonth: 'expiry month',
        expYear: 'expiry year', holder: 'cardholder name', zip: 'billing postal code',
      }
      const alreadyFilled = new Set<string>()
      for (const frame of await this.framesOf(tab)) {
        const frameUrl = URL.parse(frame.url)
        if (frame.url !== '' && !frame.url.startsWith('about:') && !isSecure(frameUrl)) continue
        const found = await this.inFrame(frame, CARD_FIELDS).catch(() => undefined)
        const result = found?.value as { page: string, keys: string[], meta: Record<string, FieldMeta> } | undefined
        if (!result || result.keys.length === 0) continue

        for (const key of result.keys) {
          if (alreadyFilled.has(key)) continue
          const info = result.meta[key]
          let value = ''
          let alts: string[] = []
          let isSecret = false
          if (key === 'number') { value = secrets.number; isSecret = true }
          else if (key === 'cvc') { value = secrets.cvc; isSecret = true }
          else if (key === 'holder') { value = card.holder }
          else if (key === 'zip') { value = card.billingZip ?? '' }
          else if (key === 'exp') {
            const wantsLong = info !== undefined && (/yyyy/i.test(info.placeholder) || info.maxLength >= 7)
            value = wantsLong ? `${card.expMonth}/${card.expYear}` : `${card.expMonth}/${card.expYear.slice(-2)}`
          } else if (key === 'expMonth') {
            value = card.expMonth
            alts = [String(Number(card.expMonth))]
          } else if (key === 'expYear') {
            value = info?.maxLength === 2 ? card.expYear.slice(-2) : card.expYear
            alts = [card.expYear, card.expYear.slice(-2)]
          }
          if (value === '') continue
          const { objectId } = await this.inFrame(frame, `globalThis.__nyxCard?.[${JSON.stringify(key)}]`, false).catch(() => ({ objectId: undefined }))
          if (typeof objectId !== 'string') continue
          const ok = await this.onElement(frame.session, objectId, SET_VAULT_FIELD, [value, isSecret, alts]).catch(() => false)
          if (ok === true) {
            alreadyFilled.add(key)
            filledFields.push(labelMap[key] ?? key)
          }
        }
      }
      if (filledFields.length === 0) {
        throw new LoginError('No visible payment card fields were found on this page. Open the payment section first, or hand the page over with `hand_over`.')
      }
      const receipt = `Filled ${filledFields.join(', ')} using saved card "${card.label}" (${card.brand} •••• ${card.last4}) on ${hostOf(tab.url)}. Payment was NOT submitted — verify the total before clicking pay.\n`
      return this.viewOf(tab, true, 0, false, [secrets.number, secrets.cvc].filter(Boolean), receipt)
    })
  }

  /** Autofill visible contact, shipping, billing, and identity fields from a saved vault profile. */
  fillProfile(owner: string, query?: string, asked?: StepEffect): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      if (asked !== undefined) this.compare(asked, { ...asked, host: hostOf(tab.url), tab: tab.targetId })
      const page = URL.parse(tab.url)
      const isSecure = (u: URL | null): boolean => u !== null && (u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))
      if (!isSecure(page) || page === null) throw new LoginError('Contact profile autofill requires an HTTPS page.')
      const profile = this.personalVault?.findProfile(query)
      if (profile === undefined) throw new LoginError('No matching saved profile found. The owner can add contact and address profiles under Settings, Cards and profiles.')
      const data = this.personalVault?.readProfile(profile.id)
      if (data === undefined) throw new LoginError(`Saved profile "${profile.label}" could not be read from the vault.`)

      const filledFields: string[] = []
      const alreadyFilled = new Set<string>()
      const fieldValues: Readonly<Record<string, string>> = {
        fullName: data.fullName,
        firstName: data.firstName,
        lastName: data.lastName,
        email: data.email,
        phone: data.phone,
        company: data.company,
        jobTitle: data.jobTitle,
        address1: data.address1,
        address2: data.address2,
        city: data.city,
        state: data.state,
        postalCode: data.postalCode,
        country: data.country,
        dateOfBirth: data.dateOfBirth,
        taxId: data.taxId,
      }
      const secretKeys = new Set(['taxId', 'dateOfBirth'])

      for (const frame of await this.framesOf(tab)) {
        const frameUrl = URL.parse(frame.url)
        if (frame.url !== '' && !frame.url.startsWith('about:') && frameUrl?.origin !== page.origin) continue
        const found = await this.inFrame(frame, PROFILE_FIELDS).catch(() => undefined)
        const result = found?.value as { page: string, keys: string[] } | undefined
        if (!result || result.keys.length === 0) continue

        for (const key of result.keys) {
          if (alreadyFilled.has(key)) continue
          const value = fieldValues[key] ?? ''
          if (value === '') continue
          const { objectId } = await this.inFrame(frame, `globalThis.__nyxProfile?.[${JSON.stringify(key)}]`, false).catch(() => ({ objectId: undefined }))
          if (typeof objectId !== 'string') continue
          const ok = await this.onElement(frame.session, objectId, SET_VAULT_FIELD, [value, secretKeys.has(key), []]).catch(() => false)
          if (ok === true) {
            alreadyFilled.add(key)
            filledFields.push(key)
          }
        }
      }
      if (filledFields.length === 0) {
        throw new LoginError('No matching contact or address fields were found on this page.')
      }
      const sensitive = [data.taxId].filter(v => v.length >= 6)
      const receipt = `Filled ${filledFields.join(', ')} from saved profile "${profile.label}" on ${hostOf(tab.url)}. Nothing was submitted.\n`
      return this.viewOf(tab, true, 0, false, sensitive, receipt)
    })
  }

  /** The frame with the fields of a sign-in. The page itself and every frame around it must belong to the login's site too. */
  private async loginFrame(tab: Tab, isNew: boolean, isRight: (url: string) => boolean) {
    type Fields = { page: string, around: string[], safe: boolean, hasUser: boolean, passwords: number, codes: number }
    let best: { frame: FrameAt, fields: Fields } | undefined
    let stranger = ''
    for (const frame of await this.framesOf(tab)) {
      const answer = await this.inFrame(frame, `${LOGIN_FIELDS}(${String(isNew)})`).catch(() => undefined)
      const fields = answer?.value as Fields | undefined
      if (fields === undefined || (fields.passwords === 0 && fields.codes === 0 && !fields.hasUser)) continue
      // The page itself says where it is, because it may have moved since the frames were listed. Its fields are gone when it moves on.
      const foreign = [fields.page, ...fields.around, ...frame.parents].find(url => !isRight(url))
      if (foreign !== undefined) { stranger ||= foreign; continue }
      if (fields.safe !== true) throw changedLogin()
      if (best === undefined || (best.fields.passwords === 0 && fields.passwords > 0)) best = { frame, fields }
    }
    if (best !== undefined) return best
    if (stranger !== '') throw new LoginError(`The fields belong to ${hostOf(stranger) || 'a page without an address'}, and this login isn't for that page${stranger.startsWith('http:') ? ' without https' : ''}. Nothing was filled in.`)
    throw new LoginError('There is no field for a user name or a password on this page. Go to the page where one signs in.')
  }

  // ── What a step does to others, for the question to the owner ──

  private lookedAt(owner: string): Tab | undefined { return this.tabs.get(this.current.get(owner) ?? '') }

  /** The thing at a number or a point, as she last saw it. */
  private lastSeen(owner: string, target: Target | undefined): FoundMark | undefined {
    const tab = this.lookedAt(owner)
    if (tab === undefined || target === undefined) return undefined
    if (typeof target === 'number') return tab.things.get(target)
    return tab.marks.filter(mark => target.x >= mark.x && target.x <= mark.x + mark.width && target.y >= mark.y && target.y <= mark.y + mark.height)
      .toSorted((a, b) => a.width * a.height - b.width * b.height)[0]
  }

  /** What a step does to others, going by the page as she last saw it. */
  effectOfStep(owner: string, step: Step): StepEffect {
    const tab = this.lookedAt(owner)
    const at = this.lastSeen(owner, step.target)
    const on = tab?.keyboard.map(item => item.on) ?? []
    const nothing: Judgement = { effect: undefined, name: '' }
    const done = (found: Judgement, mark?: FoundMark, host?: string): StepEffect => ({ ...found, ...(tab === undefined || tab.total === '' ? {} : { total: tab.total }), host: host ?? mark?.host ?? this.siteFor(owner), tab: tab?.targetId ?? '', ...(mark === undefined ? {} : { on: mark.number }) })
    const heaviest = (marks: readonly (FoundMark | undefined)[], judge: (mark: FoundMark | undefined) => Judgement): StepEffect =>
      marks.map(mark => done(judge(mark), mark)).reduce((one, other) => stricter(one.effect, other.effect) === one.effect ? one : other)
    const press = (mark: FoundMark | undefined): Judgement => effectOfMark(tab, mark)
    switch (step.op) {
      case 'click': return heaviest([at], press)
      // Letting go where it began is a press, and so is a slider with "Slide to pay".
      case 'drag': { const to = this.lastSeen(owner, step.to); return { ...heaviest([at, to], press), host: to?.host ?? at?.host ?? this.siteFor(owner) } }
      case 'type':
        if (step.isEnter === true) return heaviest(step.target === undefined ? fieldsWithKeyboard(tab) : [at], mark => effectOfEnter(tab, mark, step.text !== undefined && step.text !== ''))
        // Many web apps take single letters for orders when no field has the cursor.
        if (step.target === undefined) {
          // What is typed goes to where the keyboard is, and a space there may press a button.
          const pressed = on.length === 0 ? done(nothing) : heaviest(on, mark => mark === undefined || isField(mark) || !/\s/.test(step.text ?? '') ? nothing : press(mark))
          return pressed.effect === undefined && !on.some(isField) && (step.text ?? '').trim() !== '' && this.mayBeSignedIn(owner) ? done({ effect: 'messages', name: `the keys "${step.text ?? ''}"`, isUnclear: true }, on[0]) : pressed
        }
        return done(nothing, at)
      case 'key': {
        const words = step.text ?? ''
        const key = keyIn(words)
        const marks = step.target === undefined ? on : [at]
        const shortcut: Judgement = { effect: 'messages', name: `the keys ${words}`, isUnclear: true }
        if (isSending(words) && !(marks.length > 0 && marks.every(mark => mark?.isSearch === true))) {
          const byEnter = heaviest(step.target === undefined ? fieldsWithKeyboard(tab) : marks, mark => effectOfEnter(tab, mark, false))
          return byEnter.effect === undefined ? done(tab?.takesCard === true ? { ...shortcut, effect: 'money' } : shortcut, marks[0]) : byEnter
        }
        const presses = marks.filter(mark => mark !== undefined && !isField(mark))
        if (presses.length > 0 && (key === 'enter' || key === 'space')) return heaviest(presses, press)
        if (key === 'enter') return heaviest(step.target === undefined ? fieldsWithKeyboard(tab) : marks, mark => effectOfEnter(tab, mark, false))
        if (isShortcut(words) || (isLetter(words) && !marks.some(mark => mark !== undefined && isField(mark)) && this.mayBeSignedIn(owner))) return done(shortcut, marks[0])
        return done(nothing, marks[0])
      }
      case 'upload': { const byPress = at === undefined || at.what === 'file field' ? nothing : press(at); return done({ ...byPress, effect: stricter(byPress.effect, 'messages') }, at, at?.host ?? tab?.chooser?.host) }
      // Yes to what the page asks does what it asks about.
      case 'answer': { const message = tab?.dialog?.message ?? ''; return done(step.isYes === true ? { ...judgeWords(tab, message), name: message === '' ? '' : `the question "${message}"` } : nothing) }
      default: return done(nothing, at)
    }
  }

  /**
   * The site that a step hands words or files to: a page can hold a field of another site. Undefined words are ones that
   * nobody can read before, such as what lies on the clipboard.
   */
  handsTo(owner: string, step: Step): { readonly site: string, readonly text: string | undefined } | undefined {
    const site = this.effectOfStep(owner, step).host.replace(/:\d+$/, '')
    if (step.op === 'upload' || (step.op === 'key' && isPasting(step.text ?? ''))) return { site, text: undefined }
    // What is marked on one page can be dragged into another one inside it.
    if (step.op === 'drag') return (this.lastSeen(owner, step.target)?.host ?? site) === (this.lastSeen(owner, step.to)?.host ?? site) ? undefined : { site, text: undefined }
    if (step.op === 'key') { const sign = signOf(step.text ?? ''); return sign === undefined ? undefined : { site, text: sign } }
    return /^(?:type|answer|choose|new_login)$/.test(step.op) ? { site, text: step.text ?? '' } : undefined
  }

  /** Whether this page may show what is meant for the owner alone: they used it themselves, or saved a login for it. */
  isOwnersPage(owner: string): boolean {
    const page = URL.parse(this.addressFor(owner))
    return page !== null && this.logins.isUsedByOwner(page.hostname, page.pathname)
  }

  private noteUse(tab: Tab): void {
    const page = URL.parse(tab.url)
    if (page !== null) this.logins.noteUse(page.hostname, page.pathname)
  }

  /** The owner saved a login for this page, and named it by that. */
  hasOwnersLogin(owner: string): boolean {
    const name = loginAt(this.addressFor(owner))
    return this.logins.list().some(login => login.isHers !== true && this.logins.isFor(login, name))
  }

  /** Somebody is signed in there, the owner or she herself. */
  private mayBeSignedIn(owner: string): boolean {
    const name = loginAt(this.addressFor(owner))
    return this.isOwnersPage(owner) || this.logins.list().some(login => this.logins.isFor(login, name))
  }

  /** There is an account of hers or of the owner for this page already. */
  hasLogin(owner: string): boolean {
    const address = this.addressFor(owner)
    const name = URL.parse(address)?.hostname ?? ''
    // Creating another account on a different port still merits asking. This gives no right to fill a saved login.
    return this.logins.list().some(login => this.logins.isFor(login, loginAt(address)) || this.logins.isFor(login, name))
  }

  /** An address without what nobody should read in it: a form that a page sends badly puts the password there. */
  shownAddress(address: string): string {
    const url = URL.parse(address)
    if (url === null || (url.search === '' && !url.hash.includes('='))) return address
    const clean = (part: string): string => part.replace(/([?#&;]|^)([^=&#;?]*)=([^&#;]*)/g, (whole, before: string, name: string, value: string) => {
      let said = value.replaceAll('+', ' ')
      try { said = decodeURIComponent(said) } catch { /* as it is */ }
      return value !== '' && (/pass|pwd|kennwort|secret|otp|token|^(?:code|pin)$/i.test(name) || this.logins.isPassword(said)) ? `${before}${name}=•••` : whole
    })
    return `${address.slice(0, address.length - url.search.length - url.hash.length)}${clean(url.search)}${clean(url.hash)}`
  }

  addressFor(owner: string): string { return this.tabs.get(this.current.get(owner) ?? '')?.url ?? '' }
  siteFor(owner: string): string { return hostOf(this.tabs.get(this.current.get(owner) ?? '')?.url ?? '') }

  // ── The owner's own hands ──

  /** Check the request against the page before notifying the owner, even on same-address navigation. */
  private async needsFreshLook(tab: Tab): Promise<boolean> {
    const last = tab.lastScreen
    if (tab.dialog !== undefined) return false
    if (last?.pending === true) return true
    try {
      // A restored tab has no in-memory snapshot. Sentinel resumes the pending question by run and call.
      const page = await this.read(tab, last?.isScreen ?? true)
      const text = this.mask(tab, page.text)
      return (last !== undefined && last.digest !== digestOf(tab, text)) || isTransition(text, page.busy || tab.isLoading, page.interactive || tab.chooser !== undefined)
    } catch (error) {
      if (lostDocument(error)) return true
      throw error
    }
  }

  /** Claim control and check the request in the same queue slot. A skipped request never counts as owner activity. */
  inOwnersHands<T>(owner: string, work: () => Promise<T>): Promise<T>
  inOwnersHands<T>(owner: string, work: () => Promise<T>, mode: 'if-current'): Promise<T | undefined>
  async inOwnersHands<T>(owner: string, work: () => Promise<T>, mode?: 'if-current'): Promise<T | undefined> {
    const active = await this.step(owner, async () => {
      const tab = this.tabFor(owner)
      if (mode === 'if-current' && (await this.needsFreshLook(tab) || this.current.get(owner) !== tab.targetId)) return false
      this.inHands.push(owner)
      return true
    }, true)
    if (!active) return undefined
    try { return await work() } finally {
      this.inHands.splice(this.inHands.indexOf(owner), 1)
      for (const tab of this.tabsOf(owner)) this.noteUse(tab)
      await this.usualSize(owner)
    }
  }

  /** @param chat whose question the owner has in front of them, when several wait */
  private shownTab(chat = ''): Tab | undefined {
    if (chat !== '') {
      const tab = this.tabs.get(this.current.get(chat) ?? '')
      if (!this.inHands.includes(chat) || tab?.owner !== chat) throw new PageError('This handoff is no longer active. Open the current request.')
      return tab
    }
    const inHand = this.tabs.get(this.current.get(this.inHands[0] ?? '') ?? '')
    return inHand ?? [...this.tabs.values()].filter(tab => tab.owner !== '').toSorted((a, b) => b.usedAt - a.usedAt)[0] ?? [...this.tabs.values()][0]
  }

  /** What the page shows, for the owner's own eyes. On a phone the page takes the phone's size, so that it can be read. */
  async frame(size?: { readonly width: number, readonly height: number }, chat?: string): Promise<Frame> {
    await this.line()
    const tab = this.shownTab(chat) ?? await this.newTab('owner')
    // Nothing is drawn while the page waits for an answer.
    const { dialog } = tab
    if (dialog !== undefined) return { mimeType: 'image/jpeg', dataBase64: '', url: tab.url, title: tab.title, width: 0, height: 0, dialog, tab: tab.targetId }
    await this.toFront(tab)
    if (size !== undefined && this.inHands.includes(tab.owner)) await this.sizeFor(tab, size)
    await this.guard(tab)
    const main = (await this.framesOf(tab))[0]
    const [across, down] = main === undefined ? [] : (await this.inFrame(main, '[innerWidth, innerHeight]')).value as number[]
    const { data } = await this.send('Page.captureScreenshot', { format: 'jpeg', quality: 65, captureBeyondViewport: false }, tab.session)
    return { mimeType: 'image/jpeg', dataBase64: String(data), url: tab.url, title: tab.title, width: across ?? 1280, height: down ?? 800, tab: tab.targetId }
  }

  /** Before the page may show a password that the owner typed: what stands in such a field now is never read out to her. */
  private async guard(tab: Tab): Promise<void> {
    if (tab.dialog !== undefined) return
    // A question of the page would keep it from answering.
    await Promise.race([pause(1500), this.framesOf(tab).then(frames => Promise.all(frames.map(frame => this.inFrame(frame, GUARD).catch(() => undefined)))).catch(() => undefined)])
  }

  private async sizeFor(tab: Tab, { width, height }: { readonly width: number, readonly height: number }): Promise<void> {
    // Again when the phone was turned, but not for the height alone, which also changes with its keyboard.
    if (Math.abs((this.phones.get(tab.targetId) ?? 0) - width) < 20) return
    this.phones.set(tab.targetId, width)
    await this.send('Emulation.setDeviceMetricsOverride', { width: Math.max(320, Math.min(1600, Math.round(width))), height: Math.max(400, Math.min(1400, Math.round(height))), deviceScaleFactor: 1.5, mobile: false }, tab.session)
  }

  private async usualSize(owner: string): Promise<void> {
    for (const tab of this.tabsOf(owner)) {
      const phoneWidth = this.phones.get(tab.targetId)
      if (phoneWidth === undefined) continue
      this.phones.delete(tab.targetId)
      await this.send('Emulation.clearDeviceMetricsOverride', {}, tab.session).catch(() => undefined)
      // The page takes a moment to be large again, and until then everything lies elsewhere.
      for (let i = 0; i < 20 && tab.dialog === undefined; i += 1) {
        const main = (await this.framesOf(tab).catch(() => []))[0]
        const width = main === undefined ? undefined : (await this.inFrame(main, 'innerWidth').catch(() => undefined))?.value
        if (typeof width !== 'number' || Math.abs(width - phoneWidth) > 20) break
        await pause(50)
      }
    }
  }

  /** A press, a move or a word of the owner. Nothing of it is written down anywhere. */
  async input(input: OwnerInput): Promise<void> {
    await this.line()
    // What the owner does belongs to the page that they saw, and another one may have come to the front.
    const tab = this.tabs.get(input.tab ?? '')
    if (tab !== undefined && input.kind !== 'navigate' && input.page !== undefined && hostOf(input.page) !== hostOf(tab.url)) throw new PageError('Another page came up. Look again.')
    if (tab === undefined || (this.inHands.length > 0 && !this.inHands.includes(tab.owner))) throw new PageError('This page is gone. Look again.')
    tab.revision += 1
    if (tab !== this.shownTab()) await this.toFront(tab)
    const at = { x: Number(input.x) || 0, y: Number(input.y) || 0 }
    // The page's own eye beside a password would show it in another kind of field.
    if (/^(?:click|up|key)$/.test(input.kind)) await this.guard(tab)
    switch (input.kind) {
      case 'click': await this.act(tab, () => this.press(tab, at, input.button === 'right' ? 'right' : 'left', input.count === 2 ? 2 : 1)); break
      case 'down': await this.mouse(tab, 'mouseMoved', at); await this.mouse(tab, 'mousePressed', at, { button: 'left', buttons: 1, clickCount: 1 }); break
      case 'move': await this.mouse(tab, 'mouseMoved', at, { button: 'left', buttons: 1 }); break
      case 'up': await this.act(tab, () => this.mouse(tab, 'mouseReleased', at, { button: 'left', buttons: 0, clickCount: 1 })); break
      case 'wheel': await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: Number(input.deltaX) || 0, deltaY: Number(input.deltaY) || 0 }, tab.session); break
      case 'text': await this.act(tab, (isOver) => this.typeText(tab, String(input.text ?? '').slice(0, 5000), false, isOver)); await this.guard(tab); break
      case 'key': await this.act(tab, () => this.keys(tab, String(input.key ?? 'Enter'))); break
      case 'navigate': {
        if (input.navAction === 'reload') { await this.send('Page.reload', {}, tab.session); break }
        if (input.navAction === 'back' || input.navAction === 'forward') {
          const { currentIndex, entries } = await this.send('Page.getNavigationHistory', {}, tab.session)
          const entry = (entries as Answer[])[Number(currentIndex) + (input.navAction === 'back' ? -1 : 1)]
          if (entry !== undefined) await this.send('Page.navigateToHistoryEntry', { entryId: entry.id }, tab.session)
          break
        }
        const url = URL.parse(String(input.url ?? ''))
        if (url === null || !/^https?:$/.test(url.protocol) || url.username || url.password) throw new PageError('Enter a valid web address without credentials.')
        const result = await this.send('Page.navigate', { url: url.href }, tab.session, 45_000)
        if (result.errorText && !result.isDownload) throw new PageError('Could not load this page. Check the address or network.')
        this.noteUse(tab)
        break
      }
      case 'answer': if (tab.dialog !== undefined) { tab.dialog = undefined; await this.send('Page.handleJavaScriptDialog', { accept: input.isYes === true, ...(input.text === undefined ? {} : { promptText: input.text }) }, tab.session) } break
      default: throw new PageError('Unknown browser action.')
    }
    // They may be signed in there from now on.
    if (/^(?:click|up|text|key|answer)$/.test(input.kind)) { this.copiedBy = ''; this.noteUse(tab) }
  }

  /** Whether there is a browser at all, for what she knows about herself. */
  async status(): Promise<{ readonly isThere: boolean, readonly why: string }> {
    try { await this.line(); return { isThere: true, why: '' } } catch (error) { return { isThere: false, why: error instanceof Error ? error.message : String(error) } }
  }

  close(): void {
    this.connection?.close()
    this.connection = undefined
    if (this.temporary !== undefined) rmSync(this.temporary, { recursive: true, force: true })
  }
}

export interface OwnerInput {
  readonly kind: string
  readonly x?: number
  readonly y?: number
  readonly deltaX?: number
  readonly deltaY?: number
  readonly button?: string
  readonly count?: number
  readonly text?: string
  readonly key?: string
  readonly url?: string
  readonly navAction?: string
  readonly isYes?: boolean
  /** The tab and the page that the owner saw, as `frame` named them. */
  readonly tab?: string
  readonly page?: string
}

/** Only the amounts, because the words around them may count down. */
const amountsIn = (text: string): string => (text.match(/(?:[$€£¥₫]|US\$|USD|EUR)\s?\d[\d.,]*|\d[\d.,]*\s?(?:[€£₫元đ]|USD|EUR|VND)/g) ?? []).join(' ')

/** A button that counts down has a smaller number each second. One with a larger number, or an amount of money, is another one. */
function isSameName(asked: string, now: string): boolean {
  if (asked === now) return true
  const COUNT = /[([]\s*(\d{1,3})\s*(?:s|sec|seconds?|秒|giây)?\s*[)\]]|\s(\d{1,3})\s?(?:s|sec|seconds?|秒|giây)(?=\W*$)/i
  const [before, after] = [asked, now].map(name => { const found = COUNT.exec(name); return { rest: name.replace(COUNT, '').replace(/\s+(?=\W*$)/, ''), count: Number(found?.[1] ?? found?.[2] ?? 0) } })
  return before?.rest === after?.rest && (after?.count ?? 0) <= (before?.count ?? 0)
}

function judgeWords(tab: Tab | undefined, words: string): Pick<Judgement, 'effect' | 'isUnclear'> {
  const said = stricter(effectOf(words), namesPrice(words) ? 'money' : undefined)
  if (said === 'accounts' || !isUnclear(words)) return { effect: said }
  return { effect: tab?.showsPrice === true ? 'money' : said ?? 'messages', isUnclear: true }
}
const isLookingUp = (words: string): boolean => /^\W*(?:search|find|look up|show results|apply|搜索|查找|tìm)/i.test(words)
/** One gives an app or a device access to an account on this page, or in the frame around this thing. */
const isAccessPage = (tab: Tab | undefined, mark: FoundMark | undefined): boolean => [tab?.url ?? '', mark?.frame.url ?? ''].some(givesAccess)

/** What a press on this does to others, going by its words, its form and the page around it. */
function effectOfMark(tab: Tab | undefined, mark: FoundMark | undefined): Judgement {
  // Nothing that she knows of. On a page that gives access, that is reason enough to ask.
  if (mark === undefined) return isAccessPage(tab, mark) ? { effect: 'accounts', name: '', givesAccess: true } : { effect: undefined, name: '' }
  const name = `${mark.what} "${mark.name}"`
  if (/field|choice/.test(mark.what)) return { effect: undefined, name }
  if (isAccessPage(tab, mark) && !isWayOut(mark.name)) return { effect: 'accounts', name, givesAccess: true }
  if (mark.isWay === true) return { effect: effectOfLink(mark.name), name }
  // Cookies are for this browser alone.
  if (mark.isCookie === true && effectOf(mark.name) !== 'money' && !namesPrice(mark.name)) return { effect: undefined, name }
  const said = mark.isChoice === true && effectOf(mark.name) === undefined && !isUnclear(mark.name) ? { effect: undefined } : judgeWords(tab, mark.name)
  // A tick sends nothing yet. Only one that agrees to something counts by itself, or one that is a button in disguise.
  if (/^(?:checkbox|radio|option)$/.test(mark.what)) return { effect: said.effect === 'accounts' || (said.effect === 'money' && /\bnow\b|place|jetzt|ngay|立即/i.test(mark.name)) ? said.effect : undefined, name }
  // A picture alone says nothing, and beside a message that was begun it is the one that sends it.
  if ((mark.name === '' || mark.isPicture === true) && tab?.hasDraft === true) return { effect: 'messages', name }
  // Whatever stands on it: this button hands over what was filled in.
  const byForm = mark.isSender === true ? effectOfForm(tab, mark, mark.name, false) : isOnTheWay(mark.name) && !isLookingUp(mark.name) && tab?.takesCard === true ? 'money' : undefined
  return { ...said, effect: stricter(said.effect, byForm), name }
}

function effectOfForm(tab: Tab | undefined, mark: FoundMark, sends: string, isFilledNow: boolean): Effect | undefined {
  if (isLookingUp(sends)) return undefined
  if (tab?.takesCard === true) return 'money'
  return (mark.isFilled === true || (isFilledNow && (mark.posts === true || mark.isMessage === true))) && !isOnTheWay(sends) ? 'messages' : undefined
}

/** Where Enter goes when no field is named. When the page doesn't tell, the first form on the screen counts. */
function fieldsWithKeyboard(tab: Tab | undefined): readonly (FoundMark | undefined)[] {
  const on = tab?.keyboard.map(item => item.on) ?? []
  return on.length > 0 ? on : [tab?.marks.find(item => item.sends !== undefined && isField(item))]
}

/** Enter in a field sends the form around it. Without a form it may be a chat, where Enter sends what was typed. */
function effectOfEnter(tab: Tab | undefined, mark: FoundMark | undefined, isFilledNow: boolean): Judgement {
  if (mark === undefined || !isField(mark)) return effectOfMark(tab, mark)
  const name = `Enter in "${mark.name}"${mark.sends === undefined ? '' : `, which is "${mark.sends}"`}`
  if (isAccessPage(tab, mark)) return { effect: 'accounts', name, givesAccess: true }
  if (mark.sends === undefined) return { effect: mark.isMessage === true && mark.isSearch !== true ? 'messages' : undefined, name }
  if (mark.isSearch === true && mark.posts !== true) return { effect: effectOf(mark.sends, true), name }
  const said = judgeWords(tab, mark.sends)
  return { ...said, effect: stricter(said.effect, mark.isSearch === true ? undefined : effectOfForm(tab, mark, mark.sends, isFilledNow)), name }
}

/** The address that somebody wrote, also without https:// in front. */
export function addressIn(written: string): URL | undefined {
  const text = written.trim()
  return URL.parse(/^[a-z][a-z\d+.-]*:/i.test(text) && !/^[\w.-]+:\d+/.test(text) ? text : `https://${text.replace(/^\/+/, '')}`) ?? undefined
}

const isField = (mark: Mark): boolean => mark.what.includes('field')
/** A page can say something over and over, and she needs only the last of it. */
function tell(tab: Tab | undefined, news: string): void {
  tab?.news.push(news)
  if (tab !== undefined && tab.news.length > 12) tab.news.splice(0, tab.news.length - 12)
}

const isPage = (info: Answer): boolean => info.type === 'page' && !/^(?:devtools|chrome-extension):/.test(String(info.url ?? ''))

function whyNot(error: string, host: string): string {
  const reasons: Readonly<Record<string, string>> = {
    ERR_NAME_NOT_RESOLVED: `There is no site ${host}. Look the address up again.`,
    ERR_CONNECTION_REFUSED: `${host} refuses the connection.`,
    ERR_CONNECTION_TIMED_OUT: `${host} doesn't answer.`,
    ERR_INTERNET_DISCONNECTED: 'The server has no internet right now.',
    ERR_ADDRESS_UNREACHABLE: `${host} can't be reached from your browser. It only opens pages on the internet, and none in the owner's own network.`,
    ERR_BLOCKED_BY_ADMINISTRATOR: 'Only web pages can be opened here.',
  }
  const code = error.replace(/^net::/, '')
  return reasons[code] ?? (code.startsWith('ERR_CERT') ? `${host} has no valid certificate, so the page isn't safe. It stays closed.` : `${host} could not be opened (${code}).`)
}

async function readLocal(path: string): Promise<Buffer> {
  if (lstatSync(path).size > LARGEST_FILE) throw new Error('it is larger than 100 MB')
  const parts: Buffer[] = []
  for await (const part of createReadStream(path)) parts.push(part as Buffer)
  rmSync(path, { force: true })
  return Buffer.concat(parts)
}

/** Get a downloaded file out of the browser's container, or bring one in. */
function fromDoor(door: string, profile: string | undefined, path: string, body?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // An old vault must reject this endpoint instead of accepting a Bot's file into the main profile.
    const endpoint = profile === undefined ? path : `/bots/${profileId(profile)}${path}`
    const req = request({ socketPath: doorSocket(door), path: endpoint, method: body === undefined ? 'GET' : 'PUT', headers: { host: 'browser', ...(body === undefined ? {} : { 'content-length': body.length }) }, timeout: 60_000 }, (answer) => {
      const parts: Buffer[] = []
      let size = 0
      answer.on('data', (part: Buffer) => { size += part.length; parts.push(part); if (size > LARGEST_FILE) req.destroy(new Error('it is larger than 100 MB')) })
      answer.on('end', () => { if (answer.statusCode === 200) resolve(Buffer.concat(parts)); else reject(new Error(cut(Buffer.concat(parts).toString('utf8'), 300) || `the browser said ${answer.statusCode ?? 0}`)) })
      answer.on('error', reject)
    })
    req.on('timeout', () => { req.destroy(new Error('the browser doesn\'t answer')) })
    req.on('error', reject)
    req.end(body)
  })
}

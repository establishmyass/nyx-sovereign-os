/**
 * Her browser: a real Chromium that she sees and uses with mouse and keyboard, also inside frames, menus and drawings.
 * Each conversation has a tab of its own in it.
 * @module @nyx-os/browser/browser
 */

import { randomBytes } from 'node:crypto'
import { createReadStream, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import type { Workspace } from '@nyx-os/workspace'
import { Connection, PageError, type Answer } from './cdp.ts'
import { effectOf, stricter, type Effect } from './effects.ts'
import { heldKeys, pressesOf } from './keys.ts'
import { LoginBook, LoginError, makePassword, siteOf, type SavedLogin } from './logins.ts'
import { CHOOSE, CLEAR, DRAW, FIELD, LOGIN_FIELDS, NOTE_FILLED, POINT, READ, SET, UNDRAW, WORDS, type Mark, type PageText } from './page-scripts.ts'
import { doorSocket, knock, type BrowserAddress } from './wire.ts'

export interface BrowserOptions {
  readonly address: BrowserAddress
  readonly workspace: () => Workspace
  readonly logins: LoginBook
}

/** A place on the page: the number of something, or a point on the picture. */
export type Target = number | { readonly x: number, readonly y: number }
export interface View { readonly text: string, readonly picture?: { readonly mimeType: string, readonly dataBase64: string } }
/** What a step does to others, the thing that it presses, and whose site that is. */
export interface StepEffect { readonly effect: Effect | undefined, readonly name: string, readonly host: string }
export interface Frame { readonly mimeType: string, readonly dataBase64: string, readonly url: string, readonly title: string, readonly width: number, readonly height: number, readonly dialog?: Dialog, readonly tab: string }

interface FrameAt { readonly session: string, readonly frameId: string, readonly url: string, readonly parents: readonly string[] }
interface FoundMark extends Mark { readonly frame: FrameAt, readonly index: number, readonly host: string }
interface Dialog { readonly type: string, readonly message: string }
interface Tab {
  readonly targetId: string
  readonly session: string
  /** The conversation that it belongs to. */
  owner: string
  url: string
  title: string
  isLoading: boolean
  usedAt: number
  marks: FoundMark[]
  /** Frames of other sites are pages of their own to the browser: their session, and the one of the page around them. */
  readonly frames: Map<string, { readonly frameId: string, readonly parent: string }>
  dialog: Dialog | undefined
  chooser: { readonly session: string, readonly node: number, readonly takesMany: boolean } | undefined
  pointer: { x: number, y: number }
  readonly news: string[]
}

const MOST_TABS = 12
const MOST_TEXT = 6000
const LARGEST_FILE = 100_000_000
const cut = (text: string, most: number): string => text.length > most ? `${text.slice(0, most - 1)}…` : text
const hostOf = (url: string): string => URL.parse(url)?.host ?? ''

export class HerBrowser {
  readonly logins: LoginBook
  private readonly options: BrowserOptions
  private connection: Connection | undefined
  private opening: Promise<Connection> | undefined
  private readonly tabs = new Map<string, Tab>()
  /** Which tab each conversation looks at. */
  private readonly current = new Map<string, string>()
  private readonly downloads = new Map<string, { readonly name: string, readonly tab: string }>()
  private readonly ending = new Set<() => void>()
  /** One step after the other, because there is one mouse and one keyboard. */
  private queue: Promise<unknown> = Promise.resolve()
  /** Sites where the owner had her browser in hand. They may be signed in there. */
  private readonly ownersSites = new Set<string>()
  /** The conversation whose tab the owner has in hand. */
  private inHand: string | undefined
  private phone: { readonly width: number, readonly targetId: string } | undefined
  private temporary: string | undefined
  /** What the last look said. */
  private isAnswering = false

  constructor(options: BrowserOptions) {
    this.options = options
    this.logins = options.logins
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

  private line(): Promise<Connection> {
    if (this.connection?.isOpen === true) return Promise.resolve(this.connection)
    this.opening ??= (async () => {
      this.tabs.clear()
      this.downloads.clear()
      const connection = new Connection((method, params, session) => { this.hear(method, params, session) })
      await connection.open(this.options.address, () => { if (this.connection === connection) this.connection = undefined })
      this.connection = connection
      await connection.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: this.options.address.door === undefined ? this.folder : '/data/files/out', eventsEnabled: true }).catch(() => undefined)
      const { targetInfos = [] } = await connection.send('Target.getTargets')
      for (const info of targetInfos as Answer[]) if (isPage(info)) await this.adopt(info, '').catch(() => undefined)
      // After a break in the line her pages are still there. After a restart of the browser they are gone.
      for (const [owner, targetId] of this.current) {
        const tab = this.tabs.get(targetId)
        if (tab === undefined) this.current.delete(owner)
        else tab.owner = owner
      }
      await connection.send('Target.setDiscoverTargets', { discover: true })
      return connection
    })().finally(() => { this.opening = undefined })
    return this.opening
  }

  private send(method: string, params: Answer, session: string, timeoutMs?: number): Promise<Answer> {
    if (this.connection === undefined) return Promise.reject(new PageError('Her browser started again. Open the page once more.'))
    return this.connection.send(method, params, session, timeoutMs)
  }

  private async adopt(info: Answer, owner: string): Promise<Tab> {
    const known = this.tabs.get(String(info.targetId))
    if (known !== undefined) return known
    const { sessionId } = await this.send('Target.attachToTarget', { targetId: info.targetId, flatten: true }, '')
    const again = this.tabs.get(String(info.targetId))
    if (again !== undefined) return again
    const tab: Tab = {
      targetId: String(info.targetId), session: String(sessionId), owner, url: String(info.url ?? ''), title: String(info.title ?? ''), isLoading: false, usedAt: Date.now(),
      marks: [], frames: new Map(), dialog: undefined, chooser: undefined, pointer: { x: 1, y: 1 }, news: [],
    }
    this.tabs.set(tab.targetId, tab)
    await Promise.all([
      this.send('Page.enable', {}, tab.session),
      this.send('DOM.enable', {}, tab.session),
      this.send('Page.setInterceptFileChooserDialog', { enabled: true }, tab.session),
      this.watchFrames(tab.session),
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
      if (opener === undefined) return
      quietly(this.adopt(info, opener.owner).then((tab) => {
        opener.news.push('A new tab opened, and you are in it now.')
        tab.news.push(...opener.news.splice(0))
        this.current.set(opener.owner, tab.targetId)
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
      const dialog = { type: String(params.type), message: cut(String(params.message ?? ''), 1000) }
      // An alert only wants to be read, and leaving a page is what she asked for.
      if (dialog.type === 'alert' || dialog.type === 'beforeunload') {
        if (dialog.type === 'alert') tab.news.push(`The page showed a message: "${dialog.message}"`)
        quietly(this.send('Page.handleJavaScriptDialog', { accept: true }, session))
      } else {
        tab.dialog = dialog
        for (const end of this.ending) end()
      }
    } else if (method === 'Page.javascriptDialogClosed' && tab !== undefined) {
      tab.dialog = undefined
    } else if (method === 'Page.fileChooserOpened' && tab !== undefined) {
      tab.chooser = { session, node: Number(params.backendNodeId), takesMany: params.mode === 'selectMultiple' }
      tab.news.push('The page asks for a file. Hand it one with `upload`.')
    } else if (method === 'Browser.downloadWillBegin') {
      const from = [...this.tabs.values()].find(item => item.targetId === params.frameId) ?? [...this.tabs.values()].toSorted((a, b) => b.usedAt - a.usedAt)[0]
      if (from !== undefined && /^[\w-]{8,64}$/.test(String(params.guid))) this.downloads.set(String(params.guid), { name: String(params.suggestedFilename ?? 'file'), tab: from.targetId })
    } else if (method === 'Browser.downloadProgress') {
      const download = this.downloads.get(String(params.guid))
      if (download === undefined || params.state === 'inProgress') return
      this.downloads.delete(String(params.guid))
      const from = this.tabs.get(download.tab)
      if (params.state === 'completed') quietly(this.fetchDownload(String(params.guid), download.name).then(path => from?.news.push(`Downloaded: ${path}`), (error: unknown) => from?.news.push(`The download of "${download.name}" could not be saved: ${error instanceof Error ? error.message : String(error)}`)))
      else from?.news.push(`The download of "${download.name}" broke off.`)
    }
  }

  private forget(targetId: string): void {
    this.tabs.delete(targetId)
    for (const [owner, current] of this.current) {
      if (current !== targetId) continue
      const left = this.tabsOf(owner).toSorted((a, b) => b.usedAt - a.usedAt)[0]
      if (left === undefined) this.current.delete(owner)
      else this.current.set(owner, left.targetId)
    }
  }

  // ── Files ──

  private async fetchDownload(id: string, name: string): Promise<string> {
    const { door } = this.options.address
    const content = door === undefined ? await readLocal(join(this.folder, id)) : await fromDoor(door, `/file?id=${id}`)
    return this.options.workspace().save('downloads', name, content)
  }

  private async handOver(name: string, content: Buffer): Promise<string> {
    const { door } = this.options.address
    if (door !== undefined) return (await fromDoor(door, `/file?name=${encodeURIComponent(name)}`, content)).toString('utf8')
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
    for (const tab of old.slice(0, Math.max(0, old.length - MOST_TABS + 1))) if (Date.now() - tab.usedAt > 600_000 || tab.owner === owner) await connection.send('Target.closeTarget', { targetId: tab.targetId }).catch(() => undefined)
    const empty = [...this.tabs.values()].find(tab => tab.owner === '' && /^(?:about:blank|chrome:\/\/new-?tab)/.test(tab.url))
    const tab = empty ?? await this.adopt({ ...(await connection.send('Target.createTarget', { url: 'about:blank' })), url: 'about:blank' }, owner)
    tab.owner = owner
    this.current.set(owner, tab.targetId)
    await this.toFront(tab)
    return tab
  }

  /** A page behind another one stands still: it draws nothing, and a press on it waits for ever. */
  private async toFront(tab: Tab): Promise<void> { if (tab.dialog === undefined) await this.send('Page.bringToFront', {}, tab.session).catch(() => undefined) }

  /** Run one step after the steps before it. While the owner has the page in hand, she waits. */
  private step<T>(owner: string, work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      if (this.inHand !== undefined) throw new PageError('The owner is using your browser right now. Wait until they are done.')
      await this.line()
      const tab = this.tabs.get(this.current.get(owner) ?? '')
      const dialog = tab?.dialog
      if (tab !== undefined) await this.toFront(tab)
      if (dialog !== undefined && work.name !== 'answer') throw new PageError(`The page waits for an answer to: "${dialog.message}". Use \`answer\` with yes or no first.`)
      return work()
    })
    this.queue = next.catch(() => undefined)
    return next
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

  private async read(tab: Tab, isScreen: boolean): Promise<{ readonly text: string, readonly view: PageText['view'], readonly showsSecret: boolean }> {
    const marks: FoundMark[] = []
    const texts: string[] = []
    let view: PageText['view'] = { width: 0, height: 0, top: 0, full: 0 }
    let showsSecret = false
    for (const frame of await this.framesOf(tab)) {
      const isMain = frame.frameId === tab.targetId
      const corner = await this.cornerOf(tab, frame.session, frame.frameId)
      if (corner === undefined || (isScreen && !isMain && (corner.y > view.height || corner.x > view.width))) continue
      const answer = await this.inFrame(frame, `${READ}(${JSON.stringify({ isScreen, first: marks.length + 1 })})`).catch((error: unknown) => { if (isMain) throw error; return undefined })
      if (answer === undefined) continue
      const page = answer.value as PageText
      if (isMain) { view = page.view; tab.url = page.url; tab.title = page.title }
      showsSecret ||= page.showsSecret
      marks.push(...page.marks.map((mark, index) => ({ ...mark, x: mark.x + corner.x, y: mark.y + corner.y, frame, index, host: hostOf(frame.url) || hostOf(tab.url) })))
      if (isMain) texts.push(page.text)
      else if (page.text !== '') texts.push(`— The page inside${hostOf(frame.url) === '' || hostOf(frame.url) === hostOf(tab.url) ? '' : `, from ${hostOf(frame.url)}`}:\n${page.text}`)
    }
    tab.marks = marks
    return { text: texts.join('\n'), view, showsSecret }
  }

  private async viewOf(tab: Tab, isScreen: boolean, from = 0, withPicture = false): Promise<View> {
    const { text, view, showsSecret } = await this.read(tab, isScreen)
    const tabs = this.tabsOf(tab.owner)
    const most = isScreen ? MOST_TEXT : 9000
    const part = text.slice(from, from + most)
    const head = [
      `${tabs.length > 1 ? `Tab ${tabs.indexOf(tab) + 1} of ${tabs.length}: ` : ''}"${cut(tab.title, 150)}" ${cut(tab.url, 300)}`,
      ...tab.news.splice(0),
      ...(isScreen && view.full > view.height + 5 ? [`Screen ${Math.round(view.top / view.height) + 1} of ${Math.ceil(view.full / view.height)}.${view.top + view.height < view.full - 5 ? ' Scroll down for more, or use `read` for the whole page.' : ''}`] : []),
      ...(tab.isLoading ? ['It is still loading.'] : []),
    ]
    const more = text.length > from + most ? `\n[The text goes on. Use \`read\` with from: ${isScreen ? 0 : from + most}.]` : ''
    const picture = withPicture ? await this.pictureOf(tab, showsSecret) : undefined
    return { text: `${head.join('\n')}\n\n${part === '' ? 'The page shows no text. It may be drawn as a picture: use `look` with picture: true.' : part}${more}${withPicture && picture === undefined ? '\n[No picture, because a password can be read on the page.]' : ''}`, ...(picture === undefined ? {} : { picture }) }
  }

  private async pictureOf(tab: Tab, showsSecret: boolean): Promise<View['picture']> {
    if (showsSecret) return undefined
    const main = (await this.framesOf(tab))[0]
    if (main === undefined) return undefined
    await this.inFrame(main, `${DRAW}(${JSON.stringify(tab.marks.slice(0, 200).map((mark, i) => [i + 1, Math.round(mark.x), Math.round(mark.y)]))})`)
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
  private async act(tab: Tab, work: () => Promise<unknown>): Promise<void> {
    let end = (): void => undefined
    const interrupted = new Promise<void>((done) => { end = done })
    this.ending.add(end)
    const doing = work()
    doing.catch(() => undefined)
    try { await Promise.race([doing, interrupted]) } finally { this.ending.delete(end) }
    void tab
  }

  private async after(tab: Tab, did: string): Promise<View> {
    const now = await this.settle(tab)
    if (now.dialog !== undefined) return { text: `${did}\nThe page asks: "${now.dialog.message}". Use \`answer\` with yes or no${now.dialog.type === 'prompt' ? ', and `text` for what to write there' : ''}.` }
    const view = await this.viewOf(now, true)
    return { ...view, text: `${did}\n${view.text}` }
  }

  // ── Mouse and keyboard ──

  private async elementOf(tab: Tab, number: number): Promise<{ readonly mark: FoundMark, readonly objectId: string }> {
    const mark = tab.marks[number - 1]
    if (mark === undefined) throw new PageError(tab.marks.length === 0 ? 'Look at the page first, then use its numbers.' : `There is no number ${number}. The numbers go up to ${tab.marks.length}. Look again if the page changed.`)
    const { objectId } = await this.inFrame(mark.frame, `globalThis.__nyxMarks?.[${mark.index}]`, false).catch(() => ({ objectId: undefined }))
    if (typeof objectId !== 'string') throw new PageError(`The page changed, and number ${number} is gone. Look again.`)
    return { mark, objectId }
  }

  private async pointOf(tab: Tab, target: Target): Promise<{ readonly x: number, readonly y: number, readonly name: string }> {
    if (typeof target !== 'number') return { ...target, name: `the point ${Math.round(target.x)},${Math.round(target.y)}` }
    const { mark, objectId } = await this.elementOf(tab, target)
    const before = await this.onElement(mark.frame.session, objectId, POINT) as { x?: number, y?: number, over?: string, isGone?: boolean }
    if (before.isGone === true) throw new PageError(`The page changed, and number ${target} is gone. Look again.`)
    // The page around a frame may still be moving to it.
    await pause(80)
    const point = before.x === undefined ? await this.onElement(mark.frame.session, objectId, POINT) as typeof before : before
    if (point.x === undefined || point.y === undefined) throw new PageError(`Something lies over "${mark.name}"${point.over === undefined || point.over === '' ? '' : `: "${point.over}"`}. Close that first, or press at a point with x and y.`)
    const corner = await this.cornerOf(tab, mark.frame.session, mark.frame.frameId)
    if (corner === undefined) throw new PageError(`Number ${target} isn't shown any more. Look again.`)
    return { x: corner.x + point.x, y: corner.y + point.y, name: `the ${mark.what} "${mark.name}"` }
  }

  private async mouse(tab: Tab, type: string, at: { readonly x: number, readonly y: number }, more: Answer = {}): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, ...more }, tab.session)
    tab.pointer = { x: at.x, y: at.y }
  }

  /** Move there as a hand would, because menus open along the way. */
  private async glide(tab: Tab, to: { readonly x: number, readonly y: number }, buttons = 0, steps = 6): Promise<void> {
    const from = tab.pointer
    for (let i = 1; i <= steps; i += 1) await this.mouse(tab, 'mouseMoved', { x: from.x + (to.x - from.x) * i / steps, y: from.y + (to.y - from.y) * i / steps }, { buttons, ...(buttons === 1 ? { button: 'left' } : {}) })
  }

  private async press(tab: Tab, at: { readonly x: number, readonly y: number }, button: 'left' | 'right' = 'left', count = 1, modifiers = 0): Promise<void> {
    await this.glide(tab, at)
    const buttons = button === 'left' ? 1 : 2
    for (let i = 1; i <= count; i += 1) {
      await this.mouse(tab, 'mousePressed', at, { button, buttons, clickCount: i, modifiers })
      await this.mouse(tab, 'mouseReleased', at, { button, buttons: 0, clickCount: i, modifiers })
    }
  }

  private async keys(tab: Tab, combination: string): Promise<void> {
    for (const event of pressesOf(combination)) await this.send('Input.dispatchKeyEvent', { ...event, nativeVirtualKeyCode: event.windowsVirtualKeyCode }, tab.session)
  }

  /** A new line in a text sends nothing: only Enter as a key of its own does. */
  private async typeText(tab: Tab, text: string, isRich = false): Promise<void> {
    // Key by key, as many pages expect it. A long text goes in as if it was pasted.
    if (text.length > 400) { await this.send('Input.insertText', { text }, tab.session); return }
    for (const sign of text.replace(/\r\n?/g, '\n')) {
      if (sign === '\n' && isRich) await this.keys(tab, 'Shift+Enter')
      else if (/^[\x20-\x7e]$/.test(sign)) await this.keys(tab, sign === ' ' ? 'Space' : sign)
      else await this.send('Input.insertText', { text: sign }, tab.session)
    }
  }

  // ── What she can do ──

  open(owner: string, address: string, isNew = false): Promise<View> {
    return this.step(owner, async () => {
      const text = address.trim()
      const url = URL.parse(/^[a-z][a-z\d+.-]*:/i.test(text) && !/^[\w.-]+:\d+/.test(text) ? text : `https://${text}`)
      if (url === null || !/^https?:$/.test(url.protocol)) throw new PageError('Only web addresses can be opened: http:// or https://.')
      const tab = isNew || this.current.get(owner) === undefined ? await this.newTab(owner) : this.tabFor(owner)
      tab.marks = []
      const { errorText } = await this.send('Page.navigate', { url: url.href }, tab.session, 45_000)
      if (typeof errorText === 'string' && errorText !== '' && errorText !== 'net::ERR_ABORTED') throw new PageError(whyNot(errorText, url.host))
      return this.after(tab, errorText === 'net::ERR_ABORTED' ? 'The address gave a file, and no page.' : `Opened ${url.host}.`)
    })
  }

  look(owner: string, withPicture: boolean): Promise<View> { return this.step(owner, async () => this.viewOf(await this.settleShortly(this.tabFor(owner)), true, 0, withPicture)) }
  readAll(owner: string, from: number): Promise<View> { return this.step(owner, async () => this.viewOf(await this.settleShortly(this.tabFor(owner)), false, Math.max(0, from))) }
  private async settleShortly(tab: Tab): Promise<Tab> { for (const end = Date.now() + 5000; Date.now() < end && tab.isLoading; await pause(100)); return tab }

  click(owner: string, target: Target, how: { readonly button?: 'left' | 'right', readonly count?: number, readonly held?: readonly string[] } = {}): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      const before = this.effectOfPress(owner, target).effect
      const at = await this.pointOf(tab, target)
      // The owner may have thought about it for a while, and a page can put other words on the same button.
      if (typeof target === 'number') {
        const { mark, objectId } = await this.elementOf(tab, target)
        const words = String(await this.onElement(mark.frame.session, objectId, WORDS))
        if (stricter(before, this.effectOfMark(owner, { ...mark, name: words }).effect) !== before) throw new PageError(`The page changed: number ${target} says "${words}" now. Look again.`)
      } else {
        await this.read(tab, true)
        const now = this.effectOfPress(owner, target)
        if (stricter(before, now.effect) !== before) throw new PageError(`The page changed: there is ${now.name} now. Look again.`)
      }
      await this.act(tab, () => this.press(tab, at, how.button, how.count, heldKeys(how.held ?? [])))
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

  drag(owner: string, from: Target, to: Target): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      const start = await this.pointOf(tab, from)
      await this.glide(tab, start)
      await this.mouse(tab, 'mousePressed', start, { button: 'left', buttons: 1, clickCount: 1 })
      // Both ends may not fit on the screen together, so the second one is looked up while the button is held.
      const end = await this.pointOf(tab, to)
      await this.glide(tab, end, 1, 15)
      await this.act(tab, () => this.mouse(tab, 'mouseReleased', end, { button: 'left', buttons: 0, clickCount: 1 }))
      return this.after(tab, `Dragged ${start.name} to ${end.name}.`)
    })
  }

  type(owner: string, text: string, how: { readonly into?: Target, readonly isAdded?: boolean, readonly withEnter?: boolean } = {}): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      let [name, isRich] = ['what has the cursor', false]
      if (how.into !== undefined) {
        const found = typeof how.into === 'number' ? await this.elementOf(tab, how.into) : undefined
        const field = found === undefined ? undefined : await this.onElement(found.mark.frame.session, found.objectId, FIELD) as { isText: boolean, isRich: boolean, isPassword: boolean, isEmpty: boolean, isDate: boolean }
        if (field?.isDate === true && found !== undefined) {
          const value = await this.onElement(found.mark.frame.session, found.objectId, SET, [text])
          return this.after(tab, value === '' ? `"${found.mark.name}" didn't take "${text}". Write a date as 2026-12-31, and a time as 18:30.` : `Set "${found.mark.name}" to ${String(value)}.`)
        }
        // On a button, a space would press it.
        if (field?.isText === false) throw new PageError(`"${found?.mark.name ?? ''}" is no field for text.`)
        const at = await this.pointOf(tab, how.into)
        name = at.name
        isRich = field?.isRich === true
        await this.press(tab, at)
        if (how.isAdded !== true && field?.isEmpty !== true) { await this.keys(tab, 'Control+A'); if (text === '') await this.keys(tab, 'Delete') }
      }
      await this.act(tab, async () => { await this.typeText(tab, text, isRich); if (how.withEnter === true) await this.keys(tab, 'Enter') })
      return this.after(tab, `Typed into ${name}${how.withEnter === true ? ' and pressed Enter' : ''}.`)
    })
  }

  key(owner: string, combination: string, times = 1): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      await this.act(tab, async () => { for (let i = 0; i < Math.max(1, Math.min(50, times)); i += 1) await this.keys(tab, combination) })
      return this.after(tab, `Pressed ${combination}${times > 1 ? ` ${times} times` : ''}.`)
    })
  }

  /** A number of screens, down or up, at the mouse or over something that scrolls by itself. */
  scroll(owner: string, screens: number, at?: Target): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      const { cssLayoutViewport: port = {} } = await this.send('Page.getLayoutMetrics', {}, tab.session)
      const [width, height] = [Number(port.clientWidth) || 1280, Number(port.clientHeight) || 800]
      const point = at === undefined ? { x: width / 2, y: height / 2 } : await this.pointOf(tab, at)
      await this.mouse(tab, 'mouseMoved', point)
      await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: 0, deltaY: Math.max(-50, Math.min(50, screens)) * height * 0.85 }, tab.session)
      await pause(350)
      return this.viewOf(tab, true)
    })
  }

  choose(owner: string, number: number, wanted: readonly string[]): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      const { mark, objectId } = await this.elementOf(tab, number)
      const answer = await this.onElement(mark.frame.session, objectId, CHOOSE, [wanted]) as { isNone?: boolean, missing?: string, options?: string[], chosen?: string[] }
      if (answer.isNone === true) throw new PageError(`"${mark.name}" isn't a plain list. Press it, look, and press the choice.`)
      if (answer.missing !== undefined) throw new PageError(`"${mark.name}" has no choice "${answer.missing}". It has: ${answer.options?.join(' | ') ?? ''}`)
      return this.after(tab, `Set "${mark.name}" to "${answer.chosen?.join('", "') ?? ''}".`)
    })
  }

  upload(owner: string, paths: readonly string[], number?: number): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      if (paths.length === 0 || paths.length > 20) throw new PageError('Name one to twenty files of your workspace.')
      const files: string[] = []
      for (const path of paths) { const { name, content } = await this.options.workspace().take(path, LARGEST_FILE); files.push(await this.handOver(name, content)) }
      let where: { readonly session: string, readonly params: Answer } | undefined
      if (number !== undefined) {
        const { mark, objectId } = await this.elementOf(tab, number)
        if (mark.what === 'file field') where = { session: mark.frame.session, params: { objectId } }
        else { tab.chooser = undefined; const at = await this.pointOf(tab, number); await this.act(tab, () => this.press(tab, at)); for (let i = 0; i < 30 && tab.chooser === undefined; i += 1) await pause(100) }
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
      if (what === 'list' || tab === undefined) return { text: tabs.length === 0 ? 'No page is open.' : tabs.map((item, i) => `${i + 1}. "${cut(item.title, 100)}" ${cut(item.url, 200)}${item.targetId === this.current.get(owner) ? ' (you are here)' : ''}`).join('\n') }
      if (what === 'go') { this.current.set(owner, tab.targetId); await this.toFront(tab); return this.viewOf(this.tabFor(owner), true) }
      await this.send('Target.closeTarget', { targetId: tab.targetId }, '')
      this.forget(tab.targetId)
      if (this.tabsOf(owner).length === 0) return { text: 'Closed. No page is open any more.' }
      await this.toFront(this.tabFor(owner))
      return this.viewOf(this.tabFor(owner), true)
    })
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

  wait(owner: string, seconds: number, text?: string): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      const end = Date.now() + Math.max(1, Math.min(60, seconds)) * 1000
      let isThere = false
      while (Date.now() < end && !isThere) { await pause(500); if (text !== undefined) isThere = (await this.read(tab, false)).text.toLowerCase().includes(text.toLowerCase()) }
      const view = await this.viewOf(this.tabFor(owner), true)
      return text === undefined ? view : { ...view, text: `${isThere ? `"${text}" is there.` : `"${text}" didn't come.`}\n${view.text}` }
    })
  }

  answer(owner: string, isYes: boolean, text?: string): Promise<View> {
    const answer = async (): Promise<View> => {
      const tab = this.tabFor(owner)
      if (tab.dialog === undefined) throw new PageError('The page asks nothing.')
      tab.dialog = undefined
      await this.send('Page.handleJavaScriptDialog', { accept: isYes, ...(text === undefined ? {} : { promptText: text }) }, tab.session)
      return this.after(tab, `Answered ${isYes ? 'yes' : 'no'}.`)
    }
    return this.step(owner, answer)
  }

  // ── Logins ──

  /** What a sign-in here would use, without anything secret. For the question to the owner. */
  loginFor(owner: string, id?: string): { readonly host: string, readonly login: SavedLogin | undefined, readonly isKnownPage: boolean } {
    const tab = this.tabs.get(this.current.get(owner) ?? '')
    const host = hostOf(tab?.url ?? '')
    const all = this.logins.list()
    const login = id === undefined ? all.find(item => this.logins.isFor(item, URL.parse(tab?.url ?? '')?.hostname ?? '')) : all.find(item => item.id === id)
    return { host, login, isKnownPage: login !== undefined && this.logins.isFor(login, URL.parse(tab?.url ?? '')?.hostname ?? '') }
  }

  /**
   * Fill a saved login into the page. It goes only into fields of a page of its own site, with nothing of another site
   * around them, and she never sees it.
   */
  signIn(owner: string, id?: string): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      const { host, login } = this.loginFor(owner, id)
      if (login === undefined) throw new LoginError(`There is no saved login for ${host}. The owner can add one in the app under Settings, Website sign-ins. Or hand the page over to them with \`hand_over\`.`)
      const { frame, fields } = await this.loginFrame(tab, false, url => this.isPageOf(login, url))
      const { password, code } = this.logins.secrets(login.id)
      const filled: string[] = []
      const values: [string, string, boolean][] = []
      if (fields.hasUser && login.user !== '') values.push(['user', login.user, false])
      if (fields.passwords > 0 && password !== '') values.push(['password[0]', password, true])
      if (fields.hasCode && code !== undefined) values.push(['code', code, true])
      if (fields.hasCode && code === undefined && values.length === 0) throw new LoginError('The page asks for a code, and there is no authenticator key saved for this login. A code by mail you may find in the mailbox. Otherwise hand the page over to the owner with `hand_over`.')
      if (values.length === 0) throw new LoginError('There is no field for a user name or a password on this page. Go to the page where one signs in.')
      const secrets: string[] = []
      for (const [name, value, isSecret] of values) {
        const { objectId } = await this.inFrame(frame, `globalThis.__nyxLogin?.${name}`, false)
        if (typeof objectId !== 'string') throw new PageError('The page changed in the meantime. Try again.')
        if (isSecret) { const type = await this.onElement(frame.session, objectId, NOTE_FILLED); if (name !== 'code' && type !== 'password') throw new LoginError('The field shows what is typed, so the password stays out of it.'); secrets.push(objectId) }
        await this.onElement(frame.session, objectId, SET, [value])
        await this.send('DOM.focus', { objectId }, frame.session).catch(() => undefined)
        filled.push(name === 'user' ? 'the user name' : name === 'code' ? 'the code' : 'the password')
      }
      await this.act(tab, () => this.keys(tab, 'Enter'))
      const now = await this.settle(tab)
      await pause(1500)
      // What wasn't sent must not stay there.
      for (const objectId of secrets) await this.onElement(frame.session, objectId, CLEAR).catch(() => undefined)
      const view = await this.viewOf(now, true)
      return { ...view, text: `Filled in ${filled.join(' and ')} for ${login.site} and pressed Enter. Look whether it worked. If the page wants another step, such as a code, use \`sign_in\` again. At a check for humans, use \`hand_over\`.\n${view.text}` }
    })
  }

  /** Make a password for a new account, save it, and fill it in. She never sees it. */
  newLogin(owner: string, user: string): Promise<View> {
    return this.step(owner, async () => {
      const tab = this.tabFor(owner)
      const site = siteOf(tab.url)
      const { frame, fields } = await this.loginFrame(tab, true, url => siteOf(url) === site)
      if (fields.passwords === 0) throw new LoginError('There is no field for a password on this page yet. Go to the page where a new account gets one.')
      const old = this.logins.list().find(login => login.site === site && login.user === user)
      if (old !== undefined && old.isHers !== true) throw new LoginError(`The owner saved a login for ${user} at ${site} already. A new password would take its place, so use \`sign_in\`, or another name for the new account.`)
      const password = makePassword()
      const login = this.logins.save({ ...(old === undefined ? {} : { id: old.id }), site, user, password, isHers: true })
      for (let i = 0; i < Math.min(3, fields.passwords); i += 1) {
        const { objectId } = await this.inFrame(frame, `globalThis.__nyxLogin?.password[${i}]`, false)
        if (typeof objectId !== 'string' || await this.onElement(frame.session, objectId, NOTE_FILLED) !== 'password') continue
        await this.onElement(frame.session, objectId, SET, [password])
      }
      const view = await this.viewOf(tab, true)
      return { ...view, text: `Made a password for ${user} at ${site}, saved it for later sign-ins (login ${login.id}), and filled it in. Nothing is sent yet: fill in the rest and press the button.\n${view.text}` }
    })
  }

  private isPageOf(login: SavedLogin, url: string): boolean {
    const page = URL.parse(url)
    return page !== null && (page.protocol === 'https:' || page.hostname === 'localhost') && this.logins.isFor(login, page.hostname)
  }

  /** The frame with the fields of a sign-in. The page itself and every frame around it must belong to the login's site too. */
  private async loginFrame(tab: Tab, isNew: boolean, isRight: (url: string) => boolean): Promise<{ readonly frame: FrameAt, readonly fields: { hasUser: boolean, passwords: number, hasCode: boolean } }> {
    let best: { frame: FrameAt, fields: { hasUser: boolean, passwords: number, hasCode: boolean } } | undefined
    let stranger = ''
    for (const frame of await this.framesOf(tab)) {
      const answer = await this.inFrame(frame, `${LOGIN_FIELDS}(${String(isNew)})`).catch(() => undefined)
      const fields = answer?.value as { page: string, around: string[], hasUser: boolean, passwords: number, hasCode: boolean } | undefined
      if (fields === undefined || (fields.passwords === 0 && !fields.hasCode && !fields.hasUser)) continue
      // The page itself says where it is, because it may have moved since the frames were listed. Its fields are gone when it moves on.
      const foreign = [fields.page, ...fields.around, ...frame.parents].find(url => !isRight(url))
      if (foreign !== undefined) { stranger ||= foreign; continue }
      if (best === undefined || (best.fields.passwords === 0 && fields.passwords > 0)) best = { frame, fields }
    }
    if (best !== undefined) return best
    if (stranger !== '') throw new LoginError(`The fields belong to ${hostOf(stranger) || 'a page without an address'}, and this login isn't for that page${stranger.startsWith('http:') ? ' without https' : ''}. Nothing was filled in.`)
    throw new LoginError('There is no field for a user name or a password on this page. Go to the page where one signs in.')
  }

  // ── What a step does to others, for the question to the owner ──

  /** The thing at a number or a point, as she last saw it. */
  private lastSeen(owner: string, target: Target | undefined): FoundMark | undefined {
    const tab = this.tabs.get(this.current.get(owner) ?? '')
    if (tab === undefined || target === undefined) return undefined
    if (typeof target === 'number') return tab.marks[target - 1]
    return tab.marks.filter(mark => target.x >= mark.x && target.x <= mark.x + mark.width && target.y >= mark.y && target.y <= mark.y + mark.height)
      .toSorted((a, b) => a.width * a.height - b.width * b.height)[0]
  }

  effectOfPress(owner: string, target: Target | undefined): StepEffect {
    const mark = this.lastSeen(owner, target)
    return { ...this.effectOfMark(owner, mark), host: mark?.host ?? this.siteFor(owner) }
  }

  private effectOfMark(owner: string, mark: FoundMark | undefined): Omit<StepEffect, 'host'> {
    if (mark === undefined) return { effect: undefined, name: '' }
    const name = `${mark.what} "${mark.name}"`
    if (/field|choice/.test(mark.what)) return { effect: undefined, name }
    const said = effectOf(mark.name)
    // A tick sends nothing yet. Only one that agrees to something counts by itself, or one that is a button in disguise.
    if (/^(?:checkbox|radio|option)$/.test(mark.what)) return { effect: said === 'accounts' || (said === 'money' && /\bnow\b|place|jetzt|ngay|立即/i.test(mark.name)) ? said : undefined, name }
    // A link to a page is only a way there, unless it says that it does more.
    if (said === 'messages' && mark.what === 'link' && mark.href?.startsWith('http') === true && !/\b(?:unsubscribe|delete|confirm)\b/i.test(mark.name)) return { effect: undefined, name }
    // Whatever stands on it: this button hands over what was filled in.
    const byForm = mark.isSender === true ? this.effectOfForm(owner, mark) : undefined
    return { effect: stricter(said, byForm), name }
  }

  private effectOfForm(owner: string, mark: FoundMark): Effect | undefined {
    if (mark.posts !== true) return undefined
    return this.tabs.get(this.current.get(owner) ?? '')?.marks.some(item => item.isCard === true && item.host === mark.host) === true ? 'money' : 'messages'
  }

  /** Enter in a field sends the form around it. Without a form it may be a chat, where Enter sends what was typed. */
  effectOfEnter(owner: string, target: Target | undefined): StepEffect {
    const tab = this.tabs.get(this.current.get(owner) ?? '')
    const mark = this.lastSeen(owner, target) ?? tab?.marks.find(item => item.isActive === true && item.what.includes('field')) ?? tab?.marks.find(item => item.sends !== undefined && item.what.includes('field'))
    const host = mark?.host ?? this.siteFor(owner)
    if (mark === undefined || !mark.what.includes('field')) return { effect: undefined, name: '', host }
    if (mark.sends === undefined) return { effect: mark.isSearch === true ? undefined : 'messages', name: `Enter in "${mark.name}"`, host }
    return { effect: stricter(effectOf(mark.sends, mark.isSearch === true && mark.posts !== true), mark.isSearch === true ? undefined : this.effectOfForm(owner, mark)), name: `Enter in "${mark.name}", which is "${mark.sends}"`, host }
  }

  /** Enter and Space press the button that the keyboard is on. */
  effectOfKey(owner: string, key: string, target: Target | undefined): StepEffect {
    const tab = this.tabs.get(this.current.get(owner) ?? '')
    const [name = ''] = key.toLowerCase().split('+').slice(-1)
    const on = tab?.marks.filter(mark => mark.isActive === true && !mark.what.includes('field')) ?? []
    const host = on[0]?.host ?? this.siteFor(owner)
    if (target === undefined && on.length > 0 && /^(?:enter|return|space| ?)$/.test(name)) return on.map(mark => ({ ...this.effectOfMark(owner, mark), host })).reduce((one, other) => stricter(one.effect, other.effect) === one.effect ? one : other)
    return /^(?:enter|return)$/.test(name) ? this.effectOfEnter(owner, target) : { effect: undefined, name: '', host }
  }

  /** Yes to what the page asks does what it asks about. */
  effectOfYes(owner: string): StepEffect {
    const message = this.tabs.get(this.current.get(owner) ?? '')?.dialog?.message
    return { effect: effectOf(message ?? ''), name: message === undefined ? '' : `the question "${message}"`, host: this.siteFor(owner) }
  }

  /** The place that text goes to: a page can hold a field of another site. */
  siteOfTarget(owner: string, target: Target | undefined): string {
    const tab = this.tabs.get(this.current.get(owner) ?? '')
    return this.lastSeen(owner, target)?.host ?? tab?.marks.find(mark => mark.isActive === true && mark.what.includes('field'))?.host ?? this.siteFor(owner)
  }

  /** Whether this page may show what is meant for the owner alone: they signed in here, took it in hand, or saved a login for it. */
  isOwnersPage(owner: string): boolean {
    const name = URL.parse(this.addressFor(owner))?.hostname ?? ''
    return this.ownersSites.has(name) || this.logins.list().some(login => login.isHers !== true && this.logins.isFor(login, name))
  }

  addressFor(owner: string): string { return this.tabs.get(this.current.get(owner) ?? '')?.url ?? '' }
  siteFor(owner: string): string { return hostOf(this.tabs.get(this.current.get(owner) ?? '')?.url ?? '') }

  // ── The owner's own hands ──

  /** The owner has this conversation's page in hand until the work is done. */
  async inOwnersHands<T>(owner: string, work: () => Promise<T>): Promise<T> {
    await this.step(owner, async () => { this.tabFor(owner); this.inHand = owner })
    try { return await work() } finally {
      this.inHand = undefined
      for (const tab of this.tabsOf(owner)) this.ownersSites.add(URL.parse(tab.url)?.hostname ?? '')
      await this.usualSize()
    }
  }

  private shownTab(): Tab | undefined {
    const inHand = this.inHand === undefined ? undefined : this.tabs.get(this.current.get(this.inHand) ?? '')
    return inHand ?? [...this.tabs.values()].filter(tab => tab.owner !== '').toSorted((a, b) => b.usedAt - a.usedAt)[0] ?? [...this.tabs.values()][0]
  }

  /** What the page shows, for the owner's own eyes. On a phone the page takes the phone's size, so that it can be read. */
  async frame(size?: { readonly width: number, readonly height: number }): Promise<Frame> {
    await this.line()
    const tab = this.shownTab() ?? await this.newTab('owner')
    // Nothing is drawn while the page waits for an answer.
    const { dialog } = tab
    if (dialog !== undefined) return { mimeType: 'image/jpeg', dataBase64: '', url: tab.url, title: tab.title, width: 0, height: 0, dialog, tab: tab.targetId }
    await this.toFront(tab)
    if (size !== undefined && this.inHand !== undefined) await this.sizeFor(tab, size)
    const main = (await this.framesOf(tab))[0]
    const [across, down] = main === undefined ? [] : (await this.inFrame(main, '[innerWidth, innerHeight]')).value as number[]
    const { data } = await this.send('Page.captureScreenshot', { format: 'jpeg', quality: 65, captureBeyondViewport: false }, tab.session)
    return { mimeType: 'image/jpeg', dataBase64: String(data), url: tab.url, title: tab.title, width: across ?? 1280, height: down ?? 800, tab: tab.targetId }
  }

  private async sizeFor(tab: Tab, { width, height }: { readonly width: number, readonly height: number }): Promise<void> {
    // Again when the phone was turned, but not for the height alone, which also changes with its keyboard.
    if (this.phone?.targetId === tab.targetId && Math.abs(this.phone.width - width) < 20) return
    this.phone = { width, targetId: tab.targetId }
    await this.send('Emulation.setDeviceMetricsOverride', { width: Math.max(320, Math.min(1600, Math.round(width))), height: Math.max(400, Math.min(1400, Math.round(height))), deviceScaleFactor: 1.5, mobile: false }, tab.session)
  }

  private async usualSize(): Promise<void> {
    const tab = this.tabs.get(this.phone?.targetId ?? '')
    this.phone = undefined
    if (tab !== undefined) await this.send('Emulation.clearDeviceMetricsOverride', {}, tab.session).catch(() => undefined)
  }

  /** A press, a move or a word of the owner. Nothing of it is written down anywhere. */
  async input(input: OwnerInput): Promise<void> {
    await this.line()
    // What the owner does belongs to the page that they saw, and another one may have come to the front.
    const tab = this.tabs.get(input.tab ?? '')
    if (tab === undefined || (this.inHand !== undefined && tab.owner !== this.inHand)) throw new PageError('This page is gone. Look again.')
    if (tab !== this.shownTab()) await this.toFront(tab)
    const at = { x: Number(input.x) || 0, y: Number(input.y) || 0 }
    switch (input.kind) {
      case 'click': await this.act(tab, () => this.press(tab, at, input.button === 'right' ? 'right' : 'left', input.count === 2 ? 2 : 1)); break
      case 'down': await this.mouse(tab, 'mouseMoved', at); await this.mouse(tab, 'mousePressed', at, { button: 'left', buttons: 1, clickCount: 1 }); break
      case 'move': await this.mouse(tab, 'mouseMoved', at, { button: 'left', buttons: 1 }); break
      case 'up': await this.act(tab, () => this.mouse(tab, 'mouseReleased', at, { button: 'left', buttons: 0, clickCount: 1 })); break
      case 'wheel': await this.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...at, deltaX: Number(input.deltaX) || 0, deltaY: Number(input.deltaY) || 0 }, tab.session); break
      case 'text': await this.act(tab, () => this.typeText(tab, String(input.text ?? '').slice(0, 5000))); break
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
        if (url !== null && /^https?:$/.test(url.protocol)) await this.send('Page.navigate', { url: url.href }, tab.session, 45_000)
        break
      }
      case 'answer': if (tab.dialog !== undefined) { tab.dialog = undefined; await this.send('Page.handleJavaScriptDialog', { accept: input.isYes === true, ...(input.text === undefined ? {} : { promptText: input.text }) }, tab.session) } break
      default: throw new PageError('Her browser doesn\'t know this.')
    }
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
  /** The page that the owner saw, as `frame` named it. */
  readonly tab?: string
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
function fromDoor(door: string, path: string, body?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: doorSocket(door), path, method: body === undefined ? 'GET' : 'PUT', headers: { host: 'browser', ...(body === undefined ? {} : { 'content-length': body.length }) }, timeout: 60_000 }, (answer) => {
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

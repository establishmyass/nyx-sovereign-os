/**
 * Walls for her programs on a computer without a container, built with Bubblewrap. The same worker as in the container
 * runs behind them, and the app speaks with it over the same sockets and believes it just as little.
 * @module @nyx-os/workspace/walls
 */

import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { connect, createServer as listenPlain, type AddressInfo, type Server as PlainServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Inward } from '../door/inward.ts'
import { serveProgram, startBuiltIn, type Wrapped } from '../door/programs.ts'
import { resolveTimeoutMs } from '../jobs.ts'
import { DoorWorkspace } from '../remote.ts'
import type { AllowedFolder, DoorStatus, WorkspaceView } from '../types.ts'
import { SOCKETS, envFor, fileOf, wallsAround, whyNotFolder, type Sight } from './bwrap.ts'
import { openNet, type NetOptions } from './net.ts'
import { INWARD_PORT } from './ports.ts'

export { whyNotFolder } from './bwrap.ts'

const TO_TRY_MS = 20_000
/** After so many ends in a row, the reason is no accident. */
const MOST_ENDS = 5

export interface WallOptions extends NetOptions {
  readonly root: string
  /** Where Nyx keeps memory, keys and the owner's sign-in. What her programs install lies beside them, in a folder of its own. */
  readonly homeDir: string
  /** The folders of the owner that they may see. Asked at each start. */
  readonly folders?: () => readonly AllowedFolder[]
  /** Only tests change it. */
  readonly bwrap?: string
}

/** After a power cut or a hard stop, the folder with the sockets is still there. The programs behind those walls ended with the app. */
function clearLeftovers(): void {
  for (const name of readdirSync(tmpdir())) {
    const pid = Number(/^nyx-walls-(\d+)-\w+$/.exec(name)?.[1])
    if (!Number.isSafeInteger(pid) || pid === process.pid) continue
    try { process.kill(pid, 0) } catch (error) {
      if ((error as { code?: unknown }).code === 'ESRCH') try { rmSync(join(tmpdir(), name), { recursive: true, force: true }) } catch { /* It belongs to somebody else. */ }
    }
  }
}

/** Walls can't stand here, and the words say why. */
export class NoWallsError extends Error {}

export class WalledWorkspace extends DoorWorkspace {
  private readonly options: WallOptions
  private readonly bwrap: string
  /** The folder with the sockets on this side. */
  private readonly sockets: string
  private readonly servers: (Server | PlainServer)[] = []
  private readonly isolated = new Set<ChildProcess>()
  private worker: ChildProcess | undefined
  private boot = ''
  private problem = 'They are being built.'
  /** Which folder is hers. Another one in its place isn't behind the walls, and what she writes would be nowhere. */
  private rootId: number | undefined
  private ends = 0
  private isOver = false

  /** Build them, and try to get through. It fails with the reason when they don't hold. */
  static async open(options: WallOptions): Promise<WalledWorkspace> {
    if (process.platform !== 'linux') throw new NoWallsError('Workspace isolation requires Linux.')
    const bwrap = options.bwrap ?? ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'].find(path => existsSync(path))
    if (bwrap === undefined) throw new NoWallsError('Bubblewrap isn\'t installed here. It is the package "bubblewrap" of your system.')
    const why = whyNotFolder(resolve(options.root), options.homeDir, { isWorkspace: true })
    if (why !== undefined) throw new NoWallsError(`${why} Set a dedicated folder with NYX_WORKSPACE.`)
    clearLeftovers()
    const sockets = mkdtempSync(join(tmpdir(), `nyx-walls-${process.pid}-`))
    const workspace = new WalledWorkspace({ ...options, root: realpathSync(options.root) }, bwrap, sockets)
    try {
      await workspace.build()
      return workspace
    } catch (error) {
      await workspace.close()
      throw error
    }
  }

  private constructor(options: WallOptions, bwrap: string, sockets: string) {
    super({ root: options.root, door: join(sockets, 'door') })
    this.options = options
    this.bwrap = bwrap
    this.sockets = sockets
  }

  override describe(): WorkspaceView { return { kind: 'walls', problem: this.trouble() } }

  private trouble(): string {
    if (this.problem !== '') return this.problem
    try { if (statSync(this.root).ino === this.rootId) return '' } catch { /* It is gone, or its disk is. */ }
    return 'The workspace folder isn\'t where it was. Put it back, and start Nyx again.'
  }

  /** A folder of hers beside her memory: what her programs or one plugin installed and keep. */
  private placeFor(...name: string[]): string {
    const path = join(this.options.homeDir, 'programs', ...name)
    mkdirSync(path, { recursive: true, mode: 0o700 })
    return realpathSync(path)
  }

  private async build(): Promise<void> {
    for (const name of ['door', 'worker', 'etc']) mkdirSync(join(this.sockets, name), { mode: 0o700 })
    const { uid, gid } = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 }
    writeFileSync(join(this.sockets, 'etc', 'passwd'), `nyx:x:${uid}:${gid}::${this.placeFor('hers')}:/bin/bash\n`)
    writeFileSync(join(this.sockets, 'etc', 'group'), `nyx:x:${gid}:\n`)
    writeFileSync(join(this.sockets, 'etc', 'hosts'), '127.0.0.1 localhost nyx\n::1 localhost\n')
    // The owner's own name isn't there, and without any Git takes no commit. A project's own settings count more.
    writeFileSync(join(this.sockets, 'etc', 'gitconfig'), '[user]\n\tname = Nyx\n\temail = nyx@localhost\n')

    const inward = new Inward()
    await this.listen(openNet({ ...this.options, inward: join(this.sockets, 'inward.sock') }), 'net.sock')
    await this.listen(listenPlain((near) => { inward.take(near) }), 'inward.sock')
    await this.tryOut()
    await this.listen(createServer((req, res) => {
      if (req.method === 'GET' && req.url?.startsWith('/status') === true) { res.end(JSON.stringify(this.now())); return }
      if (req.method === 'POST' && req.url?.startsWith('/forget') === true) {
        const name = new URL(req.url, 'http://keeper').searchParams.get('name') ?? ''
        try {
          if (/^[a-z0-9_]{1,32}$/.test(name)) rmSync(join(this.options.homeDir, 'programs', 'plugins', name), { recursive: true, force: true })
        } catch { res.writeHead(500) }
        res.end('{}')
        return
      }
      res.writeHead(404)
      res.end()
    }).on('upgrade', (req, line, head) => {
      if (req.url?.startsWith('/program') === true) void serveProgram(line, head, name => this.forPlugin(name))
      else if (req.url?.startsWith('/inward') === true) inward.offer(line)
      else line.destroy()
    }), join('door', 'keeper.sock'))
    await this.listen(listenPlain({ allowHalfOpen: true }, (app) => {
      // Only the socket of the worker. A program behind the walls could put a link there, to a socket of another program.
      const path = join(this.sockets, 'worker', 'work.sock')
      if (lstatSync(path, { throwIfNoEntry: false })?.isSocket() !== true) { app.destroy(); return }
      const inside = connect({ path, allowHalfOpen: true })
      app.on('error', () => { inside.destroy() })
      inside.on('error', () => { app.destroy() })
      app.on('close', () => { inside.destroy() })
      inside.on('close', () => { app.destroy() })
      app.pipe(inside).pipe(app)
    }), join('door', 'work.sock'))
    await this.startWorker()
    await this.look()
  }

  private async listen(server: Server | PlainServer, name: string): Promise<void> {
    this.servers.push(server)
    await new Promise<void>((done, failed) => { server.once('error', failed).listen(join(this.sockets, name), done) })
    chmodSync(join(this.sockets, name), 0o600)
  }

  private now(): DoorStatus {
    const problem = this.trouble()
    let freeBytes = 0
    try { const { bavail, bsize } = statfsSync(this.root); freeBytes = bavail * bsize } catch { /* The folder is gone. */ }
    return { isSeparate: problem === '' && this.worker !== undefined, problem, boot: this.boot, freeBytes, packages: [], inward: INWARD_PORT }
  }

  /** What her own programs see: their workspace, their home, and the folders that the owner allowed. */
  private sight(): Sight {
    const { homeDir, folders } = this.options
    // Between two starts, a link can have come in the place of a folder. Then it isn't the one that the owner allowed.
    const allowed = (folders?.() ?? []).filter(({ path, mayChange }) => whyNotFolder(path, homeDir, { mayChange }) === undefined && realpathSync(path) === path)
    return { folder: this.root, own: [this.placeFor('hers'), this.root], folders: allowed, run: this.sockets }
  }

  /** The program of a plugin gets a folder of its own, and sees neither her files nor another plugin. */
  private forPlugin(name: string): { readonly folder: string, readonly env: Record<string, string>, readonly wrap: (program: Wrapped) => ReturnType<typeof wallsAround> } {
    if (!this.isSeparate()) throw new Error('The workspace isn\'t apart from the rest of this computer right now, so no other program starts there.')
    const folder = this.placeFor('plugins', name)
    return { folder, env: envFor(folder), wrap: program => wallsAround(this.bwrap, { folder, own: [folder], run: this.sockets }, program) }
  }

  /** Try to get through, as one of her programs would. A wall that nobody has tried is none. */
  private async tryOut(): Promise<void> {
    const { homeDir } = this.options
    const canary = join(homeDir, `.behind-the-walls-${randomBytes(6).toString('hex')}`)
    const listener = listenPlain((line) => { line.destroy() })
    writeFileSync(canary, '')
    try {
      await new Promise<void>((done, failed) => { listener.once('error', failed).listen(0, '127.0.0.1', done) })
      const words = [fileOf('./try-out'), String((listener.address() as AddressInfo).port), canary, join(homeDir, 'settings.json'), join(homeDir, '.master.key'), join(this.sockets, 'door')]
      const said = await this.runOnce({ command: process.execPath, args: words, env: envFor(this.placeFor('hers')) })
      if (said !== 'closed') throw new NoWallsError(`Workspace restrictions don't hold here: they could reach ${said.slice(0, 200)}.`)
    } finally {
      listener.close()
      rmSync(canary, { force: true })
    }
  }

  private runOnce(program: Wrapped): Promise<string> {
    return new Promise((done, failed) => {
      const child = startBuiltIn(wallsAround(this.bwrap, this.sight(), program))
      let [said, problem] = ['', '']
      child.stdout?.on('data', (chunk: Buffer) => { said += chunk.toString() })
      child.stderr?.on('data', (chunk: Buffer) => { problem = (problem + chunk.toString()).slice(-500) })
      const timer = setTimeout(() => { child.kill('SIGKILL') }, TO_TRY_MS)
      child.once('error', (error) => { clearTimeout(timer); failed(new NoWallsError(`Bubblewrap can't start: ${error.message}`)) })
      child.once('close', (code) => {
        clearTimeout(timer)
        if (code === 0) done(said.trim())
        else failed(new NoWallsError(`Bubblewrap can't build walls here: ${problem.trim().split('\n').at(-1) || `it ended with ${code ?? 'a signal'}`}`))
      })
    })
  }

  private async startWorker(): Promise<void> {
    const socket = join(this.sockets, 'worker', 'work.sock')
    rmSync(socket, { force: true })
    this.boot = randomBytes(12).toString('hex')
    this.rootId = statSync(this.root).ino
    const env = { ...envFor(this.placeFor('hers')), NYX_WORKER_SOCKET: `${SOCKETS}/worker/work.sock`, NYX_WORKER_BOOT: this.boot, NYX_WORKER_ROOT: this.root }
    const child = startBuiltIn(wallsAround(this.bwrap, { ...this.sight(), hasWorker: true }, { command: process.execPath, args: [fileOf('../door/worker')], env }))
    this.worker = child
    let said = ''
    // Nothing that it says is believed. Its last words only say why it doesn't start.
    child.stdout?.resume()
    child.stderr?.on('data', (chunk: Buffer) => { said = (said + chunk.toString()).slice(-500) })
    child.on('error', (error) => { said = error.message })
    const over = new Promise<void>((done) => { child.once('exit', () => { done() }); child.once('error', () => { done() }) })
    void over.then(() => {
      if (this.worker !== child || this.isOver) return
      this.worker = undefined
      this.ends += 1
      if (this.ends >= MOST_ENDS) { this.problem = `The workspace ends again and again: ${said.trim().split('\n').at(-1) ?? ''}`; return }
      setTimeout(() => { if (!this.isOver && this.worker === undefined) void this.startWorker().catch((error: unknown) => { this.problem = error instanceof Error ? error.message : String(error) }) }, 1000).unref()
    })
    const isThere = (): boolean => lstatSync(socket, { throwIfNoEntry: false })?.isSocket() === true
    for (let i = 0; i < 400 && !isThere() && this.worker === child; i += 1) await new Promise((again) => { setTimeout(again, 25) })
    if (!isThere()) throw new NoWallsError(`The workspace doesn't start behind its walls. ${said.trim().split('\n').at(-1) ?? ''}`.trim())
    this.problem = ''
    setTimeout(() => { if (this.worker === child) this.ends = 0 }, 60_000).unref()
  }

  /** No inside.ts, worker socket, proxy, owner mounts or persistent program home. */
  async runOffline(args: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted()
    if (args.background === true || args.network === true) throw new Error('Expected an offline foreground command.')
    if (this.isOver || !this.now().isSeparate) throw new NoWallsError('The isolated workspace is unavailable.')
    const input = JSON.stringify(args)
    const env = Object.fromEntries(Object.entries(envFor('/tmp')).filter(([key]) => !/proxy/i.test(key)))
    const child = startBuiltIn(wallsAround(this.bwrap, {
      folder: this.root, own: [this.root], run: this.sockets, offline: true,
    }, { command: process.execPath, args: [fileOf('./offline')], env }))
    this.isolated.add(child)
    const stop = (): void => { child.kill('SIGKILL') }
    const timer = setTimeout(stop, resolveTimeoutMs(args) + 5000).unref()
    signal?.addEventListener('abort', stop, { once: true })
    try {
      return await new Promise<unknown>((done, fail) => {
        let reply = ''
        child.on('error', fail)
        child.stdin?.on('error', () => { /* close reports an unsuccessful launch */ })
        child.stderr?.resume()
        child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
          if (reply.length + chunk.length > 1024 * 1024) { stop(); return }
          reply += chunk
        })
        child.once('close', code => {
          if (signal?.aborted) { fail(signal.reason); return }
          if (code === 0) {
            try { done(JSON.parse(reply)); return } catch { /* incomplete reply */ }
          }
          fail(new NoWallsError('Offline command interrupted or unavailable. Inspect workspace changes before retrying.'))
        })
        child.stdin?.end(input)
      })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      this.isolated.delete(child)
    }
  }

  /** The owner allowed other folders. The walls are built anew around them, and what ran behind them ends. */
  async rebuild(): Promise<void> {
    for (const child of this.isolated) child.kill('SIGKILL')
    const before = this.worker
    this.worker = undefined
    before?.kill('SIGKILL')
    await this.startWorker()
    await this.look()
  }

  override async close(): Promise<void> {
    this.isOver = true
    for (const child of this.isolated) child.kill('SIGKILL')
    await super.close()
    this.worker?.kill('SIGKILL')
    this.worker = undefined
    for (const server of this.servers) { if ('closeAllConnections' in server) server.closeAllConnections(); server.close() }
    rmSync(this.sockets, { recursive: true, force: true })
  }
}

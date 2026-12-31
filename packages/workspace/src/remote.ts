/**
 * The workspace in a container of its own. The app talks to it through a socket and believes nothing that comes back:
 * a program in there may have taken it over.
 * @module @nyx-os/workspace/remote
 */

import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { request, type IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { basename, join } from 'node:path'
import { PassThrough, Readable, Transform, type Duplex } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { approve, changeIntent, changePath, inspect } from './change.ts'
import { resolveTimeoutMs } from './jobs.ts'
import { isInsidePath, readFrames, writeFrames } from './door/frames.ts'
import { END, OUT, readParts, writeWanted, type Wanted } from './door/line.ts'
import { keepWorkspaceFiles } from './files.ts'
import type { DoorStatus, FileChange, FileChangeGuard, FileChangeState, InsideAddress, JobName, KeptFile, OpenFile, ProgramToStart, RunningProgram, Workspace, WorkspaceAddress, WorkspaceFile, WorkspaceView } from './types.ts'

const MAX_ANSWER = 8_000_000
/** How long the app believes what the container said about itself. */
const FRESH_MS = 45_000
const LOOK_MS = 15_000
/** So many programs can come to the app at the same moment without waiting for a line. */
const LINES_IN_WAIT = 4
const MOST_LINES = 100
/** The containers come from one image build, so this file is at the same place in hers. */
const TAKE_FILES = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './door/take-files.ts' : './door/take-files.js', import.meta.url))

export class WorkspaceAwayError extends Error {
  constructor(why: string, unsent = false) {
    const outcome = unsent ? 'The request was not sent, so nothing was done.' : 'The result is unknown. Check the workspace before repeating the action.'
    super(`The workspace doesn't answer (${why}). ${outcome} See nyx logs workspace on the server.`)
  }
}

class RestartedError extends Error {}

interface Ask {
  readonly socket: 'work' | 'keeper' | 'offline'
  readonly directory?: string
  readonly method?: 'GET' | 'POST'
  readonly path: string
  readonly query?: Readonly<Record<string, string>>
  readonly body?: Buffer | string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal | undefined
  /** Keep the way open in both directions after the answer. */
  readonly isLine?: boolean
}

async function readAll(answer: IncomingMessage, most: number): Promise<Buffer> {
  mustEnd(answer, 60_000, 120_000)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of answer as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > most) { answer.destroy(); throw new Error('The workspace answered with more than fits.') }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** An answer that has begun must also go on and come to an end. */
function mustEnd(answer: IncomingMessage, idleMs: number, totalMs: number): IncomingMessage {
  const stop = (): void => { answer.destroy(new WorkspaceAwayError('it stopped in the middle of its answer')) }
  answer.setTimeout(idleMs, stop)
  const timer = setTimeout(stop, totalMs)
  answer.once('close', () => { clearTimeout(timer) })
  return answer
}

/** Lets through as many bytes as were announced, and no more. */
const onlyFirst = (size: number): Transform => {
  let left = size
  return new Transform({ transform(chunk: Buffer, _encoding, done) { const part = chunk.subarray(0, left); left -= part.length; done(null, part) } })
}

/** The program at the other end of a line. */
function onLine(line: Socket, wanted: Wanted): RunningProgram {
  const [stdout, stderr] = [new PassThrough(), new PassThrough()]
  line.on('error', () => undefined)
  line.write(writeWanted(wanted))
  const listen = async (): Promise<{ readonly code: number, readonly problem?: string }> => {
    try {
      for await (const { kind, bytes } of readParts(line as AsyncIterable<Buffer>)) {
        if (kind === END) {
          const { code, problem } = JSON.parse(bytes.toString('utf8')) as { code?: unknown, problem?: unknown }
          return { code: Number(code) || 0, ...(problem === undefined ? {} : { problem: String(problem).slice(0, 1000) }) }
        }
        // The next part waits until somebody has taken this one, and in the end the program waits too.
        await new Promise((taken) => { (kind === OUT ? stdout : stderr).write(bytes, taken) })
      }
    } catch { /* Somebody let go of the line. */ }
    return { code: 137, problem: 'The workspace ended the program of this plugin. It starts again the next time.' }
  }
  return {
    stdin: line, stdout, stderr,
    kill: () => { line.destroy() },
    ended: listen().then(async (end) => {
      line.destroy()
      stdout.end()
      stderr.end()
      // Its last words have to be heard before its end is.
      await new Promise(setImmediate)
      return end
    }),
  }
}

export class DoorWorkspace implements Workspace {
  readonly root: string
  private readonly door: string
  private readonly timer: NodeJS.Timeout | undefined
  private last: { readonly status: DoorStatus, readonly at: number } | undefined
  private looking: Promise<void> | undefined

  constructor(address: WorkspaceAddress & { readonly door: string }, options: { readonly watches?: boolean } = {}) {
    this.root = address.root
    this.door = address.door
    if (options.watches === false) return
    void this.look()
    this.timer = setInterval(() => { void this.look() }, LOOK_MS)
    this.timer.unref()
  }

  get address(): WorkspaceAddress { return { root: this.root, door: this.door } }

  protected ask({ socket, directory, method = 'GET', path, query = {}, body, timeoutMs = 120_000, signal, isLine = false }: Ask): Promise<IncomingMessage> {
    const socketPath = join(directory ?? this.door, `${socket}.sock`)
    return new Promise((resolve, reject) => {
      // Only the socket itself. A link could lead to another program of the server.
      if (lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket() !== true) { reject(new WorkspaceAwayError('it isn\'t there', true)); return }
      const req = request({
        // The same socket path can front a different worker after a change of permissions.
        // Never reuse a pooled stream connected under the previous grants.
        agent: false, socketPath, method, path: `${path}?${new URLSearchParams(query).toString()}`,
        headers: { host: 'workspace', 'x-nyx-boot': this.last?.status.boot ?? '', ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }), ...(isLine ? { connection: 'upgrade', upgrade: 'nyx-program' } : {}) },
        ...(signal === undefined ? {} : { signal }),
      }, (answer) => {
        // Only until the answer begins, because a large file may take long.
        clearTimeout(timer)
        resolve(answer)
      })
      const timer = setTimeout(() => { req.destroy(new WorkspaceAwayError('it took too long')) }, timeoutMs)
      if (isLine) req.once('upgrade', (answer, line, head) => { clearTimeout(timer); line.unshift(head); resolve(answer) })
      req.on('error', (error) => { clearTimeout(timer); reject(error instanceof WorkspaceAwayError || signal?.aborted === true ? error : new WorkspaceAwayError(String((error as { code?: unknown }).code ?? error.message))) })
      req.end(body)
    })
  }

  /** Ask the container how it is. */
  look(): Promise<void> {
    this.looking ??= (async () => {
      try {
        const said = JSON.parse((await readAll(await this.ask({ socket: 'keeper', path: '/status', timeoutMs: 5000 }), 1_000_000)).toString('utf8')) as Partial<DoorStatus>
        this.last = {
          at: Date.now(),
          status: { isSeparate: said.isSeparate === true, problem: String(said.problem ?? '').slice(0, 500), boot: String(said.boot ?? '').slice(0, 100), freeBytes: Number(said.freeBytes) || 0, packages: Array.isArray(said.packages) ? said.packages.slice(0, 2000).map(String) : [], inward: Number(said.inward) || 0 },
        }
      } catch {
        this.last = undefined
      }
    })().finally(() => { this.looking = undefined })
    return this.looking
  }

  get status(): DoorStatus | undefined { return this.last !== undefined && Date.now() - this.last.at < FRESH_MS ? this.last.status : undefined }

  isSeparate(): boolean { return this.status?.isSeparate === true }

  describe(): WorkspaceView { return { kind: 'container', problem: this.status?.problem ?? 'It doesn\'t answer right now.' } }

  private async work(ask: Omit<Ask, 'socket'>): Promise<IncomingMessage> {
    if (this.status === undefined) await this.look()
    const wasSeparate = this.isSeparate()
    const once = async (): Promise<IncomingMessage> => {
      const answer = await this.ask({ socket: 'work', ...ask })
      if (answer.statusCode !== 409) return answer
      answer.resume()
      throw new RestartedError()
    }
    try {
      return await once()
    } catch (error) {
      if (!(error instanceof RestartedError)) throw error
      // Another container than the one that the owner's rules were read for. It goes on only when nothing got worse.
      await this.look()
      if (wasSeparate && !this.isSeparate()) throw new WorkspaceAwayError('it started again and isn\'t apart from the rest any more')
      return await once().catch((again: unknown) => { throw again instanceof RestartedError ? new WorkspaceAwayError('it is starting') : again })
    }
  }

  private async json(ask: Omit<Ask, 'socket'>): Promise<Record<string, unknown>> {
    const answer = await this.work(ask)
    return this.parseReply(answer)
  }

  protected async parseReply(answer: IncomingMessage): Promise<Record<string, unknown>> {
    const raw = (await readAll(answer, MAX_ANSWER)).toString('utf8')
    let said: unknown
    try { said = JSON.parse(raw) } catch { throw new WorkspaceAwayError(`its answer was ${answer.statusCode ?? 0}`) }
    if (typeof said !== 'object' || said === null) throw new WorkspaceAwayError('its answer makes no sense')
    const { error } = said as { error?: unknown }
    if (answer.statusCode !== 200) throw new Error(String(error ?? 'It didn\'t work.').slice(0, 4000))
    return said as Record<string, unknown>
  }

  inspectChange(change: FileChange, signal?: AbortSignal): Promise<FileChangeState> {
    return inspect(this.root, change, async () => (await this.json({ path: '/change/observe', query: { path: change.path }, signal })).current, signal)
  }

  async run(job: JobName, args: Readonly<Record<string, unknown>>, signal?: AbortSignal, guard?: FileChangeGuard): Promise<unknown> {
    if (guard !== undefined) {
      signal?.throwIfAborted()
      const path = changePath(this.root, args.path)
      changeIntent(job, args, path)
      const query = { name: job }
      // These endpoints are deliberately distinct from /job. An older worker must reject a
      // guarded request, never interpret it as permission for an ordinary write.
      const preview = await this.json({ method: 'POST', path: '/change/plan', query, body: JSON.stringify(args), signal })
      const change = approve(this.root, job, args, preview, guard, signal)
      if (!change) return { ok: true, recovered: true, path }
      const response = await this.json({ method: 'POST', path: '/change/commit', query, body: JSON.stringify({ args, change }), signal })
      const result = response.result as { ok?: boolean, path?: string } | undefined
      if (result?.ok !== true || result.path !== path) throw new WorkspaceAwayError('the file change was not confirmed')
      return result
    }
    const limit = job === 'bash_exec' && args.background !== true ? resolveTimeoutMs(args) + 20_000 : 120_000
    return (await this.json({ method: 'POST', path: '/job', query: { name: job }, body: JSON.stringify(args), timeoutMs: limit, signal })).result
  }

  /** The network of the container may stand open or not: a program is further away from her memory there than here. */
  async startProgram({ folder, ...wanted }: ProgramToStart): Promise<RunningProgram> {
    if (folder !== undefined && existsSync(folder) && readdirSync(folder).length > 0) await this.bringFiles(wanted.name, folder)
    return onLine(await this.line(), wanted)
  }

  async forgetProgram(name: string): Promise<void> {
    const answer = await this.ask({ socket: 'keeper', method: 'POST', path: '/forget', query: { name } })
    answer.resume()
    if (answer.statusCode !== 200) throw new Error('The workspace couldn\'t remove what this program kept. Try it again in a minute.')
  }

  /** The app opens each line itself and leaves it there, because nothing leads from there to here. */
  serveInside(answer: (line: Duplex) => void): InsideAddress | undefined {
    const port = this.status?.inward ?? 0
    if (port === 0) return undefined
    let isOver = false
    const open = new Set<Socket>()
    const offer = async (): Promise<void> => {
      while (!isOver) {
        // A program that only opens lines must not take every one that the app can have.
        const line = open.size >= MOST_LINES ? undefined : await this.line('/inward').catch(() => undefined)
        if (line === undefined) { await new Promise((again) => { setTimeout(again, 2000).unref() }); continue }
        open.add(line)
        line.once('close', () => { open.delete(line) })
        line.on('error', () => undefined)
        const first = await new Promise<Buffer | undefined>((heard) => { line.once('data', heard); line.once('close', () => { heard(undefined) }); if (isOver) line.destroy() })
        if (first === undefined) continue
        // Whoever answers has to listen before the first words come once more.
        line.pause()
        answer(line)
        line.unshift(first)
        line.resume()
      }
    }
    for (let i = 0; i < LINES_IN_WAIT; i += 1) void offer()
    return { address: `http://127.0.0.1:${port}`, close: () => { isOver = true; for (const line of open) line.destroy() } }
  }

  private async line(path = '/program'): Promise<Socket> {
    const answer = await this.ask({ socket: 'keeper', method: 'POST', path, timeoutMs: 15_000, isLine: true })
    if (answer.statusCode !== 101) { answer.destroy(); throw new WorkspaceAwayError(`its answer was ${answer.statusCode ?? 0}`) }
    return answer.socket
  }

  /** The files of a plugin whose program ran beside her before. The plugin's own user writes them down. The old ones stay, for the case that the owner lets it run beside her again. */
  private async bringFiles(name: string, folder: string): Promise<void> {
    const taker = onLine(await this.line(), { name, command: 'node', args: [TAKE_FILES], env: {} })
    let said = ''
    taker.stdout.resume()
    taker.stderr.on('data', (chunk: Buffer) => { said = (said + chunk.toString()).slice(-1000) })
    // It has them already when it ends without listening.
    await pipeline(Readable.from(writeFrames(keepWorkspaceFiles(folder))), taker.stdin, { end: false }).catch(() => undefined)
    const { code, problem } = await taker.ended
    if (code !== 0) throw new Error(`The files of this plugin could not be brought into the workspace, so it didn't start. ${problem ?? said.trim().split('\n').at(-1) ?? ''}`.trim())
  }

  async save(folder: string, name: string, content: Buffer): Promise<string> {
    const { path } = await this.json({ method: 'POST', path: '/save', query: { folder, name }, body: content })
    // The name is the app's own, with a number before it when it was taken.
    const [place, plain] = [`${folder.replace(/\/+$/, '')}/`.replace(/^\.?\//, ''), basename(name).replace(/^\.+/, '') || 'file']
    const number = String(path).startsWith(place) && String(path).endsWith(plain) ? String(path).slice(place.length, -plain.length) : '?'
    if (!/^(?:\d{1,6} )?$/.test(number)) throw new WorkspaceAwayError('it saved the file under another name')
    return `${place}${number}${plain}`
  }

  async makeFolder(path: string): Promise<void> { await this.json({ method: 'POST', path: '/folder', query: { path } }) }

  async take(path: string, most: number): Promise<{ readonly name: string, readonly content: Buffer }> {
    const answer = await this.work({ path: '/take', query: { path, most: String(most) } })
    // Why is for the container to say, and a program there could say anything.
    if (answer.statusCode !== 200) { answer.destroy(); throw new Error(`"${path}" can't be taken from the workspace. It isn't there, it is no file of the workspace, or it is too large.`) }
    return { name: basename(path), content: await readAll(answer, most) }
  }

  async open(path: string): Promise<OpenFile | undefined> {
    const answer = await this.work({ path: '/open', query: { path } })
    const size = Number(answer.headers['content-length'])
    if (answer.statusCode !== 200 || !Number.isSafeInteger(size) || size < 0) { answer.resume(); return undefined }
    const content = mustEnd(answer, 120_000, 3_600_000).pipe(onlyFirst(size)).pipe(new PassThrough())
    answer.on('error', error => content.destroy(error))
    content.on('close', () => { answer.destroy() })
    return { name: nameOf(answer), size, content }
  }

  async list(limit: number = 100): Promise<WorkspaceFile[]> {
    const { files } = await this.json({ path: '/list', query: { limit: String(limit) } })
    return (Array.isArray(files) ? files : []).slice(0, limit).map(file => file as Record<string, unknown>).filter(file => isInsidePath(file.path))
      .map(file => ({ path: String(file.path), size: Number(file.size) || 0, changedAt: Number(file.changedAt) || 0 }))
  }

  async* keep(): AsyncGenerator<KeptFile, number> {
    const answer = await this.work({ path: '/keep' })
    if (answer.statusCode !== 200) throw new WorkspaceAwayError(`its answer was ${answer.statusCode ?? 0}`)
    mustEnd(answer, 60_000, 3_600_000)
    try { return yield* readFrames(answer as AsyncIterable<Buffer>) } finally { answer.destroy() }
  }

  async close(): Promise<void> { clearInterval(this.timer) }
}

function nameOf(answer: IncomingMessage): string {
  let name = 'file'
  try { name = decodeURIComponent(String(answer.headers['x-name'] ?? '')) } catch { /* It isn't written as it should be. */ }
  // A name for the owner's phone or for a mail, so nothing that leads somewhere or hides its end.
  return name.replace(/[/\\\p{Cc}\p{Cf}]/gu, '_').slice(0, 200) || 'file'
}

/** Only deployments with a separate, networkless worker advertise this capability.
 * Neither a restart nor a missing socket may reroute a job to the online worker. */
export class SplitDoorWorkspace extends DoorWorkspace {
  constructor(address: { root: string, door: string }, private readonly offlineDoor: string) {
    super(address)
  }

  async runOffline(args: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
    if (args.background === true || args.network === true) throw new Error('Expected an offline foreground command.')
    const answer = await this.ask({
      socket: 'offline', directory: this.offlineDoor, method: 'POST', path: '/offline',
      body: JSON.stringify(args), timeoutMs: resolveTimeoutMs(args) + 20_000, signal,
    })
    return (await this.parseReply(answer)).result
  }
}

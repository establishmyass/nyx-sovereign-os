/**
 * The workspace in a container of its own. The app talks to it through a socket and believes nothing that comes back:
 * a program in there may have taken it over.
 * @module @nyx-os/workspace/remote
 */

import { lstatSync } from 'node:fs'
import { request, type IncomingMessage } from 'node:http'
import { basename, join } from 'node:path'
import { PassThrough, Transform } from 'node:stream'
import { isInsidePath, readFrames } from './door/frames.ts'
import type { DoorStatus, JobName, KeptFile, OpenFile, Workspace, WorkspaceAddress, WorkspaceFile } from './types.ts'

const MAX_ANSWER = 8_000_000
/** How long the app believes what the container said about itself. */
const FRESH_MS = 45_000
const LOOK_MS = 15_000

export class WorkspaceAwayError extends Error {
  constructor(why: string) {
    super(`Her workspace doesn't answer (${why}), so nothing was done. It may be starting. If it stays away, the owner sees why on the server with: nyx logs workspace`)
  }
}

class RestartedError extends Error {}

interface Ask {
  readonly socket: 'work' | 'keeper'
  readonly method?: 'GET' | 'POST'
  readonly path: string
  readonly query?: Readonly<Record<string, string>>
  readonly body?: Buffer | string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal | undefined
}

async function readAll(answer: IncomingMessage, most: number): Promise<Buffer> {
  mustEnd(answer, 60_000, 120_000)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of answer as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > most) { answer.destroy(); throw new Error('Her workspace answered with more than fits.') }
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

  private ask({ socket, method = 'GET', path, query = {}, body, timeoutMs = 120_000, signal }: Ask): Promise<IncomingMessage> {
    const socketPath = join(this.door, `${socket}.sock`)
    return new Promise((resolve, reject) => {
      // Only the socket itself. A link could lead to another program of the server.
      if (lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket() !== true) { reject(new WorkspaceAwayError('it isn\'t there')); return }
      const req = request({
        socketPath, method, path: `${path}?${new URLSearchParams(query).toString()}`,
        headers: { host: 'workspace', 'x-nyx-boot': this.last?.status.boot ?? '', ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }) },
        ...(signal === undefined ? {} : { signal }),
      }, (answer) => {
        // Only until the answer begins, because a large file may take long.
        clearTimeout(timer)
        resolve(answer)
      })
      const timer = setTimeout(() => { req.destroy(new WorkspaceAwayError('it took too long')) }, timeoutMs)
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
          status: { isSeparate: said.isSeparate === true, problem: String(said.problem ?? '').slice(0, 500), boot: String(said.boot ?? '').slice(0, 100), freeBytes: Number(said.freeBytes) || 0, packages: Array.isArray(said.packages) ? said.packages.slice(0, 2000).map(String) : [] },
        }
      } catch {
        this.last = undefined
      }
    })().finally(() => { this.looking = undefined })
    return this.looking
  }

  get status(): DoorStatus | undefined { return this.last !== undefined && Date.now() - this.last.at < FRESH_MS ? this.last.status : undefined }

  isSeparate(): boolean { return this.status?.isSeparate === true }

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
    const raw = (await readAll(answer, MAX_ANSWER)).toString('utf8')
    let said: unknown
    try { said = JSON.parse(raw) } catch { throw new WorkspaceAwayError(`its answer was ${answer.statusCode ?? 0}`) }
    if (typeof said !== 'object' || said === null) throw new WorkspaceAwayError('its answer makes no sense')
    const { error } = said as { error?: unknown }
    if (answer.statusCode !== 200) throw new Error(String(error ?? 'It didn\'t work.').slice(0, 4000))
    return said as Record<string, unknown>
  }

  async run(job: JobName, args: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> {
    const limit = job === 'bash_exec' ? Math.max(1000, Math.min(600_000, Number(args.timeoutMs ?? 60_000) || 60_000)) + 20_000 : 120_000
    return (await this.json({ method: 'POST', path: '/job', query: { name: job }, body: JSON.stringify(args), timeoutMs: limit, signal })).result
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
    if (answer.statusCode !== 200) { answer.destroy(); throw new Error(`"${path}" can't be taken from her workspace. It isn't there, it is no file of the workspace, or it is too large.`) }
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

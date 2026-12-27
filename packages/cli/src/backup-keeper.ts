/**
 * A backup every night on her server, and a copy for the owner to keep somewhere else.
 * @module @nyx-os/cli/backup-keeper
 */

import { randomBytes } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readdirSync, rmSync, statSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream'
import { Worker } from 'node:worker_threads'
import type { WorkspaceAddress } from '@nyx-os/workspace'
import type { NyxAuthService } from '@nyx-os/auth'
import { readBoundedBody, writeJson, type Disposer, type NyxHttpServer, type SettingsStore } from '@nyx-os/kernel'
import { isTheirOwn, type BackupResult } from './backup.ts'

const HOUR = 3_600_000
const KEPT = 7
/** Between three and five in the morning. A server that is off at night makes it up as soon as it can. */
const QUIET_HOURS = [3, 4]
const MIN_PASSPHRASE = 12

export interface BackupKeeperOptions {
  readonly homeDir: string
  readonly workspace: WorkspaceAddress
  readonly http: NyxHttpServer
  readonly auth: NyxAuthService
  readonly settings: SettingsStore
  readonly timeZone: () => string
  /** How often she looks whether it is time. 0 for never. */
  readonly intervalMs: number
  readonly tell: (problem: string) => void
}

export class BackupKeeper {
  private readonly options: BackupKeeperOptions
  private readonly folder: string
  private readonly disposers: Disposer[] = []
  private readonly copies = new Map<string, { readonly principalId: string, readonly path: string, readonly timer: ReturnType<typeof setTimeout> }>()
  private working: Promise<BackupResult> | undefined
  private worker: Worker | undefined
  private isStopped = false

  constructor(options: BackupKeeperOptions) {
    this.options = options
    this.folder = join(options.homeDir, 'backups')
    const { http } = options
    if (options.intervalMs > 0) {
      const timer = setInterval(() => { void this.look() }, options.intervalMs)
      timer.unref()
      this.disposers.push(() => { clearInterval(timer) })
    }
    this.disposers.push(
      http.register({ kind: 'exact', method: 'GET', path: '/api/backup', auth: 'required', handler: (_req, res) => { writeJson(res, 200, { ok: true, ...this.status() }) } }),
      http.register({
        kind: 'exact', method: 'POST', path: '/api/backup/copy', auth: 'required',
        handler: async (req, res) => {
          const principal = http.principalOf(req)
          const raw = await readBoundedBody(req, 16_384)
          let body: Record<string, unknown> = {}
          try { body = JSON.parse(raw?.toString('utf8') ?? '') as Record<string, unknown> } catch { /* Refused below. */ }
          const [passphrase, password, code] = [body.passphrase, body.password, body.code].map(value => typeof value === 'string' ? value : '')
          try {
            if ((passphrase ?? '').trim().length < MIN_PASSPHRASE) throw new Error(`Choose a passphrase of at least ${MIN_PASSPHRASE} characters.`)
            // It holds every key, so an unlocked phone alone is not enough.
            if (options.auth.isSetUp) await options.auth.confirmOwner(req, password ?? '', code ?? '')
            if (principal === undefined || !options.auth.isCurrent(principal)) throw new Error('Sign in again to make a copy.')
            writeJson(res, 200, { ok: true, ...await this.makeCopy(passphrase ?? '', principal.id) })
          } catch (error) {
            // Never 401: the app would take that for "signed out" and forget what it keeps.
            const status = error instanceof Error && 'status' in error && typeof error.status === 'number' && error.status !== 401 ? error.status : 403
            writeJson(res, status, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
      }),
      http.register({
        kind: 'exact', method: 'GET', path: '/api/backup/copy', auth: 'required',
        handler: (req, res, url) => {
          const id = url.searchParams.get('id') ?? ''
          const copy = this.copies.get(id)
          // A different signed-in device should not learn whether this copy exists.
          if (copy === undefined || copy.principalId !== http.principalOf(req)?.id || !existsSync(copy.path)) { writeJson(res, 404, { ok: false, error: 'This copy is gone. Make another one.' }); return }
          res.writeHead(200, {
            'content-type': 'application/octet-stream', 'content-length': statSync(copy.path).size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
            'content-disposition': `attachment; filename="nyx-${new Date().toISOString().slice(0, 10)}.nyxbak"`,
          })
          pipeline(createReadStream(copy.path), res, () => undefined)
        },
      }),
    )
  }

  /** Only the program that serves the owner may do this, not another one beside it. */
  tidy(): void {
    // What a stop in the middle left behind.
    if (existsSync(this.folder)) for (const name of readdirSync(this.folder)) if (/^(?:\.nyx-backup-|copy-)/.test(name)) rmSync(join(this.folder, name), { recursive: true, force: true })
  }

  private list(): { readonly path: string, readonly at: number, readonly size: number }[] {
    if (!existsSync(this.folder)) return []
    return readdirSync(this.folder).filter(name => /^nyx-[\dT-]+Z\.nyxbak$/.test(name)).map((name) => { const path = join(this.folder, name); const { mtimeMs, size } = statSync(path); return { path, at: mtimeMs, size } }).sort((a, b) => b.at - a.at)
  }

  status(): { readonly last?: { readonly at: number, readonly size: number }, readonly count: number, readonly problem: string, readonly isWithoutFolder: boolean } {
    const all = this.list()
    const problem = this.options.settings.get('backupProblem')
    return { ...(all[0] === undefined ? {} : { last: { at: all[0].at, size: all[0].size } }), count: all.length, problem: typeof problem === 'string' ? problem : '', isWithoutFolder: isTheirOwn(this.options.homeDir, this.options.workspace) }
  }

  /** Make one when it is time. */
  async look(now: number = Date.now()): Promise<boolean> {
    const age = now - (this.list()[0]?.at ?? 0)
    const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: this.options.timeZone(), hour: 'numeric', hourCycle: 'h23' }).format(now))
    if (this.working !== undefined || age < 20 * HOUR || (age < 30 * HOUR && !QUIET_HOURS.includes(hour))) return false
    try {
      const { isWithoutFiles } = await this.make(now)
      if (isWithoutFiles) throw new Error('The last backup holds her memory, chats and settings, but not her files, because her workspace didn\'t answer.')
      this.options.settings.set('backupProblem', '')
      return true
    } catch (error) {
      if (this.isStopped) return false
      const problem = error instanceof Error ? error.message : String(error)
      // Once is enough. The app shows it for as long as it lasts.
      if (this.options.settings.get('backupProblem') !== problem) this.options.tell(problem)
      this.options.settings.set('backupProblem', problem)
      return false
    }
  }

  async make(now: number = Date.now()): Promise<BackupResult> {
    const result = await this.write({ outPath: join(this.folder, `nyx-${new Date(now).toISOString().slice(0, 19).replace(/:/g, '-')}Z.nyxbak`) })
    for (const old of this.list().slice(KEPT)) rmSync(old.path, { force: true })
    return result
  }

  private async makeCopy(passphrase: string, principalId: string): Promise<{ readonly id: string, readonly size: number, readonly leftOut: number }> {
    const id = randomBytes(24).toString('base64url')
    const path = join(this.folder, `copy-${id}.nyxbak`)
    const { bytes, leftOut, isWithoutFiles } = await this.write({ outPath: path, passphrase })
    if (isWithoutFiles) { rmSync(path, { force: true }); throw new Error('Her workspace doesn\'t answer right now, and a copy without her files would be only half of it. Try again in a minute.') }
    // An hour is enough to save it.
    const timer = setTimeout(() => { this.drop(id) }, HOUR)
    timer.unref()
    this.copies.set(id, { principalId, path, timer })
    return { id, size: bytes, leftOut }
  }

  private drop(id: string): void {
    const copy = this.copies.get(id)
    if (copy === undefined) return
    clearTimeout(copy.timer)
    this.copies.delete(id)
    rmSync(copy.path, { force: true })
  }

  private write(input: { readonly outPath: string, readonly passphrase?: string }): Promise<BackupResult> {
    if (this.working !== undefined) return Promise.reject(new Error('A backup is being made right now. Try again in a minute.'))
    mkdirSync(this.folder, { recursive: true, mode: 0o700 })
    // A full disk would stop everything else too.
    const { bavail, bsize } = statfsSync(this.folder)
    if (bavail * bsize < 200_000_000 + 3 * (this.list()[0]?.size ?? 0)) return Promise.reject(new Error('There is too little free space on her server for a backup.'))
    const work = new Promise<BackupResult>((resolve, reject) => {
      const file = import.meta.url.endsWith('.ts') ? './backup-worker.ts' : './backup-worker.js'
      const worker = new Worker(new URL(file, import.meta.url), { workerData: { homeDir: this.options.homeDir, workspace: this.options.workspace, ...input } })
      this.worker = worker
      worker.once('message', ({ result, problem }: { result?: BackupResult, problem?: string }) => { if (result === undefined) reject(new Error(problem)); else resolve(result) })
      worker.once('error', reject)
      worker.once('exit', () => { reject(new Error('The backup stopped in the middle.')) })
    }).finally(() => { this.working = undefined })
    this.working = work
    return work
  }

  async stop(): Promise<void> {
    this.isStopped = true
    for (const dispose of this.disposers.splice(0)) dispose()
    // A server that has to stop has only seconds. What is unfinished has no name yet, and goes away at the next start.
    await this.worker?.terminate()
    await this.working?.catch(() => undefined)
    for (const id of this.copies.keys()) this.drop(id)
  }
}

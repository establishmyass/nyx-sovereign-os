/**
 * The work of her tools, done where her files are. The same code runs in the container and on a computer without one.
 * @module @nyx-os/workspace/jobs
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { editAnswer, hitsIn, readAnswer, writeAnswer, type Hit } from './answers.ts'
import { Output, endGroup, runCommand } from './commands.ts'
import { askData, assertReadOnlySql } from './data-query.ts'
import { extractDocumentText, isBinaryDocument } from './doc-extract.ts'
import { doGit } from './git-ops.ts'
import { assertSafeFilePath, buildLoginShellArgs, buildSanitizedChildEnv } from './sandbox.ts'
import type { JobName } from './types.ts'

const MOST_TO_READ = 50_000_000

export interface JobOptions {
  readonly root: string
  /** Folders that no tool opens, wherever the workspace lies. */
  readonly hidden?: readonly string[]
  /** What programs see of the settings of this computer. */
  readonly env?: NodeJS.ProcessEnv
}

type Args = Readonly<Record<string, unknown>>

interface Program {
  readonly command: string
  readonly child: ChildProcess
  readonly startedAt: number
  readonly stdout: Output
  readonly stderr: Output
  exitCode: number | null
}

function searchFolder(
  root: string,
  query: string,
  most: number,
  checkPath: (candidate: string) => string,
): Hit[] {
  const hits: Hit[] = []
  const folders = [root]
  const visitedDirs = new Set<string>()
  for (let folder = folders.pop(); folder !== undefined && hits.length < most; folder = folders.pop()) {
    let safeFolder: string
    try {
      safeFolder = checkPath(folder)
    } catch {
      continue
    }
    if (visitedDirs.has(safeFolder)) continue
    visitedDirs.add(safeFolder)
    let entries
    try { entries = readdirSync(safeFolder, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (hits.length >= most) break
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist' || entry.name === '.nyx-jobs') continue
      const candidate = join(safeFolder, entry.name)
      let safePath: string
      try {
        safePath = checkPath(candidate)
      } catch {
        continue
      }
      if (entry.isDirectory()) { folders.push(safePath); continue }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue
      try {
        const st = statSync(safePath)
        if (st.isDirectory()) { folders.push(safePath); continue }
        if (!st.isFile() || st.size > 512_000) continue
        hits.push(...hitsIn(safePath, readFileSync(safePath, 'utf8'), query).slice(0, most - hits.length))
      } catch { /* It can't be read, or it went away. */ }
    }
  }
  return hits
}

const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const JOBS_DIR = '.nyx-jobs'
const MAX_BG_LOG_BYTES = 4 * 1024 * 1024

export function resolveTimeoutMs(args: Args): number {
  const fromSeconds = typeof args.timeoutSeconds === 'number' && Number.isFinite(args.timeoutSeconds) && args.timeoutSeconds > 0
    ? Math.round(args.timeoutSeconds * 1000) : undefined
  const raw = fromSeconds ?? (Number(args.timeoutMs ?? 60_000) || 60_000)
  return Math.max(1000, Math.min(600_000, raw))
}

export class WorkspaceJobs {
  private readonly options: JobOptions
  private readonly programs = new Map<string, Program>()
  private count = 0

  constructor(options: JobOptions) { this.options = options }

  private get env(): NodeJS.ProcessEnv { return this.options.env ?? buildSanitizedChildEnv(process.env) }

  private place(value: unknown, otherwise = '.'): string {
    const path = this.safe(resolve(this.options.root, text(value) || otherwise))
    const about = statSync(path, { throwIfNoEntry: false })
    // A pipe or a device has no end, so whoever reads one waits for ever.
    if (about !== undefined && !about.isFile() && !about.isDirectory()) throw new Error('This is a pipe or a device, and no file.')
    return path
  }
  private safe(path: string): string {
    const { root, hidden } = this.options
    return assertSafeFilePath(path, root, hidden === undefined ? {} : { hidden })
  }

  async run(job: JobName, args: Args, signal?: AbortSignal): Promise<unknown> {
    switch (job) {
      case 'bash_exec': return this.command(args, signal)
      case 'process_manage': return this.program(args)
      case 'fs_read': return this.read(args)
      case 'fs_write': return this.write(args)
      case 'fs_edit': return this.edit(args)
      case 'fs_list': return this.list(args)
      case 'fs_search': {
        const path = this.place(args.path)
        const most = Math.max(1, Math.min(200, Number(args.maxHits ?? 50) || 50))
        return {
          path,
          hits: searchFolder(path, String(args.query ?? ''), most, candidate => this.safe(candidate)),
        }
      }
      case 'git_ops': return doGit(this.place(args.cwd), args, this.env, signal)
      case 'data_query': {
        assertReadOnlySql(String(args.sql ?? ''))
        return askData({ ...args, ...(text(args.filePath) === '' ? {} : { filePath: this.place(args.filePath) }) }, signal)
      }
      default: throw new Error(`Nobody knows how to do "${String(job)}".`)
    }
  }

  private async command(args: Args, signal?: AbortSignal): Promise<unknown> {
    if (args.background === true) {
      return this.program({ op: 'start', command: args.command, cwd: args.cwd })
    }
    const cwd = this.place(args.cwd)
    return runCommand('bash', buildLoginShellArgs(cwd, String(args.command ?? '')), {
      cwd,
      env: this.env,
      timeoutMs: resolveTimeoutMs(args),
      spillDir: join(this.options.root, JOBS_DIR),
      spillRelativeDir: JOBS_DIR,
      ...(signal === undefined ? {} : { signal }),
    })
  }

  private program(args: Args): unknown {
    const op = text(args.op) || 'list'
    if (op === 'start') {
      const command = text(args.command)
      if (command === '') throw new Error('Say which command to start.')
      const cwd = this.place(args.cwd)
      const id = `proc_${++this.count}`
      const child = spawn('bash', buildLoginShellArgs(cwd, command), { cwd, env: this.env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
      const program: Program = { command, child, startedAt: Date.now(), stdout: new Output(), stderr: new Output(), exitCode: null }
      let logPath: string | undefined
      let logAbs: string | undefined
      let loggedBytes = 0
      try {
        const dir = join(this.options.root, JOBS_DIR)
        mkdirSync(dir, { recursive: true })
        logPath = `${JOBS_DIR}/${id}.log`
        logAbs = join(dir, `${id}.log`)
        writeFileSync(logAbs, '', 'utf8')
      } catch { logPath = undefined; logAbs = undefined }
      const appendLog = (chunk: Buffer | string): void => {
        if (!logAbs || loggedBytes >= MAX_BG_LOG_BYTES) return
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
        const slice = buf.length + loggedBytes <= MAX_BG_LOG_BYTES ? buf : buf.subarray(0, MAX_BG_LOG_BYTES - loggedBytes)
        loggedBytes += slice.length
        try { writeFileSync(logAbs, slice, { flag: 'a' }) } catch { /* ignore */ }
      }
      child.stdout.on('data', (chunk: Buffer) => { program.stdout.add(chunk); appendLog(chunk) })
      child.stderr.on('data', (chunk: Buffer) => { program.stderr.add(chunk); appendLog(chunk) })
      child.on('error', (error) => { program.stderr.add(error.message); appendLog(error.message); program.exitCode = 127 })
      child.on('exit', (code) => { program.exitCode = code ?? 137 })
      this.programs.set(id, program)
      for (const [old, { exitCode }] of this.programs) if (this.programs.size > 50 && exitCode !== null) this.programs.delete(old)
      return { ok: true, id, pid: child.pid ?? null, command, running: true, ...(logPath ? { logPath } : {}) }
    }
    if (op === 'list') return { processes: [...this.programs].map(([id, { command, child, startedAt, exitCode }]) => ({ id, pid: child.pid ?? null, command, startedAt, exitCode })) }
    const id = text(args.id)
    const program = this.programs.get(id)
    if (program === undefined) return { ok: false, error: `There is no program "${id}". See op list.` }
    if (op === 'logs') return { ok: true, id, exitCode: program.exitCode, stdout: program.stdout.text, stderr: program.stderr.text }
    if (op === 'kill') { endGroup(program.child, 'SIGTERM'); return { ok: true, id, killed: true } }
    return { ok: false, error: `There is no op "${op}".` }
  }

  private read(args: Args): unknown {
    const path = this.place(args.path, '')
    if (statSync(path).size > MOST_TO_READ) throw new Error('This file is too large to read as a whole. Take a part of it with a command, such as head, tail or grep.')
    const raw = readFileSync(path)
    const { kind, text: content } = isBinaryDocument(path, raw.subarray(0, 8)) ? extractDocumentText(raw, path) : { kind: 'text' as const, text: raw.toString('utf8') }
    return readAnswer(path, kind, content, args)
  }

  private write(args: Args): unknown {
    if (text(args.path) === '') throw new Error('Say which file to write.')
    const path = this.place(args.path)
    const content = String(args.content ?? '')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content, 'utf8')
    return writeAnswer(path, content)
  }

  private edit(args: Args): unknown {
    const path = this.place(args.path, '')
    if (String(args.oldText ?? '') === '') throw new Error('Say in oldText what stands there now.')
    const { after, answer } = editAnswer(path, readFileSync(path, 'utf8'), args)
    writeFileSync(path, after, 'utf8')
    return answer
  }

  private list(args: Args): unknown {
    const path = this.place(args.path)
    const entries = readdirSync(path, { withFileTypes: true })
    return {
      path,
      entries: entries.slice(0, 500).map((entry) => {
        const size = entry.isFile() ? statSync(join(path, entry.name), { throwIfNoEntry: false })?.size ?? 0 : 0
        return { name: entry.name, type: entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other', size }
      }),
      ...(entries.length > 500 ? { more: entries.length - 500 } : {}),
    }
  }

  stop(): void {
    for (const { child, exitCode } of this.programs.values()) if (exitCode === null) endGroup(child, 'SIGTERM')
    this.programs.clear()
  }
}

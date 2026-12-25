/**
 * The work of her tools, done where her files are. The same code runs in the container and on a computer without one.
 * @module @nyx-os/workspace/jobs
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Output, endGroup, runCommand } from './commands.ts'
import { queryData } from './data-query.ts'
import { extractDocumentText, isBinaryDocument } from './doc-extract.ts'
import { doGit } from './git-ops.ts'
import { assertSafeFilePath, buildSanitizedChildEnv, wrapSandboxedCommand, type PathConfinementMode, type SandboxMode } from './sandbox.ts'
import type { JobName } from './types.ts'

const MOST_TO_READ = 50_000_000

export interface JobOptions {
  readonly root: string
  readonly sandboxMode?: SandboxMode
  readonly confinementMode?: PathConfinementMode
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

/** A changed part with the rest of the words that it stands in. So she sees what it says now, and the shield sees a whole address. */
export function around(text: string, at: number, length: number): string {
  let [start, end] = [at, at + length]
  while (start > 0 && at - start < 8000 && !/[\s"'<>]/.test(text[start - 1] ?? ' ')) start -= 1
  while (end < text.length && end - at - length < 8000 && !/[\s"'<>]/.test(text[end] ?? ' ')) end += 1
  const part = text.slice(start, end)
  return part.length > 20_000 ? `${part.slice(0, 9000)} … ${part.slice(-9000)}` : part
}

function searchFolder(root: string, query: string, most: number): { file: string, line: number, text: string }[] {
  const hits: { file: string, line: number, text: string }[] = []
  const needle = query.toLowerCase()
  const folders = [root]
  for (let folder = folders.pop(); folder !== undefined && hits.length < most; folder = folders.pop()) {
    let entries
    try { entries = readdirSync(folder, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (hits.length >= most) break
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue
      const path = join(folder, entry.name)
      if (entry.isDirectory()) { folders.push(path); continue }
      if (!entry.isFile()) continue
      try {
        if (statSync(path).size > 512_000) continue
        for (const [i, line] of readFileSync(path, 'utf8').split(/\r?\n/).entries()) {
          if (hits.length >= most) break
          if (line.toLowerCase().includes(needle)) hits.push({ file: path, line: i + 1, text: line.slice(0, 240) })
        }
      } catch { /* It can't be read, or it went away. */ }
    }
  }
  return hits
}

const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''

export class WorkspaceJobs {
  private readonly options: JobOptions
  private readonly programs = new Map<string, Program>()
  private count = 0

  constructor(options: JobOptions) { this.options = options }

  private get env(): NodeJS.ProcessEnv { return this.options.env ?? buildSanitizedChildEnv(process.env) }

  private place(value: unknown, otherwise = '.'): string {
    const path = text(value) || otherwise
    return assertSafeFilePath(resolve(this.options.root, path), this.options.root, this.options.confinementMode ?? 'open')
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
        return { path, hits: searchFolder(path, String(args.query ?? ''), Math.max(1, Math.min(200, Number(args.maxHits ?? 50)))) }
      }
      case 'git_ops': return doGit(this.place(args.cwd), args, this.env, signal)
      case 'data_query': return queryData(args, path => this.place(path))
      default: throw new Error(`Nobody knows how to do "${String(job)}".`)
    }
  }

  private command(args: Args, signal?: AbortSignal): Promise<unknown> {
    const cwd = this.place(args.cwd)
    const { file, args: list } = wrapSandboxedCommand(this.options.sandboxMode ?? 'none', String(args.command ?? ''), cwd)
    return runCommand(file, list, { cwd, env: this.env, timeoutMs: Math.max(1000, Math.min(600_000, Number(args.timeoutMs ?? 60_000) || 60_000)), ...(signal === undefined ? {} : { signal }) })
  }

  private program(args: Args): unknown {
    const op = text(args.op) || 'list'
    if (op === 'start') {
      const command = text(args.command)
      if (command === '') throw new Error('Say which command to start.')
      const cwd = this.place(args.cwd)
      const id = `proc_${++this.count}`
      const child = spawn('bash', ['-lc', command], { cwd, env: this.env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
      const program: Program = { command, child, startedAt: Date.now(), stdout: new Output(), stderr: new Output(), exitCode: null }
      child.stdout.on('data', (chunk: Buffer) => { program.stdout.add(chunk) })
      child.stderr.on('data', (chunk: Buffer) => { program.stderr.add(chunk) })
      child.on('error', (error) => { program.stderr.add(error.message); program.exitCode = 127 })
      child.on('exit', (code) => { program.exitCode = code ?? 137 })
      this.programs.set(id, program)
      for (const [old, { exitCode }] of this.programs) if (this.programs.size > 50 && exitCode !== null) this.programs.delete(old)
      return { ok: true, id, pid: child.pid ?? null, command }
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
    const lines = content.split(/\r?\n/)
    const start = typeof args.startLine === 'number' ? Math.max(1, Math.floor(args.startLine)) : 1
    const end = Math.min(lines.length, typeof args.endLine === 'number' ? Math.floor(args.endLine) : start + 399)
    return { path, documentKind: kind, totalLines: lines.length, startLine: start, endLine: end, content: lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`).join('\n').slice(0, 65_536) }
  }

  private write(args: Args): unknown {
    if (text(args.path) === '') throw new Error('Say which file to write.')
    const path = this.place(args.path)
    const content = String(args.content ?? '')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content, 'utf8')
    return { ok: true, path, bytes: Buffer.byteLength(content, 'utf8') }
  }

  private edit(args: Args): unknown {
    const path = this.place(args.path, '')
    const [oldText, newText, isAll] = [String(args.oldText ?? ''), String(args.newText ?? ''), args.allowMultiple === true]
    if (oldText === '') throw new Error('Say in oldText what stands there now.')
    const raw = readFileSync(path, 'utf8')
    const first = raw.indexOf(oldText)
    if (first < 0) throw new Error(`oldText doesn't stand in ${path}. Read the file again, and copy it character for character.`)
    if (!isAll && raw.includes(oldText, first + oldText.length)) throw new Error(`oldText stands more than once in ${path}. Take more of the lines around it, or set allowMultiple to true.`)
    const updated = isAll ? raw.replaceAll(oldText, () => newText) : raw.slice(0, first) + newText + raw.slice(first + oldText.length)
    writeFileSync(path, updated, 'utf8')
    const now: string[] = []
    for (let count = 0, at = first; at >= 0 && now.length < 2000; at = isAll ? raw.indexOf(oldText, at + oldText.length) : -1, count += 1) now.push(around(updated, at + count * (newText.length - oldText.length), newText.length))
    return { ok: true, path, replaced: isAll ? raw.split(oldText).length - 1 : 1, now: [...new Set(now)] }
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

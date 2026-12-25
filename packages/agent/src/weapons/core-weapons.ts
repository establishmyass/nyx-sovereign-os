/**
 * 11 sovereign core weapons for `@nyx-os/agent`:
 * `bash_exec`, `process_manage`, `fs_read`, `fs_write`, `fs_edit`, `fs_list`,
 * `fs_search`, `web_fetch` (SSRF-hardened), `web_search`, `ssh_exec`, `schedule_manage`.
 * @module @nyx-os/agent/weapons/core-weapons
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { defineTool, type CredentialsVault, type NyxTool } from '@nyx-os/kernel'
import { extractDocumentText, isBinaryDocument } from '../doc-extract.ts'
import { isTimeZone, ownerTime, readOwnerTime } from '../owner-time.ts'
import type { AgentSessionStore, ScheduleKind, ScheduledTaskRecord } from '../session-store.ts'
import {
  assertSafeFilePath,
  buildSanitizedChildEnv,
  wrapSandboxedCommand,
  type PathConfinementMode,
  type SandboxMode,
} from './sandbox.ts'
import { createWebTools } from './web.ts'

const execFileAsync = promisify(execFile)
/** How often a plan looks for new mail. */
const MAIL_MINUTES = 5

const SSH_HOST = /^(?:[a-z\d](?:[a-z\d._-]*[a-z\d])?|\[?[\da-f:]+(?:%\w+)?\]?)$/i
const SSH_USER = /^[a-z_][\w.-]*\$?$/i

interface ManagedProcess {
  readonly id: string
  readonly command: string
  readonly child: ChildProcess
  readonly startedAt: number
  stdout: string
  stderr: string
  exitCode: number | null
}

function appendBounded(current: string, chunk: Buffer, limit: number = 32_768): string {
  const combined = current + chunk.toString('utf8')
  return combined.length <= limit ? combined : combined.slice(combined.length - limit)
}

/** A changed part with the rest of the words that it stands in. So she sees what it says now, and the shield sees a whole address. */
export function around(text: string, at: number, length: number): string {
  let [start, end] = [at, at + length]
  while (start > 0 && at - start < 8000 && !/[\s"'<>]/.test(text[start - 1] ?? ' ')) start -= 1
  while (end < text.length && end - at - length < 8000 && !/[\s"'<>]/.test(text[end] ?? ' ')) end += 1
  const part = text.slice(start, end)
  return part.length > 20_000 ? `${part.slice(0, 9000)} … ${part.slice(-9000)}` : part
}

function searchDirectory(rootDir: string, query: string, maxHits: number): { file: string; line: number; text: string }[] {
  const hits: { file: string; line: number; text: string }[] = []
  const needle = query.toLowerCase()
  const stack: string[] = [rootDir]
  while (stack.length > 0 && hits.length < maxHits) {
    const dir = stack.pop()
    if (dir === undefined) break
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (hits.length >= maxHits) break
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        try {
          const st = statSync(full)
          if (st.size > 512_000) continue
          const lines = readFileSync(full, 'utf8').split(/\r?\n/)
          for (let i = 0; i < lines.length && hits.length < maxHits; i += 1) {
            const lineText = lines[i] ?? ''
            if (lineText.toLowerCase().includes(needle)) {
              hits.push({ file: full, line: i + 1, text: lineText.slice(0, 240) })
            }
          }
        } catch {
          // Skip binary or unreadable files.
        }
      }
    }
  }
  return hits
}

export interface CoreWeaponsContext {
  readonly workspaceRoot: string
  readonly getSessionStore: () => AgentSessionStore
  readonly ownerTimeZone: () => string
  /** Do a plan now. */
  readonly startPlan: (id: string) => boolean
  readonly hasMail: () => boolean
  readonly resolveVaultSecret: (name: string) => string | undefined
  readonly sandboxMode?: SandboxMode
  readonly confinementMode?: PathConfinementMode
  readonly fetchFn?: typeof fetch
}

export function createCoreWeapons(ctx: CoreWeaponsContext): {
  readonly tools: NyxTool[]
  readonly dispose: () => void
} {
  const processes = new Map<string, ManagedProcess>()
  let procSeq = 0
  const sandboxMode: SandboxMode = ctx.sandboxMode ?? 'none'
  const confinementMode: PathConfinementMode = ctx.confinementMode ?? 'open'

  const resolvePath = (raw: string): string => {
    const p = raw.trim()
    const target = p.startsWith('/') ? resolve(p) : resolve(ctx.workspaceRoot, p)
    return assertSafeFilePath(target, ctx.workspaceRoot, confinementMode)
  }

  const tools: NyxTool[] = [
    defineTool({
      name: 'bash_exec',
      runsCommands: true,
      description: 'Run a bash command on the server and get its output. Starts in the workspace folder. For a program that keeps running, use process_manage.',
      parameters: {
        command: { type: 'string', required: true },
        cwd: { type: 'string' },
        timeoutMs: { type: 'integer' },
      },
      execute: async (args, callCtx) => {
        const command = String(args.command ?? '')
        const cwd = typeof args.cwd === 'string' && args.cwd.trim().length > 0
          ? resolvePath(args.cwd)
          : ctx.workspaceRoot
        const timeoutMs = Math.max(1000, Math.min(300_000, Number(args.timeoutMs ?? 60_000)))
        const wrapped = wrapSandboxedCommand(sandboxMode, command, cwd)
        try {
          const { stdout, stderr } = await execFileAsync(wrapped.file, wrapped.args, {
            cwd,
            env: buildSanitizedChildEnv(process.env),
            timeout: timeoutMs,
            maxBuffer: 1_048_576,
            signal: callCtx.signal,
          })
          return { ok: true, exitCode: 0, stdout: stdout.slice(0, 32_768), stderr: stderr.slice(0, 16_384) }
        } catch (error) {
          const err = error as { code?: number | string; stdout?: string; stderr?: string; message?: string }
          return {
            ok: false,
            exitCode: typeof err.code === 'number' ? err.code : 1,
            stdout: String(err.stdout ?? '').slice(0, 32_768),
            stderr: String(err.stderr ?? err.message ?? error).slice(0, 16_384),
          }
        }
      },
    }),

    defineTool({
      name: 'process_manage',
      runsCommands: true,
      description: 'Start a program in the background on the server, list the running ones, read their output, or stop one.',
      parameters: {
        op: { type: 'string', required: true, enum: ['start', 'list', 'logs', 'kill'] },
        id: { type: 'string' },
        command: { type: 'string' },
        cwd: { type: 'string' },
      },
      execute: (args) => {
        const op = String(args.op ?? 'list')
        if (op === 'start') {
          const command = String(args.command ?? '').trim()
          if (command.length === 0) throw new Error('process_manage start requires command.')
          const cwd = typeof args.cwd === 'string' && args.cwd.trim().length > 0
            ? resolvePath(args.cwd)
            : ctx.workspaceRoot
          const id = `proc_${++procSeq}`
          const child = spawn('bash', ['-lc', command], {
            cwd,
            env: buildSanitizedChildEnv(process.env),
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          const rec: ManagedProcess = { id, command, child, startedAt: Date.now(), stdout: '', stderr: '', exitCode: null }
          child.stdout?.on('data', (chunk: Buffer) => { rec.stdout = appendBounded(rec.stdout, chunk) })
          child.stderr?.on('data', (chunk: Buffer) => { rec.stderr = appendBounded(rec.stderr, chunk) })
          child.on('exit', (code) => { rec.exitCode = code })
          processes.set(id, rec)
          return { ok: true, id, pid: child.pid ?? null, command }
        }
        if (op === 'list') {
          return {
            processes: [...processes.values()].map(p => ({
              id: p.id,
              pid: p.child.pid ?? null,
              command: p.command,
              startedAt: p.startedAt,
              exitCode: p.exitCode,
            })),
          }
        }
        const id = String(args.id ?? '')
        const proc = processes.get(id)
        if (proc === undefined) return { ok: false, error: `Process "${id}" not found.` }
        if (op === 'logs') {
          return { ok: true, id, exitCode: proc.exitCode, stdout: proc.stdout, stderr: proc.stderr }
        }
        if (op === 'kill') {
          proc.child.kill('SIGTERM')
          return { ok: true, id, killed: true }
        }
        return { ok: false, error: `Unknown op "${op}".` }
      },
    }),

    defineTool({
      name: 'fs_read',
      description: 'Read a file. Text comes as it is. PDF, Word, Excel and PowerPoint files come as their text. Use startLine and endLine for a part of a long file.',
      parameters: {
        path: { type: 'string', required: true },
        startLine: { type: 'integer' },
        endLine: { type: 'integer' },
      },
      execute: (args) => {
        const target = resolvePath(String(args.path ?? ''))
        const rawBuf = readFileSync(target)
        const docInfo = isBinaryDocument(target, rawBuf.subarray(0, 8))
          ? extractDocumentText(rawBuf, target)
          : { kind: 'text' as const, text: rawBuf.toString('utf8'), sections: 1 }
        const lines = docInfo.text.split(/\r?\n/)
        const start = typeof args.startLine === 'number' ? Math.max(1, Math.floor(args.startLine)) : 1
        const end = typeof args.endLine === 'number' ? Math.min(lines.length, Math.floor(args.endLine)) : Math.min(lines.length, start + 399)
        const slice = lines.slice(start - 1, end).map((line, idx) => `${start + idx}: ${line}`).join('\n')
        return {
          path: target,
          documentKind: docInfo.kind,
          totalLines: lines.length,
          startLine: start,
          endLine: end,
          content: slice.slice(0, 65_536),
        }
      },
    }),

    defineTool({
      name: 'fs_write',
      description: 'Write a whole file, and create its folder if needed. It replaces what was there. For a small change, use fs_edit.',
      parameters: {
        path: { type: 'string', required: true },
        content: { type: 'string', required: true },
      },
      execute: (args) => {
        const target = resolvePath(String(args.path ?? ''))
        const content = String(args.content ?? '')
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, content, 'utf8')
        return { ok: true, path: target, bytes: Buffer.byteLength(content, 'utf8') }
      },
    }),

    defineTool({
      name: 'fs_edit',
      description: 'Change a part of a text file: oldText must stand in the file exactly once, character for character, and is replaced by newText.',
      parameters: {
        path: { type: 'string', required: true },
        oldText: { type: 'string', required: true },
        newText: { type: 'string', required: true },
        allowMultiple: { type: 'boolean' },
      },
      execute: (args) => {
        const target = resolvePath(String(args.path ?? ''))
        const oldText = String(args.oldText ?? '')
        const newText = String(args.newText ?? '')
        if (oldText.length === 0) throw new Error('fs_edit requires non-empty oldText.')
        const raw = readFileSync(target, 'utf8')
        const firstIdx = raw.indexOf(oldText)
        if (firstIdx < 0) throw new Error(`oldText not found in ${target}.`)
        const secondIdx = raw.indexOf(oldText, firstIdx + oldText.length)
        if (secondIdx >= 0 && args.allowMultiple !== true) {
          throw new Error(`oldText matched multiple locations in ${target}; set allowMultiple=true or widen context.`)
        }
        const updated = args.allowMultiple === true
          ? raw.replaceAll(oldText, newText)
          : raw.slice(0, firstIdx) + newText + raw.slice(firstIdx + oldText.length)
        writeFileSync(target, updated, 'utf8')
        const now: string[] = []
        for (let from = 0, at = raw.indexOf(oldText); at >= 0 && now.length < 2000; at = args.allowMultiple === true ? raw.indexOf(oldText, at + oldText.length) : -1, from += 1) now.push(around(updated, at + from * (newText.length - oldText.length), newText.length))
        return { ok: true, path: target, replaced: args.allowMultiple === true ? raw.split(oldText).length - 1 : 1, now: [...new Set(now)] }
      },
    }),

    defineTool({
      name: 'fs_list',
      description: 'List a folder with types and sizes.',
      parameters: { path: { type: 'string' } },
      execute: (args) => {
        const target = resolvePath(typeof args.path === 'string' && args.path.trim().length > 0 ? args.path : '.')
        const entries = readdirSync(target, { withFileTypes: true }).map((entry) => {
          let size = 0
          if (entry.isFile()) {
            try { size = statSync(join(target, entry.name)).size } catch { size = 0 }
          }
          return { name: entry.name, type: entry.isDirectory() ? 'dir' : (entry.isFile() ? 'file' : 'other'), size }
        })
        return { path: target, entries: entries.slice(0, 500) }
      },
    }),

    defineTool({
      name: 'fs_search',
      description: 'Find text in all files under a folder.',
      parameters: {
        query: { type: 'string', required: true },
        path: { type: 'string' },
        maxHits: { type: 'integer' },
      },
      execute: (args) => {
        const target = resolvePath(typeof args.path === 'string' && args.path.trim().length > 0 ? args.path : '.')
        const maxHits = Math.max(1, Math.min(200, Number(args.maxHits ?? 50)))
        return { path: target, hits: searchDirectory(target, String(args.query ?? ''), maxHits) }
      },
    }),

    ...createWebTools({ secret: ctx.resolveVaultSecret, ...(ctx.fetchFn === undefined ? {} : { fetchFn: ctx.fetchFn }) }),

    defineTool({
      name: 'ssh_exec',
      runsCommands: true,
      description: 'Run a command on another computer over SSH.',
      parameters: {
        host: { type: 'string', required: true },
        command: { type: 'string', required: true },
        user: { type: 'string' },
        port: { type: 'integer' },
        timeoutMs: { type: 'integer' },
      },
      execute: async (args, callCtx) => {
        const host = String(args.host ?? '').trim()
        const user = typeof args.user === 'string' && args.user.trim().length > 0 ? args.user.trim() : undefined
        // A name that starts with a dash would be an option for ssh, and some options run a program right here.
        if (!SSH_HOST.test(host) || (user !== undefined && !SSH_USER.test(user))) throw new Error('This is no name of a computer. Write only the host, like server.example.com, and the user on its own.')
        const target = user ? `${user}@${host}` : host
        const port = typeof args.port === 'number' ? String(Math.floor(args.port)) : '22'
        const timeoutMs = Math.max(2000, Math.min(180_000, Number(args.timeoutMs ?? 30_000)))
        const command = String(args.command ?? '')
        const { stdout, stderr } = await execFileAsync(
          'ssh',
          ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-p', port, '--', target, command],
          { timeout: timeoutMs, maxBuffer: 512_000, signal: callCtx.signal, env: buildSanitizedChildEnv(process.env) },
        )
        return { ok: true, target, stdout: stdout.slice(0, 32_768), stderr: stderr.slice(0, 16_384) }
      },
    }),

    defineTool({
      name: 'schedule_manage',
      description: 'Plan something for later: a reminder or a job that you do at that time. When it is due, you get the prompt as a message and your answer reaches the owner. Use `once` with `at` for one time, `cron` for days and times that repeat, `interval` for every so many minutes, `mail` for whenever new mail comes. Also lists, changes, pauses, resumes, starts and deletes plans.',
      parameters: {
        op: { type: 'string', required: true, enum: ['create', 'list', 'update', 'pause', 'resume', 'run', 'delete'] },
        id: { type: 'string', description: 'The plan, for everything but create and list.' },
        title: { type: 'string', description: 'A short name.' },
        prompt: { type: 'string', description: 'What to do or say then, as a full sentence that makes sense without this conversation.' },
        scheduleKind: { type: 'string', enum: ['once', 'cron', 'interval', 'mail'] },
        at: { type: 'string', description: 'For `once`: date and time on the owner\'s clock, such as 2026-12-25T09:00.' },
        delayMinutes: { type: 'integer', description: 'For `once`, instead of `at`: minutes from now.' },
        cronExpr: { type: 'string', description: 'For `cron`: minute hour day month weekday, on the owner\'s clock. `0 8 * * 1-5` is every weekday at 8.' },
        intervalMinutes: { type: 'integer', description: 'For `interval`.' },
        mailFrom: { type: 'string', description: 'For `mail`: only from senders with one of these words or addresses, with commas between.' },
        mailSubject: { type: 'string', description: 'For `mail`: only with one of these words in the subject.' },
        timezone: { type: 'string', description: 'Only if the owner means another time zone than their own.' },
      },
      execute: (args, callCtx) => {
        const store = ctx.getSessionStore()
        const op = String(args.op ?? 'list')
        const words = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
        const show = ({ nextRunAt, sessionId: _sessionId, intervalMs, createdAt: _createdAt, lastRunAt, timezone, trigger, ...task }: ScheduledTaskRecord): object => ({
          ...task,
          timezone,
          ...(task.scheduleKind === 'mail' ? { mailFrom: trigger?.from ?? '', mailSubject: trigger?.subject ?? '' } : task.scheduleKind === 'hook' ? {} : { next: ownerTime(nextRunAt, ctx.ownerTimeZone()) }),
          ...(task.scheduleKind === 'interval' ? { intervalMinutes: intervalMs / 60_000 } : {}),
          ...(lastRunAt === undefined ? {} : { last: ownerTime(lastRunAt, ctx.ownerTimeZone()) }),
        })
        const old = op === 'create' || op === 'list' ? undefined : store.listScheduledTasks().find(task => task.id === args.id)
        if (op !== 'create' && op !== 'list' && old === undefined) throw new Error('There is no such plan. `list` shows them with their ids.')
        const changesTime = [args.at, args.cronExpr, args.intervalMinutes, args.delayMinutes, args.scheduleKind, args.mailFrom, args.mailSubject].some(value => value !== undefined)
        if (old !== undefined && op === 'update' && !changesTime) {
          const { sessionId, intervalMs, scheduleKind, cronExpr, timezone, trigger, nextRunAt } = old
          const saved = store.updateTask(old.id, {
            sessionId, intervalMs, scheduleKind, timezone, runAt: nextRunAt, prompt: words(args.prompt) || old.prompt, title: words(args.title) || old.title,
            ...(cronExpr === undefined ? {} : { cronExpr }), ...(trigger === undefined ? {} : { trigger }),
          })
          return saved === undefined ? {} : show(saved)
        }
        if (op === 'create' || op === 'update') {
          const prompt = words(args.prompt) || (old?.prompt ?? '')
          if (prompt === '') throw new Error('Say in `prompt` what should happen then.')
          const timezone = words(args.timezone) || ctx.ownerTimeZone()
          if (!isTimeZone(timezone)) throw new Error(`"${timezone}" is no time zone. Use a name such as Europe/Berlin.`)
          const cronExpr = words(args.cronExpr)
          const at = words(args.at)
          const minutes = Number(args.intervalMinutes ?? 0)
          const delay = Number(args.delayMinutes ?? 0)
          const kind: ScheduleKind = args.scheduleKind === 'cron' || args.scheduleKind === 'once' || args.scheduleKind === 'interval' || args.scheduleKind === 'mail'
            ? args.scheduleKind
            : cronExpr !== '' ? 'cron' : at !== '' || delay > 0 ? 'once' : 'interval'
          let runAt = Date.now() + delay * 60_000
          if (kind === 'once' && at !== '') {
            const due = readOwnerTime(at, timezone)
            if (due === undefined) throw new Error(`"${at}" is no date and time. Write it like 2026-12-25T09:00.`)
            runAt = due
            if (due < Date.now() - 60_000) throw new Error(`${ownerTime(due, timezone)} is over. It is ${ownerTime(Date.now(), timezone)} now.`)
          } else if (kind === 'once' && delay <= 0) {
            throw new Error('Say when, with `at` or `delayMinutes`.')
          }
          if (kind === 'interval' && minutes < 1) throw new Error('Say in `intervalMinutes` how often.')
          if (kind === 'mail' && !ctx.hasMail()) throw new Error('No mail account is connected. The owner connects one in the app under Connections.')
          if (kind === 'cron' && cronExpr === '') throw new Error('Say in `cronExpr` when.')
          const plan = {
            sessionId: callCtx.sessionId,
            title: words(args.title) || (old?.title ?? ''),
            prompt,
            scheduleKind: kind,
            timezone,
            ...(kind === 'interval' ? { intervalMs: minutes * 60_000 } : {}),
            ...(kind === 'mail' ? { intervalMs: MAIL_MINUTES * 60_000, trigger: { from: words(args.mailFrom), subject: words(args.mailSubject) } } : {}),
            ...(kind === 'cron' ? { cronExpr } : {}),
            ...(kind === 'once' ? { runAt } : {}),
          }
          const saved = old === undefined ? store.scheduleTask(plan) : store.updateTask(old.id, plan)
          return saved === undefined ? {} : show(saved)
        }
        if (op === 'pause' || op === 'resume') return { changed: store.setTaskEnabled(String(args.id), op === 'resume') }
        if (op === 'run') return { started: ctx.startPlan(String(args.id)) }
        if (op === 'delete') {
          return { deleted: store.deleteScheduledTask(String(args.id ?? '')) }
        }
        return { plans: store.listScheduledTasks().filter(task => task.enabled || task.scheduleKind !== 'once').map(show) }
      },
    }),
  ]

  return {
    tools,
    dispose: () => {
      for (const proc of processes.values()) {
        if (proc.exitCode === null) proc.child.kill('SIGTERM')
      }
      processes.clear()
    },
  }
}

export function vaultSecretHelper(vault: CredentialsVault | undefined, name: string): string | undefined {
  return vault !== undefined ? vault.resolve(name) : process.env[name]
}

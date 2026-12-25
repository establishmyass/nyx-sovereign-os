/**
 * Her tools for files and programs in the workspace, for other computers over SSH, for the web and for plans.
 * @module @nyx-os/agent/weapons/core-weapons
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { defineTool, type CredentialsVault, type NyxTool } from '@nyx-os/kernel'
import { buildSanitizedChildEnv, type Workspace } from '@nyx-os/workspace'
import { isTimeZone, ownerTime, readOwnerTime } from '../owner-time.ts'
import type { AgentSessionStore, ScheduleKind, ScheduledTaskRecord } from '../session-store.ts'
import { createWebTools } from './web.ts'

const execFileAsync = promisify(execFile)
/** How often a plan looks for new mail. */
const MAIL_MINUTES = 5

const SSH_HOST = /^(?:[a-z\d](?:[a-z\d._-]*[a-z\d])?|\[?[\da-f:]+(?:%\w+)?\]?)$/i
const SSH_USER = /^[a-z_][\w.-]*\$?$/i

export interface CoreWeaponsContext {
  readonly workspace: Workspace
  readonly getSessionStore: () => AgentSessionStore
  readonly ownerTimeZone: () => string
  /** Do a plan now. */
  readonly startPlan: (id: string) => boolean
  readonly hasMail: () => boolean
  readonly resolveVaultSecret: (name: string) => string | undefined
  readonly fetchFn?: typeof fetch
}

export function createCoreWeapons(ctx: CoreWeaponsContext): NyxTool[] {
  const tools: NyxTool[] = [
    defineTool({
      name: 'bash_exec',
      runsCommands: true,
      description: 'Run a bash command in your workspace and get its output. For a program that keeps running, use process_manage.',
      parameters: {
        command: { type: 'string', required: true },
        cwd: { type: 'string' },
        timeoutMs: { type: 'integer', description: 'Default 60000, at most 600000.' },
      },
      execute: (args, { signal }) => ctx.workspace.run('bash_exec', args, signal),
    }),
    defineTool({
      name: 'process_manage',
      runsCommands: true,
      description: 'Start a program in the background in your workspace, list the running ones, read their output, or stop one.',
      parameters: {
        op: { type: 'string', required: true, enum: ['start', 'list', 'logs', 'kill'] },
        id: { type: 'string' },
        command: { type: 'string' },
        cwd: { type: 'string' },
      },
      execute: (args, { signal }) => ctx.workspace.run('process_manage', args, signal),
    }),
    defineTool({
      name: 'fs_read',
      description: 'Read a file. Text comes as it is. PDF, Word, Excel and PowerPoint files come as their text. Use startLine and endLine for a part of a long file.',
      parameters: {
        path: { type: 'string', required: true },
        startLine: { type: 'integer' },
        endLine: { type: 'integer' },
      },
      execute: (args, { signal }) => ctx.workspace.run('fs_read', args, signal),
    }),
    defineTool({
      name: 'fs_write',
      description: 'Write a whole file, and create its folder if needed. It replaces what was there. For a small change, use fs_edit.',
      parameters: {
        path: { type: 'string', required: true },
        content: { type: 'string', required: true },
      },
      execute: (args, { signal }) => ctx.workspace.run('fs_write', args, signal),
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
      execute: (args, { signal }) => ctx.workspace.run('fs_edit', args, signal),
    }),
    defineTool({
      name: 'fs_list',
      description: 'List a folder with types and sizes.',
      parameters: { path: { type: 'string' } },
      execute: (args, { signal }) => ctx.workspace.run('fs_list', args, signal),
    }),
    defineTool({
      name: 'fs_search',
      description: 'Find text in all files under a folder.',
      parameters: {
        query: { type: 'string', required: true },
        path: { type: 'string' },
        maxHits: { type: 'integer' },
      },
      execute: (args, { signal }) => ctx.workspace.run('fs_search', args, signal),
    }),
    defineTool({
      name: 'git_ops',
      description: 'Look at a Git repository or commit in it: status, diff, log, branch, commit. A commit with a key or password in it is refused.',
      parameters: {
        op: { type: 'string', required: true, enum: ['status', 'diff', 'log', 'branch', 'commit'] },
        cwd: { type: 'string' },
        staged: { type: 'boolean' },
        limit: { type: 'integer' },
        branch: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        message: { type: 'string' },
      },
      execute: (args, { signal }) => ctx.workspace.run('git_ops', args, signal),
    }),
    defineTool({
      name: 'data_query',
      description: 'Ask a question in SQL about a SQLite, CSV or JSON file, or rows that you pass. It only reads.',
      parameters: {
        sql: { type: 'string', required: true },
        filePath: { type: 'string' },
        jsonRows: { type: 'string' },
        tableName: { type: 'string' },
        limit: { type: 'integer' },
      },
      execute: (args, { signal }) => ctx.workspace.run('data_query', args, signal),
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

  return tools
}

export function vaultSecretHelper(vault: CredentialsVault | undefined, name: string): string | undefined {
  return vault !== undefined ? vault.resolve(name) : process.env[name]
}

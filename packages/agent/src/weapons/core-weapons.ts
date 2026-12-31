/**
 * Her tools for files and programs in the workspace, for other computers over SSH, for the web and for plans.
 * @module @nyx-os/agent/weapons/core-weapons
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import type { NyxGoalsService } from '../goals/index.ts'
import { MACHINE_CHATS, workBot, helperOfChat, type NyxToolCallContext, defineTool, type NyxTool } from '@nyx-os/kernel'
import { buildSanitizedChildEnv, type Workspace } from '@nyx-os/workspace'
import { isTimeZone, ownerTime, readOwnerTime } from '../owner-time.ts'
import type { AgentSessionStore, ScheduleKind, ScheduledTaskRecord } from '../session-store.ts'
import type { WebSlots } from '../own-abilities.ts'
import type { SourceBook } from '../sources.ts'
import { createWebTools } from './web.ts'

const fileGuard = ({ sessionId, kernel, callId }: NyxToolCallContext) =>
  /^goal:[^:]+:turn:\d+$/.test(sessionId) ? kernel.require<NyxGoalsService>('goals').fileGuard(sessionId, callId) : undefined

const execFileAsync = promisify(execFile)
/** How often a plan looks for new mail. */
const MAIL_MINUTES = 5

const SSH_HOST = /^(?:[a-z\d](?:[a-z\d._-]*[a-z\d])?|\[?[\da-f:]+(?:%\w+)?\]?)$/i
const SSH_USER = /^[a-z_][\w.-]*\$?$/i

/** A plan that she made while she worked alone has a chat of its own, because that work ends one day and the plan doesn't. */
const chatForPlan = (sessionId: string): string => MACHINE_CHATS.test(sessionId) ? `job:${randomUUID().slice(0, 8)}` : sessionId

export interface CoreWeaponsContext {
  readonly workspace: Workspace
  readonly getSessionStore: () => AgentSessionStore
  readonly ownerTimeZone: () => string
  /** Do a plan now. */
  readonly startPlan: (id: string) => boolean
  readonly hasMail: () => boolean
  readonly web: WebSlots
  readonly sources: SourceBook
  readonly fetchFn?: typeof fetch
}

export function createCoreWeapons(ctx: CoreWeaponsContext): NyxTool[] {
  const runOffline = ctx.workspace.runOffline?.bind(ctx.workspace)
  const runsOffline = (args: Readonly<Record<string, unknown>>): boolean =>
    runOffline !== undefined && args.background !== true && args.network !== true
  const tools: NyxTool[] = [
    defineTool({
      name: 'bash_exec',
      usesHidden: true,
      runsCommands: true,
      ...(runOffline ? { runsOffline } : {}),
      description: 'Run a bash command in your workspace. Only workspace files persist reliably across calls. A sandbox can give every command a fresh /tmp and process list. Keep multi-step scripts in the workspace, and use process_manage for a long-lived process. Where the workspace is a container of your own, pip and npm add user packages. System packages need the server owner to allow each name before `apt-get install NAME`. Large outputs spill to `.nyx-jobs/`.',
      parameters: {
        command: { type: 'string', required: true },
        cwd: { type: 'string', description: 'Default: your workspace.' },
        timeoutSeconds: { type: 'integer', description: 'Timeout in seconds (1-600).' },
        timeoutMs: { type: 'integer', description: 'Default 60000, at most 600000.' },
        ...(runOffline ? { requestApproval: { type:'boolean' as const, description:'Only for an indispensable connected step after alternatives fail. Requests review, never grants it.' }, network: { type: 'boolean' as const, description: 'Foreground defaults to offline, workspace only, fresh HOME and /tmp. Use true for required network access or installed user packages. Background jobs use the regular workspace.' } } : {}),
        background: { type: 'boolean', description: 'Run detached and log to `.nyx-jobs/`.' },
      },
      execute: async (args, { signal }) => {
        if (runOffline && runsOffline(args)) return runOffline(args, signal)
        if (args.network === false) throw new Error('Offline execution requires an isolated foreground workspace.')
        return ctx.workspace.run('bash_exec', args, signal)
      },
    }),
    defineTool({
      name: 'process_manage',
      usesHidden: true,
      runsCommands: true,
      description: 'Start a program that keeps running in your workspace, such as a server or a long download. Also lists them, reads their output, or stops one. They end when the workspace starts again.',
      parameters: {
        op: { type: 'string', required: true, enum: ['start', 'list', 'logs', 'kill'] },
        id: { type: 'string', description: 'For logs and kill: from start or list.' },
        command: { type: 'string', description: 'For start.' },
        cwd: { type: 'string', description: 'For start. Default: your workspace.' },
      },
      execute: (args, { signal }) => ctx.workspace.run('process_manage', args, signal),
    }),
    defineTool({
      name: 'fs_read',
      description: 'Read a file, list a folder, or find a text in all files of a folder. PDF, Word, Excel and PowerPoint files come as their text. Of a long one you get the first 400 lines, and `totalLines` says how many there are.',
      parameters: {
        path: { type: 'string', description: 'The file or folder. Without it, your workspace.' },
        startLine: { type: 'integer' },
        endLine: { type: 'integer', description: 'Default: 400 lines from startLine.' },
        list: { type: 'boolean', description: 'True for a folder: what is in it, with sizes, up to 500 entries.' },
        find: { type: 'string', description: 'Plain text, no pattern. You get the lines that hold it from all files under the folder, without files over 500 KB, PDF and Office files.' },
      },
      stepOf: ({ path, list, find }) => {
        const place = typeof path === 'string' && path.trim() !== '' ? { path } : {}
        if (typeof find === 'string' && find !== '') return { name: 'fs_search', args: { ...place, query: find } }
        return list === true || !('path' in place) ? { name: 'fs_list', args: place } : undefined
      },
      execute: (args, { signal }) => ctx.workspace.run('fs_read', args, signal),
    }),
    defineTool({
      name: 'fs_write',
      usesHidden: true,
      description: 'Write a whole local text file and create its folder. Prefer this to running shell commands for documents and source files, including text containing links. It replaces what was there. For a small change, use fs_edit. A page for the owner to look at is made with artifact_publish.',
      parameters: {
        path: { type: 'string', required: true },
        content: { type: 'string', required: true },
      },
      execute: (args, context) => ctx.workspace.run('fs_write', args, context.signal, fileGuard(context)),
    }),
    defineTool({
      name: 'fs_edit',
      usesHidden: true,
      description: 'Change a part of a text file: oldText must stand in the file exactly once, character for character, and is replaced by newText.',
      parameters: {
        path: { type: 'string', required: true },
        oldText: { type: 'string', required: true },
        newText: { type: 'string', required: true },
        allowMultiple: { type: 'boolean', description: 'True to replace it everywhere in the file.' },
      },
      execute: (args, context) => ctx.workspace.run('fs_edit', args, context.signal, fileGuard(context)),
    }),
    defineTool({
      name: 'fs_list',
      behind: 'fs_read',
      description: 'List a folder with types and sizes, up to 500 entries.',
      parameters: { path: { type: 'string', description: 'Default: your workspace.' } },
      execute: (args, { signal }) => ctx.workspace.run('fs_list', args, signal),
    }),
    defineTool({
      name: 'fs_search',
      behind: 'fs_read',
      description: 'Find the lines with a text in all files under a folder. It leaves out files over 500 KB, and PDF and Office files.',
      parameters: {
        query: { type: 'string', required: true, description: 'Plain text, no pattern.' },
        path: { type: 'string', description: 'Default: your workspace.' },
        maxHits: { type: 'integer', description: '50 without it, 200 at most.' },
      },
      execute: (args, { signal }) => ctx.workspace.run('fs_search', args, signal),
    }),
    defineTool({
      name: 'git_ops',
      description: 'Look at a Git repository in your workspace, or commit in it. A commit with a key or password in it is refused. Everything else, such as clone, pull and push, runs with bash_exec.',
      parameters: {
        op: { type: 'string', required: true, enum: ['status', 'diff', 'log', 'branch', 'commit'] },
        cwd: { type: 'string', description: 'The folder of the repository.' },
        staged: { type: 'boolean', description: 'For diff: what the next commit would hold.' },
        limit: { type: 'integer', description: 'For log: 10 without it, 50 at most.' },
        branch: { type: 'string', description: 'For branch: go to this one. It starts from where you are, and one that exists is moved here. Without it, the branches are listed.' },
        files: { type: 'array', items: { type: 'string' }, description: 'For commit: what to add first. Without it, only what is staged.' },
        message: { type: 'string', description: 'For commit.' },
      },
      execute: (args, { signal }) => ctx.workspace.run('git_ops', args, signal),
    }),
    defineTool({
      name: 'data_query',
      description: 'Ask a question in SQL about a SQLite, CSV or JSON file, or about rows that you pass. It only reads. For arithmetic, pass a SELECT expression without a table or file. An Excel file has to become a CSV file first.',
      parameters: {
        sql: { type: 'string', required: true, description: 'One read-only SELECT or WITH. For CSV or JSON, first inspect SELECT * FROM dataset LIMIT 1. Column names replace punctuation with underscores, e.g. BTC-USD becomes BTC_USD.' },
        filePath: { type: 'string' },
        jsonRows: { type: 'string', description: 'Instead of a file: a list of objects as JSON.' },
        tableName: { type: 'string' },
        limit: { type: 'integer', description: '100 without it, 500 at most.' },
      },
      execute: (args, { signal }) => ctx.workspace.run('data_query', args, signal),
    }),

    ...createWebTools({ ...ctx.web, sources: ctx.sources, ...(ctx.fetchFn === undefined ? {} : { fetchFn: ctx.fetchFn }) }),

    defineTool({
      name: 'ssh_exec',
      runsCommands: true,
      description: 'Run a command on another computer over SSH. That computer has to let in the user who runs you on the server, with an SSH key, and this user must have been connected with it before. For one on the list of mesh_list_nodes, use mesh_dispatch. No key and no password can be given here.',
      parameters: {
        host: { type: 'string', required: true, description: 'Only its name or IP address.' },
        command: { type: 'string', required: true },
        user: { type: 'string' },
        port: { type: 'integer', description: '22 without it.' },
        timeoutMs: { type: 'integer', description: 'Default 30000, at most 180000.' },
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
      description: 'Plan something for later: a reminder or a job that you do at that time. When it is due, you get the prompt as a message and your answer reaches the owner. Use `once` with `at` for one time, `cron` for days and times that repeat, `interval` for every so many minutes, `mail` for whenever new mail comes into a connected mailbox. Also lists, changes, pauses, resumes, starts and deletes plans. For bigger work that begins now there is goal_start.',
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
        const show = ({ nextRunAt, sessionId: _sessionId, intervalMs, createdAt: _createdAt, lastRunAt, timezone, trigger, allowedTools: _allowedTools, ...task }: ScheduledTaskRecord): object => ({
          ...task,
          timezone,
          ...(task.scheduleKind === 'mail' ? { mailFrom: trigger?.from ?? '', mailSubject: trigger?.subject ?? '' } : task.scheduleKind === 'hook' ? {} : { next: ownerTime(nextRunAt, ctx.ownerTimeZone()) }),
          ...(task.scheduleKind === 'interval' ? { intervalMinutes: intervalMs / 60_000 } : {}),
          ...(lastRunAt === undefined ? {} : { last: ownerTime(lastRunAt, ctx.ownerTimeZone()) }),
        })
        const helperId = workBot(callCtx)
        const ownPlans = (): ScheduledTaskRecord[] => store.listScheduledTasks().filter(task => {
          // Older records can have just the sidebar chat. Hide conflicting assignments from both bots.
          const chatBot = helperOfChat(task.sessionId)
          return (chatBot === undefined || chatBot === helperId) && (task.helperId ?? chatBot) === helperId
        })
        const old = op === 'create' || op === 'list' ? undefined : ownPlans().find(task => task.id === args.id)
        if (op !== 'create' && op !== 'list' && old === undefined) throw new Error('There is no such plan. `list` shows them with their ids.')
        const changesTime = [args.at, args.cronExpr, args.intervalMinutes, args.delayMinutes, args.scheduleKind, args.mailFrom, args.mailSubject].some(value => value !== undefined)
        // Preserve both the original plan limits and the caller's current grants.
        const only = [callCtx.allowedTools, old?.allowedTools === undefined ? undefined : new Set(old.allowedTools)].filter(limit => limit !== undefined)
        const maker = { ...(helperId === undefined ? {} : { helperId }), ...(only[0] === undefined ? {} : { allowedTools: [...only[0]].filter(name => only.every(limit => limit.has(name))) }) }
        if (old !== undefined && op === 'update' && !changesTime) {
          const { sessionId, intervalMs, scheduleKind, cronExpr, timezone, trigger, nextRunAt } = old
          const saved = store.updateTask(old.id, {
            sessionId, intervalMs, scheduleKind, timezone, runAt: nextRunAt, prompt: words(args.prompt) || old.prompt, title: words(args.title) || old.title, ...maker,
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
            sessionId: chatForPlan(callCtx.sessionId),
            title: words(args.title) || (old?.title ?? ''),
            prompt,
            ...maker,
            scheduleKind: kind,
            timezone,
            ...(kind === 'interval' ? { intervalMs: minutes * 60_000 } : {}),
            ...(kind === 'mail' ? { intervalMs: MAIL_MINUTES * 60_000, trigger: { from: words(args.mailFrom), subject: words(args.mailSubject) } } : {}),
            ...(kind === 'cron' ? { cronExpr } : {}),
            ...(kind === 'once' ? { runAt } : {}),
          }
          const saved = old !== undefined ? store.updateTask(old.id, plan)
            : /^goal:[^:]+:turn:\d+$/.test(callCtx.sessionId)
              ? store.scheduleForGoal(plan, callCtx.sessionId, callCtx.callId ?? '', args)
              : store.scheduleTask(plan)
          return saved === undefined ? {} : show(saved)
        }
        if (op === 'pause' || op === 'resume') return { changed: store.setTaskEnabled(String(args.id), op === 'resume') }
        if (op === 'run') return { started: ctx.startPlan(String(args.id)) }
        if (op === 'delete') {
          return { deleted: store.deleteScheduledTask(String(args.id ?? '')) }
        }
        return { plans: ownPlans().filter(task => task.enabled || task.scheduleKind !== 'once').map(show) }
      },
    }),
  ]

  return tools
}

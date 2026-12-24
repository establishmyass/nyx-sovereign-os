/**
 * 11 sovereign core weapons for `@nyx-os/agent`:
 * `bash_exec`, `process_manage`, `fs_read`, `fs_write`, `fs_edit`, `fs_list`,
 * `fs_search`, `web_fetch` (SSRF-hardened), `web_search`, `ssh_exec`, `schedule_manage`.
 * @module @nyx-os/agent/weapons/core-weapons
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { isIP } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { defineTool, type CredentialsVault, type NyxTool } from '@nyx-os/kernel'
import { extractDocumentText, isBinaryDocument } from '../doc-extract.ts'
import { isTimeZone, ownerTime, readOwnerTime } from '../owner-time.ts'
import type { AgentSessionStore, ScheduledTaskRecord } from '../session-store.ts'
import {
  assertSafeFilePath,
  buildSanitizedChildEnv,
  wrapSandboxedCommand,
  type PathConfinementMode,
  type SandboxMode,
} from './sandbox.ts'

const execFileAsync = promisify(execFile)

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

/** Return true for loopback, private RFC1918, link-local (169.254.x.x), multicast, or IPv6 ULA/loopback. */
export function isBlockedPrivateIp(ip: string): boolean {
  const family = isIP(ip)
  if (family === 4) {
    const parts = ip.split('.').map(n => Number.parseInt(n, 10))
    const a = parts[0] ?? 0
    const b = parts[1] ?? 0
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a >= 224) return true
    return false
  }
  if (family === 6) {
    const norm = ip.toLowerCase()
    if (norm === '::1' || norm === '::') return true
    if (norm.startsWith('fc') || norm.startsWith('fd')) return true
    if (norm.startsWith('fe80:')) return true
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(norm)
    if (mapped?.[1] !== undefined) return isBlockedPrivateIp(mapped[1])
    return false
  }
  return false
}

export async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`SSRF guard blocked protocol "${parsed.protocol}". Only http/https allowed.`)
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) {
    throw new Error(`SSRF guard blocked internal hostname "${host}".`)
  }
  if (isIP(host) !== 0) {
    if (isBlockedPrivateIp(host)) {
      throw new Error(`SSRF guard blocked private/loopback IP "${host}".`)
    }
    return parsed
  }
  const resolved = await lookup(host, { all: true })
  if (resolved.length === 0) {
    throw new Error(`DNS resolution failed for "${host}".`)
  }
  for (const record of resolved) {
    if (isBlockedPrivateIp(record.address)) {
      throw new Error(`SSRF guard blocked host "${host}" resolving to private IP "${record.address}".`)
    }
  }
  return parsed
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

/** Extract clean readable text and title from raw HTML, stripping script/style/svg noise. */
export function extractReadableHtml(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const decodeEntities = (input: string): string => input
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")

  const title = titleMatch?.[1] !== undefined
    ? decodeEntities(titleMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
    : ''

  let body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')

  body = body.replace(
    /<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, labelHtml: string) => {
      const label = labelHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      return label.length > 0 ? `${label} (${href})` : href
    },
  )
  body = body
    .replace(/<h[1-6][^>]*>/gi, '\n## ')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|section|article|header|footer|h[1-6]|li|ul|ol|table)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')

  body = decodeEntities(body)
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return { title, text: body }
}

export interface CoreWeaponsContext {
  readonly workspaceRoot: string
  readonly getSessionStore: () => AgentSessionStore
  readonly ownerTimeZone: () => string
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
  const fetchImpl = ctx.fetchFn ?? fetch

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
        return { ok: true, path: target, replaced: args.allowMultiple === true ? raw.split(oldText).length - 1 : 1 }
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

    defineTool({
      name: 'web_fetch',
      description: 'Read a web page as text. For a page that needs a click, a sign-in or scripts, use browser_cdp.',
      parameters: {
        url: { type: 'string', required: true },
        maxBytes: { type: 'integer' },
        rawHtml: { type: 'boolean' },
      },
      execute: async (args, callCtx) => {
        const maxBytes = Math.max(256, Math.min(262_144, Number(args.maxBytes ?? 32_768)))
        const signal = callCtx.signal ?? AbortSignal.timeout(15_000)
        let currentUrl = await assertSafeExternalUrl(String(args.url ?? ''))
        let hops = 0
        let res: Response | undefined
        while (hops <= 5) {
          res = await fetchImpl(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            headers: {
              'user-agent': 'NyxOS/4.0 (+https://github.com/establishmyass/nyx-sovereign-os)',
              accept: 'text/html,application/json,text/plain,*/*',
            },
            signal,
          })
          if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get('location')
            if (location === null || location.trim().length === 0) {
              return { ok: false, status: res.status, finalUrl: currentUrl.toString(), redirects: hops, error: 'Redirect missing Location header.' }
            }
            if (hops >= 5) {
              return { ok: false, status: res.status, finalUrl: currentUrl.toString(), redirects: hops, error: 'Too many redirects (max 5).' }
            }
            const nextRaw = new URL(location, currentUrl).toString()
            currentUrl = await assertSafeExternalUrl(nextRaw)
            hops += 1
            continue
          }
          break
        }
        if (res === undefined) {
          return { ok: false, status: 0, error: 'No HTTP response received.' }
        }
        const contentType = res.headers.get('content-type') ?? ''
        const rawText = await res.text()
        if (args.rawHtml !== true && /text\/html|application\/xhtml\+xml/i.test(contentType)) {
          const extracted = extractReadableHtml(rawText)
          return {
            ok: res.ok,
            status: res.status,
            finalUrl: currentUrl.toString(),
            redirects: hops,
            contentType,
            title: extracted.title,
            untrustedExternal: true,
            body: extracted.text.slice(0, maxBytes),
          }
        }
        return {
          ok: res.ok,
          status: res.status,
          finalUrl: currentUrl.toString(),
          redirects: hops,
          contentType,
          untrustedExternal: true,
          body: rawText.slice(0, maxBytes),
        }
      },
    }),

    defineTool({
      name: 'web_search',
      description: 'Search the web. You get titles, addresses and short extracts. Read a page with web_fetch before you rely on it.',
      parameters: {
        query: { type: 'string', required: true },
        limit: { type: 'integer' },
      },
      execute: async (args) => {
        const query = String(args.query ?? '').trim()
        const limit = Math.max(1, Math.min(10, Number(args.limit ?? 5)))
        if (query.length === 0) throw new Error('web_search requires a non-empty query.')
        const braveKey = ctx.resolveVaultSecret('BRAVE_API_KEY')
        if (braveKey) {
          const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`
          const res = await fetch(url, {
            headers: { 'X-Subscription-Token': braveKey, accept: 'application/json' },
            signal: AbortSignal.timeout(12_000),
          })
          if (res.ok) {
            const data = await res.json() as { web?: { results?: { title?: string; url?: string; description?: string }[] } }
            return {
              provider: 'brave',
              results: (data.web?.results ?? []).slice(0, limit).map(r => ({
                title: r.title ?? '',
                url: r.url ?? '',
                snippet: r.description ?? '',
              })),
            }
          }
        }
        const tavilyKey = ctx.resolveVaultSecret('TAVILY_API_KEY')
        if (tavilyKey) {
          const res = await fetch('https://api.tavily.com/search', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ api_key: tavilyKey, query, max_results: limit }),
            signal: AbortSignal.timeout(12_000),
          })
          if (res.ok) {
            const data = await res.json() as { results?: { title?: string; url?: string; content?: string }[] }
            return {
              provider: 'tavily',
              results: (data.results ?? []).slice(0, limit).map(r => ({
                title: r.title ?? '',
                url: r.url ?? '',
                snippet: r.content ?? '',
              })),
            }
          }
        }
        const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
        const res = await fetch(ddgUrl, {
          headers: { 'user-agent': 'NyxOS/1.0' },
          signal: AbortSignal.timeout(12_000),
        })
        const html = await res.text()
        const results: { title: string; url: string; snippet: string }[] = []
        const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
        let m: RegExpExecArray | null
        while ((m = re.exec(html)) !== null && results.length < limit) {
          results.push({
            title: (m[2] ?? '').replace(/<[^>]+>/g, '').trim(),
            url: (m[1] ?? '').trim(),
            snippet: '',
          })
        }
        return { provider: 'duckduckgo-html', results }
      },
    }),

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
        const target = user ? `${user}@${host}` : host
        const port = typeof args.port === 'number' ? String(Math.floor(args.port)) : '22'
        const timeoutMs = Math.max(2000, Math.min(180_000, Number(args.timeoutMs ?? 30_000)))
        const command = String(args.command ?? '')
        const { stdout, stderr } = await execFileAsync(
          'ssh',
          ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-p', port, target, command],
          { timeout: timeoutMs, maxBuffer: 512_000, signal: callCtx.signal },
        )
        return { ok: true, target, stdout: stdout.slice(0, 32_768), stderr: stderr.slice(0, 16_384) }
      },
    }),

    defineTool({
      name: 'schedule_manage',
      description: 'Plan something for later: a reminder or a job that you do at that time. When it is due, you get the prompt as a message and your answer reaches the owner. Use `once` with `at` for one time, `cron` for days and times that repeat, `interval` for every so many minutes. Also lists and deletes plans.',
      parameters: {
        op: { type: 'string', required: true, enum: ['create', 'list', 'delete'] },
        id: { type: 'string', description: 'The plan to delete.' },
        prompt: { type: 'string', description: 'What to do or say then, as a full sentence that makes sense without this conversation.' },
        scheduleKind: { type: 'string', enum: ['once', 'cron', 'interval'] },
        at: { type: 'string', description: 'For `once`: date and time on the owner\'s clock, such as 2026-12-25T09:00.' },
        delayMinutes: { type: 'integer', description: 'For `once`, instead of `at`: minutes from now.' },
        cronExpr: { type: 'string', description: 'For `cron`: minute hour day month weekday, on the owner\'s clock. `0 8 * * 1-5` is every weekday at 8.' },
        intervalMinutes: { type: 'integer', description: 'For `interval`.' },
        timezone: { type: 'string', description: 'Only if the owner means another time zone than their own.' },
      },
      execute: (args, callCtx) => {
        const store = ctx.getSessionStore()
        const op = String(args.op ?? 'list')
        const words = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
        const show = ({ nextRunAt, sessionId: _sessionId, intervalMs, createdAt: _createdAt, lastRunAt, timezone, ...task }: ScheduledTaskRecord): object => ({
          ...task,
          timezone,
          next: ownerTime(nextRunAt, ctx.ownerTimeZone()),
          ...(task.scheduleKind === 'interval' ? { intervalMinutes: intervalMs / 60_000 } : {}),
          ...(lastRunAt === undefined ? {} : { last: ownerTime(lastRunAt, ctx.ownerTimeZone()) }),
        })
        if (op === 'create') {
          const prompt = words(args.prompt)
          if (prompt === '') throw new Error('Say in `prompt` what should happen then.')
          const timezone = words(args.timezone) || ctx.ownerTimeZone()
          if (!isTimeZone(timezone)) throw new Error(`"${timezone}" is no time zone. Use a name such as Europe/Berlin.`)
          const cronExpr = words(args.cronExpr)
          const at = words(args.at)
          const minutes = Number(args.intervalMinutes ?? 0)
          const delay = Number(args.delayMinutes ?? 0)
          const kind = args.scheduleKind === 'cron' || args.scheduleKind === 'once' || args.scheduleKind === 'interval'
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
          if (kind === 'cron' && cronExpr === '') throw new Error('Say in `cronExpr` when.')
          return show(store.scheduleTask({
            sessionId: callCtx.sessionId,
            prompt,
            scheduleKind: kind,
            timezone,
            ...(kind === 'interval' ? { intervalMs: minutes * 60_000 } : {}),
            ...(kind === 'cron' ? { cronExpr } : {}),
            ...(kind === 'once' ? { runAt } : {}),
          }))
        }
        if (op === 'delete') {
          return { deleted: store.deleteScheduledTask(String(args.id ?? '')) }
        }
        return { plans: store.listScheduledTasks().filter(task => task.enabled).map(show) }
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

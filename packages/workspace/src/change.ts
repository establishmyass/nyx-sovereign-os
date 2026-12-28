/** Compare a goal's interrupted file changes without replaying the mutation. */
import { createHash, randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { editAnswer, writeAnswer } from './answers.ts'
import { withWorkspaceFolder } from './files.ts'
import { assertSafeFilePath, isOutsideRoot } from './sandbox.ts'
import type { FileChange, FileChangeGuard, FileChangeState } from './types.ts'

type Args = Readonly<Record<string, unknown>>
export interface ChangeOptions {
  readonly root: string
  readonly real: string
  readonly hidden?: readonly string[]
}
const hash = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')
const MOST = 32 * 1024 * 1024
const UNSAFE = 'The file or its path changed. The earlier operation cannot safely be repeated.'
const BAD_PLAN = 'The workspace did not confirm this exact file change.'
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

/** Workspace-relative lexical name. The writer also verifies the physical destination. */
export function changePath(root: string, path: unknown): string {
  if (typeof path !== 'string' || !path.trim() || /\p{Cc}/u.test(path)) throw new Error('Expected a workspace path.')
  const target = resolve(root, path.trim())
  const name = relative(root, target).split(sep).join('/')
  if (!name || name !== name.trim() || name.length > 500 || /[\\:]/.test(name) || isOutsideRoot(root, target)) throw new Error('A tracked write needs a path in the workspace.')
  return name
}

/** Only arguments actually used by the write are part of its identity. */
export function changeIntent(tool: string, args: Args, canonicalPath: string): string {
  const prefix = ['nyx.file-change.v1', tool, canonicalPath]
  if (tool === 'fs_write') return hash(JSON.stringify([...prefix, String(args.content ?? '')]))
  if (tool === 'fs_edit') return hash(JSON.stringify([...prefix, String(args.oldText ?? ''), String(args.newText ?? ''), args.allowMultiple === true]))
  throw new Error('Only fs_write and fs_edit have file change intents.')
}

function validate(root: string, change: FileChange): void {
  if (changePath(root, change.path) !== change.path || !digest(change.intent) || !digest(change.after) ||
    !(change.before === null || digest(change.before))) throw new Error(BAD_PLAN)
}

export async function inspect(root: string, change: FileChange, read: () => Promise<unknown>, signal?: AbortSignal): Promise<FileChangeState> {
  try {
    signal?.throwIfAborted()
    validate(root, change)
    const current = await read()
    signal?.throwIfAborted()
    return current === change.after ? 'applied' : current === change.before ? 'untouched' : 'unknown'
  } catch { return 'unknown' }
}

/** The edit may no longer match its old text. Compare the preimage with the last intended
 * result before interpreting that as a failure. No previous records go to the worker. */
export function approve(root: string, tool: string, args: Args, preview: unknown, guard: FileChangeGuard, signal?: AbortSignal): FileChange | undefined {
  signal?.throwIfAborted()
  const path = changePath(root, args.path)
  const intent = changeIntent(tool, args, path)
  const plan = preview as Partial<FileChange> & { reason?: unknown }
  if (!plan || plan.path !== path || plan.intent !== intent || !(plan.before === null || digest(plan.before))) throw new Error(BAD_PLAN)
  if (tool === 'fs_write' && plan.after !== hash(String(args.content ?? ''))) throw new Error(BAD_PLAN)
  for (const entry of guard.previous) validate(root, entry)
  const prior = guard.previous.findLast(entry => entry.path === path)
  if (prior) {
    if (prior.intent !== intent && guard.previous.some(entry => entry.path === path && entry.intent === intent)) throw new Error(UNSAFE)
    if (prior.after === plan.before) {
      if (prior.intent === intent) {
        if (tool === 'fs_write' && prior.after !== plan.after) throw new Error(BAD_PLAN)
        return undefined
      }
    } else if (prior.before !== plan.before || prior.intent !== intent || prior.after !== plan.after) throw new Error(UNSAFE)
  }
  if (!digest(plan.after)) throw new Error(typeof plan.reason === 'string' ? plan.reason.slice(0, 500) : BAD_PLAN)
  const change = Object.freeze({ path, intent, before: plan.before, after: plan.after })
  const result: unknown = guard.prepare(change)
  if (result && typeof result === 'object' && 'then' in result) {
    void Promise.resolve(result).catch(() => undefined)
    throw new Error('The change journal must be synchronous.')
  }
  signal?.throwIfAborted()
  return change
}

/** The receiving end of the socket recomputes the proposal immediately before writing. */
export function requireSame(expected: FileChange, actual: FileChange): void {
  if (expected.path !== actual.path || expected.intent !== actual.intent || expected.before !== actual.before ||
    expected.after !== actual.after) throw new Error(UNSAFE)
}

interface Snapshot { readonly bytes: Buffer, readonly sha: string, readonly stat: Stats }

function snapshot(target: string): Snapshot | undefined {
  const info = lstatSync(target, { throwIfNoEntry: false })
  if (!info) return
  if (!info.isFile() || info.nlink !== 1 || info.size > MOST) throw new Error('A tracked change needs a regular, unlinked file up to 32 MiB.')
  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.ino !== info.ino || stat.dev !== info.dev || stat.size !== info.size) throw new Error(UNSAFE)
    const bytes = Buffer.alloc(stat.size)
    for (let at = 0; at < bytes.length;) {
      const count = readSync(fd, bytes, at, bytes.length - at, null)
      if (count === 0) throw new Error(UNSAFE)
      at += count
    }
    const end = fstatSync(fd)
    if (end.size !== stat.size || end.ctimeMs !== stat.ctimeMs || end.nlink !== 1) throw new Error(UNSAFE)
    return { bytes, sha: hash(bytes), stat }
  } finally { closeSync(fd) }
}

function safe({ root, real, hidden }: ChangeOptions, path: string): string {
  if (realpathSync(root) !== real) throw new Error(UNSAFE)
  const target = resolve(real, path)
  const checked = assertSafeFilePath(target, real, { isConfined: true, ...(hidden === undefined ? {} : { hidden }) })
  if (checked !== target) throw new Error(UNSAFE)
  return target
}

function read(options: ChangeOptions, path: string): Snapshot | undefined {
  const target = safe(options, path)
  return withWorkspaceFolder(options.real, dirname(path), place => {
    if (realpathSync(place) !== dirname(target)) throw new Error(UNSAFE)
    return snapshot(join(place, basename(path)))
  }, false)
}

export function observe(options: ChangeOptions, path: string): string | null {
  return read(options, changePath(options.root, path))?.sha ?? null
}

function propose(options: ChangeOptions, tool: string, args: Args) {
  const path = changePath(options.root, args.path)
  const intent = changeIntent(tool, args, path)
  const original = read(options, path)
  const base = { path, intent, before: original?.sha ?? null }
  try {
    if (tool === 'fs_edit' && original && !isUtf8(original.bytes)) throw new Error('A tracked edit needs a UTF-8 text file.')
    const { after, answer } = tool === 'fs_edit' ? editAnswer(path, original?.bytes.toString('utf8') ?? '', args)
      : { after: String(args.content ?? ''), answer: writeAnswer(path, String(args.content ?? '')) }
    if (Buffer.byteLength(after) > MOST) throw new Error('A tracked file can be at most 32 MiB.')
    return { plan: { ...base, after: hash(after) }, after, answer, original }
  } catch (error) {
    return { plan: { ...base, reason: error instanceof Error ? error.message : BAD_PLAN } }
  }
}

export const previewChange = (options: ChangeOptions, tool: string, args: Args): object => propose(options, tool, args).plan

export function trackedChange(options: ChangeOptions, tool: string, args: Args, guard: FileChangeGuard, signal?: AbortSignal): object {
  signal?.throwIfAborted()
  const { plan, original, after, answer } = propose(options, tool, args)
  const change = approve(options.root, tool, args, plan, guard, signal)
  if (!change) return { ok: true, recovered: true, path: plan.path }
  if (after === undefined || answer === undefined) throw new Error(BAD_PLAN)
  const target = safe(options, change.path)
  withWorkspaceFolder(options.real, dirname(change.path), (place) => {
    if (realpathSync(place) !== dirname(target)) throw new Error(UNSAFE)
    const destination = join(place, basename(target))
    const temp = join(place, `.nyx-write-${randomUUID()}`)
    const fd = openSync(temp, 'wx', 0o600)
    let moved = false
    try {
      try {
        writeFileSync(fd, after, 'utf8')
        if (original) {
          if (!(original.stat.mode & 0o200) || (process.getuid && original.stat.uid !== process.getuid())) throw new Error('Cannot safely replace this file.')
          fchmodSync(fd, original.stat.mode & 0o777)
        }
        fsyncSync(fd)
      } finally { closeSync(fd) }
      // Preparation can involve another process. Check the actual pinned directory, file
      // identity and bytes again after preparation and the temporary write.
      if (realpathSync(place) !== dirname(target) || safe(options, change.path) !== target || snapshot(temp)?.sha !== change.after) throw new Error(UNSAFE)
      const current = snapshot(destination)
      if ((current?.sha ?? null) !== change.before || current?.stat.ino !== original?.stat.ino ||
        current?.stat.dev !== original?.stat.dev || current?.stat.ctimeMs !== original?.stat.ctimeMs ||
        (current && lstatSync(destination).ino !== current.stat.ino)) throw new Error(UNSAFE)
      signal?.throwIfAborted()
      if (!current) linkSync(temp, destination) // Exclusive creation. Never replace a newly arrived file.
      else { renameSync(temp, destination); moved = true }
    } finally { if (!moved) unlinkSync(temp) }
  })
  return answer
}

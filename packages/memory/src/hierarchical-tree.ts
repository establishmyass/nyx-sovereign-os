/**
 * Next-Gen Sovereign Memory Tree (Dec 2026):
 * - Unified `nyx://` namespace (`nyx://owner/`, `nyx://projects/`, `nyx://learned/`, `nyx://bots/`)
 * - Progressive L0 (abstract) / L1 (overview) / L2 (full detail) loading
 * - Human-readable Markdown + pure snapshot history (or injected Git runner from `@nyx-os/workspace`)
 * - Retain / Recall / Reflect conflict-resolution lifecycle
 * - 3-Scope Multi-Bot Memory (`shared` | `private:<botId>` | `team:<botA+botB>`)
 * @module @nyx-os/memory/hierarchical-tree
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export type MemoryScope = 'shared' | `private:${string}` | `team:${string}`
export type MemoryLoadDepth = 'L0' | 'L1' | 'L2'

export interface MemoryTreeNode {
  /** Virtual URI, e.g. `nyx://owner/preferences/ui` or `nyx://projects/nyx-os/roadmap`. */
  readonly uri: string
  readonly scope: MemoryScope
  /** L0: 1-line ultra-compact abstract for high-level directory scanning. */
  readonly l0Abstract: string
  /** L1: concise structured overview for working context. */
  readonly l1Overview: string
  /** L2: full verbatim detail, quotes, and provenance. */
  readonly l2Detail: string
  readonly updatedAt: number
  readonly supersededNote?: string
}

export interface GitSnapshotEntry {
  readonly hash: string
  readonly message: string
  readonly date: string
}

/** Injected Git runner supplied by `@nyx-os/workspace` so `@nyx-os/memory` never spawns subprocesses directly. */
export type MemoryGitRunner = (cwd: string, args: readonly string[]) => string

interface LocalSnapshotRecord extends GitSnapshotEntry {
  readonly files: Readonly<Record<string, string>>
}

const VALID_PREFIXES = ['nyx://owner/', 'nyx://projects/', 'nyx://learned/', 'nyx://bots/'] as const
const VALID_SEGMENT = /^[a-zA-Z0-9_-]{1,80}$/
const VALID_MEMORY_SCOPE = /^(?:shared|private:[a-zA-Z0-9._-]+|team:[a-zA-Z0-9._-]+(?:\+[a-zA-Z0-9._-]+)*)$/
const VALID_COMMIT_HASH = /^[a-f0-9]{7,64}$/i
const SNAPSHOT_DIR = '.nyx-snapshots'
const MAX_LOCAL_SNAPSHOTS = 100

function isValidScope(scope: string): scope is MemoryScope {
  return VALID_MEMORY_SCOPE.test(scope)
}

function uriToRelPath(uri: string): string {
  if (typeof uri !== 'string' || /[\r\n\0]/.test(uri)) {
    throw new Error(`Unsafe memory URI "${String(uri)}".`)
  }
  const matched = VALID_PREFIXES.find(p => uri.startsWith(p))
  if (matched === undefined) {
    throw new Error(`Invalid memory URI "${uri}". Must start with one of: ${VALID_PREFIXES.join(', ')}`)
  }
  const body = uri.slice('nyx://'.length)
  if (body.endsWith('/') || body.includes('//')) {
    throw new Error(`Unsafe memory URI "${uri}".`)
  }
  const segments = body.split('/')
  if (segments.length < 2 || segments.some(seg => !VALID_SEGMENT.test(seg))) {
    throw new Error(`Unsafe memory URI "${uri}". Segments must match [a-zA-Z0-9_-].`)
  }
  return `${segments.join('/')}.md`
}

function escapeSectionBody(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim().replace(/^(## L[012] )/gm, '\\$1')
}

function unescapeSectionBody(text: string): string {
  return text.trim().replace(/^\\(## L[012] )/gm, '$1')
}

function parseFrontmatterString(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  if (raw.startsWith('"')) {
    try {
      const parsed = JSON.parse(raw) as unknown
      return typeof parsed === 'string' ? parsed : undefined
    } catch {
      return undefined
    }
  }
  return raw
}

function writeAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, filePath)
}

function renderMarkdown(node: MemoryTreeNode): string {
  return [
    '---',
    `uri: ${JSON.stringify(node.uri)}`,
    `scope: ${JSON.stringify(node.scope)}`,
    `updatedAt: ${node.updatedAt}`,
    ...(node.supersededNote ? [`supersededNote: ${JSON.stringify(node.supersededNote)}`] : []),
    '---',
    '',
    '## L0 Abstract',
    escapeSectionBody(node.l0Abstract),
    '',
    '## L1 Overview',
    escapeSectionBody(node.l1Overview),
    '',
    '## L2 Detail',
    escapeSectionBody(node.l2Detail),
    '',
  ].join('\n')
}

function parseMarkdown(raw: string): MemoryTreeNode | undefined {
  const fmMatch = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw.replace(/\r\n?/g, '\n'))
  if (!fmMatch) return undefined
  const fmLines = fmMatch[1]!.split('\n')
  const meta: Record<string, string> = {}
  for (const line of fmLines) {
    const idx = line.indexOf(':')
    if (idx > 0) meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
  }
  const uri = parseFrontmatterString(meta.uri)
  const scope = parseFrontmatterString(meta.scope)
  if (!uri || !scope || !isValidScope(scope)) return undefined
  const body = fmMatch[2]!
  const section = (heading: string): string => {
    const re = new RegExp(`(?:^|\\n)## ${heading}\\n([\\s\\S]*?)(?=\\n## L[012] |$)`)
    return unescapeSectionBody(re.exec(body)?.[1] ?? '')
  }
  const updatedAt = Number(meta.updatedAt ?? 0)
  const supersededNote = parseFrontmatterString(meta.supersededNote)
  return {
    uri,
    scope,
    l0Abstract: section('L0 Abstract'),
    l1Overview: section('L1 Overview'),
    l2Detail: section('L2 Detail'),
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
    ...(supersededNote !== undefined && supersededNote !== '' ? { supersededNote } : {}),
  }
}

export class GitMarkdownMemoryTree {
  private readonly rootDir: string
  private readonly enableGit: boolean
  private readonly gitRunner: MemoryGitRunner | undefined

  constructor(rootDir: string, enableGit = true, gitRunner?: MemoryGitRunner) {
    this.rootDir = rootDir
    this.enableGit = enableGit
    this.gitRunner = gitRunner
    mkdirSync(this.rootDir, { recursive: true })
    if (this.enableGit && this.gitRunner !== undefined && !existsSync(join(this.rootDir, '.git'))) {
      this.git(['init', '-q'])
      this.git(['config', 'user.name', 'Nyx Memory'])
      this.git(['config', 'user.email', 'memory@nyx.local'])
    }
  }

  private git(args: readonly string[]): string {
    if (this.gitRunner === undefined) {
      throw new Error('No external Git runner injected.')
    }
    return this.gitRunner(this.rootDir, args).trim()
  }

  private assertSafeRelativeMarkdownPath(rel: string): string {
    const unix = rel.replaceAll('\\', '/')
    if (!unix.endsWith('.md') || unix.startsWith('/') || unix.includes('..') || unix.includes('\0')) {
      throw new Error(`Unsafe snapshot file path "${rel}".`)
    }
    const root = resolve(this.rootDir)
    const full = resolve(root, unix)
    const diff = relative(root, full)
    if (diff === '' || diff === '..' || diff.startsWith(`..${sep}`) || isAbsolute(diff)) {
      throw new Error(`Snapshot path "${rel}" escapes memory tree root.`)
    }
    return full
  }

  private readAllMarkdownFiles(): Record<string, string> {
    const files: Record<string, string> = {}
    const walk = (dir: string): void => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === SNAPSHOT_DIR) continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && entry.name.endsWith('.md')) {
          files[relative(this.rootDir, full).replaceAll('\\', '/')] = readFileSync(full, 'utf8')
        }
      }
    }
    walk(this.rootDir)
    return files
  }

  private snapshotIndexPath(): string {
    return join(this.rootDir, SNAPSHOT_DIR, 'history.json')
  }

  private readLocalSnapshots(): LocalSnapshotRecord[] {
    const index = this.snapshotIndexPath()
    if (!existsSync(index)) return []
    try {
      const parsed = JSON.parse(readFileSync(index, 'utf8')) as unknown
      return Array.isArray(parsed) ? parsed as LocalSnapshotRecord[] : []
    } catch {
      return []
    }
  }

  private recordLocalSnapshot(message: string, now: number): void {
    const files = this.readAllMarkdownFiles()
    const history = this.readLocalSnapshots()
    const latest = history[0]
    if (latest !== undefined && JSON.stringify(latest.files) === JSON.stringify(files)) return
    const date = new Date(now).toISOString()
    const hash = createHash('sha256').update(JSON.stringify({ message, date, files })).digest('hex')
    const next: LocalSnapshotRecord[] = [{ hash, message, date, files }, ...history].slice(0, MAX_LOCAL_SNAPSHOTS)
    writeAtomic(this.snapshotIndexPath(), JSON.stringify(next, null, 2))
  }

  /** Retain or Reflect (conflict-resolve) a memory node into the Markdown + snapshot source of truth. */
  retain(
    node: Omit<MemoryTreeNode, 'updatedAt'>,
    commitMessage?: string,
    now = Date.now(),
    requesterBotId = 'primary',
  ): MemoryTreeNode {
    const rel = uriToRelPath(node.uri)
    if (!isValidScope(node.scope)) {
      throw new Error(`Invalid memory scope "${String(node.scope)}".`)
    }
    if (!this.canAccess(node.scope, requesterBotId)) {
      throw new Error(`Bot "${requesterBotId}" cannot write memory node in scope "${node.scope}".`)
    }
    const full = this.assertSafeRelativeMarkdownPath(rel)
    const existing = existsSync(full) ? parseMarkdown(readFileSync(full, 'utf8')) : undefined
    if (existing !== undefined && !this.canAccess(existing.scope, requesterBotId)) {
      throw new Error(`Bot "${requesterBotId}" cannot overwrite memory node "${node.uri}" owned by "${existing.scope}".`)
    }
    const safeNow = Number.isFinite(now) ? now : Date.now()
    const next: MemoryTreeNode = {
      ...node,
      updatedAt: safeNow,
      ...(existing !== undefined && existing.l0Abstract !== node.l0Abstract
        ? { supersededNote: `Previously: ${existing.l0Abstract}` }
        : {}),
    }
    writeAtomic(full, renderMarkdown(next))
    if (this.enableGit) {
      const message = commitMessage ?? `retain ${node.uri}`
      if (this.gitRunner !== undefined) {
        this.git(['add', '--', rel])
        const status = this.git(['status', '--porcelain'])
        if (status !== '') {
          this.git(['commit', '-q', '-m', message])
        }
      } else {
        this.recordLocalSnapshot(message, safeNow)
      }
    }
    return next
  }

  /** Read a single node at progressive depth L0 / L1 / L2, enforcing 3-scope access control. */
  recall(uri: string, depth: MemoryLoadDepth = 'L1', requesterBotId = 'primary'): string | undefined {
    if (typeof requesterBotId !== 'string' || requesterBotId.trim() === '') return undefined
    const rel = uriToRelPath(uri)
    const full = this.assertSafeRelativeMarkdownPath(rel)
    if (!existsSync(full)) return undefined
    const node = parseMarkdown(readFileSync(full, 'utf8'))
    if (node === undefined) return undefined
    if (!this.canAccess(node.scope, requesterBotId)) return undefined
    if (depth === 'L0') return `[${node.uri}] ${node.l0Abstract}`
    if (depth === 'L1') return `[${node.uri}]\n${node.l0Abstract}\n${node.l1Overview}`
    return `[${node.uri}]\n${node.l0Abstract}\n${node.l1Overview}\n\n${node.l2Detail}`
  }

  /** Directory recursive L0 scan under a `nyx://` prefix, scoped to the requesting bot. */
  listPrefix(uriPrefix: string, requesterBotId = 'primary'): MemoryTreeNode[] {
    if (typeof requesterBotId !== 'string' || requesterBotId.trim() === '') return []
    const trimmed = uriPrefix.trim()
    const matchAll = trimmed === '' || trimmed === 'nyx://'
    const normalizedBase = trimmed.replace(/\/+$/, '')
    const matchesUri = (uri: string): boolean => {
      if (matchAll) return uri.startsWith('nyx://')
      return uri === normalizedBase || uri.startsWith(`${normalizedBase}/`)
    }
    const out: MemoryTreeNode[] = []
    const walk = (dir: string): void => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === SNAPSHOT_DIR) continue
        const p = join(dir, entry.name)
        if (entry.isDirectory()) walk(p)
        else if (entry.isFile() && entry.name.endsWith('.md')) {
          const parsed = parseMarkdown(readFileSync(p, 'utf8'))
          if (parsed !== undefined && matchesUri(parsed.uri) && this.canAccess(parsed.scope, requesterBotId)) {
            out.push(parsed)
          }
        }
      }
    }
    walk(this.rootDir)
    return out.sort((a, b) => a.uri.localeCompare(b.uri))
  }

  history(limit = 20): GitSnapshotEntry[] {
    if (!this.enableGit) return []
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(MAX_LOCAL_SNAPSHOTS, Math.floor(limit))) : 20
    if (this.gitRunner !== undefined) {
      try {
        const raw = this.git(['log', '-n', String(safeLimit), '--pretty=format:%H%x1f%s%x1f%cI'])
        if (raw === '') return []
        return raw.split('\n').map(line => {
          const [hash = '', message = '', date = ''] = line.split('\x1f')
          return { hash, message, date }
        })
      } catch {
        return []
      }
    }
    return this.readLocalSnapshots().slice(0, safeLimit).map(({ hash, message, date }) => ({ hash, message, date }))
  }

  rollback(commitHash: string): void {
    if (!this.enableGit) throw new Error('Git snapshots are disabled.')
    const cleanHash = typeof commitHash === 'string' ? commitHash.trim() : ''
    if (!VALID_COMMIT_HASH.test(cleanHash)) {
      throw new Error(`Invalid snapshot hash "${commitHash}".`)
    }
    if (this.gitRunner !== undefined) {
      const targetFiles = new Set(
        this.git(['ls-tree', '-r', '--name-only', cleanHash])
          .split('\n')
          .map(line => line.trim())
          .filter(line => line.endsWith('.md')),
      )
      for (const currentRel of Object.keys(this.readAllMarkdownFiles())) {
        if (!targetFiles.has(currentRel)) {
          rmSync(this.assertSafeRelativeMarkdownPath(currentRel), { force: true })
        }
      }
      this.git(['checkout', cleanHash, '--', '.'])
      this.git(['add', '-A', '--', '.'])
      const status = this.git(['status', '--porcelain'])
      if (status !== '') {
        this.git(['commit', '-q', '-m', `rollback to ${cleanHash.slice(0, 8)}`])
      }
      return
    }
    const target = this.readLocalSnapshots().find(item => item.hash === cleanHash || item.hash.startsWith(cleanHash))
    if (target === undefined) throw new Error(`Snapshot "${cleanHash}" not found.`)
    // Validate all snapshot paths before mutating disk state.
    const validatedEntries = Object.entries(target.files).map(([rel, content]) => [
      rel.replaceAll('\\', '/'),
      this.assertSafeRelativeMarkdownPath(rel),
      content,
    ] as const)
    const targetSet = new Set(validatedEntries.map(([rel]) => rel))
    // Remove markdown files added after the target snapshot.
    for (const currentRel of Object.keys(this.readAllMarkdownFiles())) {
      if (!targetSet.has(currentRel)) {
        rmSync(this.assertSafeRelativeMarkdownPath(currentRel), { force: true })
      }
    }
    for (const [, full, content] of validatedEntries) {
      writeAtomic(full, content)
    }
    this.recordLocalSnapshot(`rollback to ${cleanHash.slice(0, 8)}`, Date.now())
  }

  private canAccess(scope: MemoryScope, botId: string): boolean {
    if (typeof botId !== 'string' || botId.trim() === '') return false
    if (scope === 'shared' || botId === 'primary') return true
    if (scope.startsWith('private:')) return scope === `private:${botId}`
    if (scope.startsWith('team:')) {
      const members = scope.slice('team:'.length).split('+').filter(Boolean)
      return members.includes(botId)
    }
    return false
  }

  relativePathOf(uri: string): string {
    return relative(this.rootDir, join(this.rootDir, uriToRelPath(uri)))
  }
}

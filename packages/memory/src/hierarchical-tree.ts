/**
 * Next-Gen Sovereign Memory Tree (Dec 2026):
 * - Unified `nyx://` namespace (`nyx://owner/`, `nyx://projects/`, `nyx://learned/`, `nyx://bots/`)
 * - Progressive L0 (abstract) / L1 (overview) / L2 (full detail) loading
 * - Human-readable Markdown + pure snapshot history (or injected Git runner from `@nyx-os/workspace`)
 * - Retain / Recall / Reflect conflict-resolution lifecycle
 * - 3-Scope Multi-Bot Memory (`shared` | `private:<botId>` | `team:<botA+botB>`)
 * @module @nyx-os/memory/hierarchical-tree
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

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
const SNAPSHOT_DIR = '.nyx-snapshots'

function uriToRelPath(uri: string): string {
  const matched = VALID_PREFIXES.find(p => uri.startsWith(p))
  if (matched === undefined) {
    throw new Error(`Invalid memory URI "${uri}". Must start with one of: ${VALID_PREFIXES.join(', ')}`)
  }
  const clean = uri.slice('nyx://'.length).replace(/[^a-zA-Z0-9/_-]/g, '-').replace(/\/+/g, '/').replace(/^\/|\/$/g, '')
  if (clean.includes('..') || clean === '') throw new Error(`Unsafe memory URI "${uri}".`)
  return `${clean}.md`
}

function renderMarkdown(node: MemoryTreeNode): string {
  return [
    '---',
    `uri: ${node.uri}`,
    `scope: ${node.scope}`,
    `updatedAt: ${node.updatedAt}`,
    ...(node.supersededNote ? [`supersededNote: ${JSON.stringify(node.supersededNote)}`] : []),
    '---',
    '',
    '## L0 Abstract',
    node.l0Abstract.trim(),
    '',
    '## L1 Overview',
    node.l1Overview.trim(),
    '',
    '## L2 Detail',
    node.l2Detail.trim(),
    '',
  ].join('\n')
}

function parseMarkdown(raw: string): MemoryTreeNode | undefined {
  const fmMatch = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw)
  if (!fmMatch) return undefined
  const fmLines = fmMatch[1]!.split('\n')
  const meta: Record<string, string> = {}
  for (const line of fmLines) {
    const idx = line.indexOf(':')
    if (idx > 0) meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
  }
  const body = fmMatch[2]!
  const section = (heading: string): string => {
    const re = new RegExp(`## ${heading}\\n([\\s\\S]*?)(?=\\n## L[012] |$)`)
    return re.exec(body)?.[1]?.trim() ?? ''
  }
  if (!meta.uri || !meta.scope) return undefined
  return {
    uri: meta.uri,
    scope: meta.scope as MemoryScope,
    l0Abstract: section('L0 Abstract'),
    l1Overview: section('L1 Overview'),
    l2Detail: section('L2 Detail'),
    updatedAt: Number(meta.updatedAt ?? 0),
    ...(meta.supersededNote ? { supersededNote: JSON.parse(meta.supersededNote) as string } : {}),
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

  private readAllMarkdownFiles(): Record<string, string> {
    const files: Record<string, string> = {}
    const walk = (dir: string): void => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === SNAPSHOT_DIR) continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.name.endsWith('.md')) {
          files[relative(this.rootDir, full)] = readFileSync(full, 'utf8')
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
    mkdirSync(join(this.rootDir, SNAPSHOT_DIR), { recursive: true })
    const next: LocalSnapshotRecord[] = [{ hash, message, date, files }, ...history]
    writeFileSync(this.snapshotIndexPath(), JSON.stringify(next, null, 2), 'utf8')
  }

  /** Retain or Reflect (conflict-resolve) a memory node into the Markdown + snapshot source of truth. */
  retain(node: Omit<MemoryTreeNode, 'updatedAt'>, commitMessage?: string, now = Date.now()): MemoryTreeNode {
    const rel = uriToRelPath(node.uri)
    const full = join(this.rootDir, rel)
    mkdirSync(dirname(full), { recursive: true })
    const existing = existsSync(full) ? parseMarkdown(readFileSync(full, 'utf8')) : undefined
    const next: MemoryTreeNode = {
      ...node,
      updatedAt: now,
      ...(existing !== undefined && existing.l0Abstract !== node.l0Abstract
        ? { supersededNote: `Previously: ${existing.l0Abstract}` }
        : {}),
    }
    writeFileSync(full, renderMarkdown(next), 'utf8')
    if (this.enableGit) {
      const message = commitMessage ?? `retain ${node.uri}`
      if (this.gitRunner !== undefined) {
        this.git(['add', rel])
        const status = this.git(['status', '--porcelain'])
        if (status !== '') {
          this.git(['commit', '-q', '-m', message])
        }
      } else {
        this.recordLocalSnapshot(message, now)
      }
    }
    return next
  }

  /** Read a single node at progressive depth L0 / L1 / L2, enforcing 3-scope access control. */
  recall(uri: string, depth: MemoryLoadDepth = 'L1', requesterBotId = 'primary'): string | undefined {
    const rel = uriToRelPath(uri)
    const full = join(this.rootDir, rel)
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
    const out: MemoryTreeNode[] = []
    const walk = (dir: string): void => {
      if (!existsSync(dir)) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || entry.name === SNAPSHOT_DIR) continue
        const p = join(dir, entry.name)
        if (entry.isDirectory()) walk(p)
        else if (entry.name.endsWith('.md')) {
          const parsed = parseMarkdown(readFileSync(p, 'utf8'))
          if (parsed !== undefined && parsed.uri.startsWith(uriPrefix) && this.canAccess(parsed.scope, requesterBotId)) {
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
    if (this.gitRunner !== undefined) {
      try {
        const raw = this.git(['log', '-n', String(limit), '--pretty=format:%H%x1f%s%x1f%cI'])
        if (raw === '') return []
        return raw.split('\n').map(line => {
          const [hash = '', message = '', date = ''] = line.split('\x1f')
          return { hash, message, date }
        })
      } catch {
        return []
      }
    }
    return this.readLocalSnapshots().slice(0, limit).map(({ hash, message, date }) => ({ hash, message, date }))
  }

  rollback(commitHash: string): void {
    if (!this.enableGit) throw new Error('Git snapshots are disabled.')
    if (this.gitRunner !== undefined) {
      this.git(['checkout', commitHash, '--', '.'])
      const status = this.git(['status', '--porcelain'])
      if (status !== '') {
        this.git(['commit', '-q', '-m', `rollback to ${commitHash.slice(0, 8)}`])
      }
      return
    }
    const target = this.readLocalSnapshots().find(item => item.hash === commitHash || item.hash.startsWith(commitHash))
    if (target === undefined) throw new Error(`Snapshot "${commitHash}" not found.`)
    for (const [rel, content] of Object.entries(target.files)) {
      const full = join(this.rootDir, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content, 'utf8')
    }
    this.recordLocalSnapshot(`rollback to ${commitHash.slice(0, 8)}`, Date.now())
  }

  private canAccess(scope: MemoryScope, botId: string): boolean {
    if (scope === 'shared' || botId === 'primary') return true
    if (scope.startsWith('private:')) return scope === `private:${botId}`
    if (scope.startsWith('team:')) {
      const members = scope.slice('team:'.length).split('+')
      return members.includes(botId)
    }
    return false
  }

  relativePathOf(uri: string): string {
    return relative(this.rootDir, join(this.rootDir, uriToRelPath(uri)))
  }
}

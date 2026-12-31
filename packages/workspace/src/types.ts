/**
 * Where Nyx works: her files and the programs that she runs.
 * @module @nyx-os/workspace/types
 */

import type { Duplex, Readable, Writable } from 'node:stream'

/** What her tools can have done in the workspace. */
export const JOBS = ['bash_exec', 'process_manage', 'fs_read', 'fs_write', 'fs_edit', 'fs_list', 'fs_search', 'git_ops', 'data_query'] as const
export type JobName = typeof JOBS[number]

/** A durable write intent. All digests are SHA-256. A null preimage means a missing file. */
export interface FileChange {
  readonly path: string
  readonly intent: string
  readonly before: string | null
  readonly after: string
}

/** Supplied by the goal runner, never parsed out of tool arguments. */
export interface FileChangeGuard {
  /** Oldest first, only changes from the unfinished work being recovered. */
  readonly previous: readonly FileChange[]
  /** Persist synchronously before any write. Throwing cancels the operation. */
  prepare(change: FileChange): void
}

export type FileChangeState = 'applied' | 'untouched' | 'unknown'

export interface WorkspaceFile {
  /** From the workspace on, with slashes. */
  readonly path: string
  readonly size: number
  readonly changedAt: number
}

export interface OpenFile {
  readonly name: string
  readonly size: number
  readonly content: Readable
}

/** A file on its way into a backup. */
export interface KeptFile {
  readonly path: string
  readonly mode: number
  readonly size: number
  readonly content: AsyncIterable<Buffer>
}

/** A program of somebody else, such as one of a plugin. */
export interface ProgramToStart {
  /** Whose it is, in small letters, digits and "_". In a container it has a user and a folder of its own by this name. */
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  /** What it gets besides what every program needs. Its keys stand here too. */
  readonly env: Readonly<Record<string, string>>
  /** Where it starts and keeps files on this computer. Into a container these come along, the first time. */
  readonly folder?: string | undefined
}

/** One that runs. It waits while nobody reads what it says. */
export interface RunningProgram {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  /** Comes at its end. The problem says why it couldn't start, or why nobody hears it any more. */
  readonly ended: Promise<{ readonly code: number, readonly problem?: string }>
  kill(): void
}

/** What keeps her programs away from everything else, for the owner to see. */
export interface WorkspaceView {
  /** A container of its own, walls that this computer builds, or nothing. */
  readonly kind: 'container' | 'walls' | 'open'
  /** Why it isn't better, in plain words. Empty when nothing is wrong. */
  readonly problem: string
}

/** A folder of the owner that her programs behind the walls can see. */
export interface AllowedFolder {
  readonly path: string
  /** Without it they can only read. */
  readonly mayChange: boolean
}

/** Where programs in the workspace reach the app. */
export interface InsideAddress {
  readonly address: string
  close(): void
}

export interface Workspace {
  /** The folder as her programs see it. */
  readonly root: string
  describe(): WorkspaceView
  /** Whether nothing of Nyx herself can be reached from there: no memory, no key, no sign-in, no network of the owner. */
  isSeparate(): boolean
  /** Do the work of a tool. What comes back can hold anything that a program there wrote. */
  /** A foreground shell with no network or app bridges. Never fall back to run on failure. */
  runOffline?(args: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown>
  run(job: JobName, args: Readonly<Record<string, unknown>>, signal?: AbortSignal, guard?: FileChangeGuard): Promise<unknown>
  /** Read only the original workspace path, with the same safety checks as the guarded write. */
  inspectChange(change: FileChange, signal?: AbortSignal): Promise<FileChangeState>
  /** Start a program of somebody else. In a container of her own, hers can't get at its keys and files there. */
  startProgram(program: ProgramToStart): Promise<RunningProgram>
  /** Give the programs in there an address that leads to the app. Only where nothing else of the app can be reached from there. */
  serveInside?(answer: (line: Duplex) => void): InsideAddress | undefined
  /** A plugin was removed, and with it all that its program kept. */
  forgetProgram(name: string): Promise<void>
  /** Put a new file into a folder. It never replaces one, so the path that comes back can have another name. */
  save(folder: string, name: string, content: Buffer): Promise<string>
  /** Take a file with all that is in it. Only from the workspace, and at most so many bytes. */
  take(path: string, most: number): Promise<{ readonly name: string, readonly content: Buffer }>
  /** Open a file for the owner. Undefined when there is none, when it is hidden or lies outside. */
  open(path: string): Promise<OpenFile | undefined>
  /** The files that changed last. */
  list(limit?: number): Promise<WorkspaceFile[]>
  makeFolder(path: string): Promise<void>
  /** All files for a backup, one after the other. The number at the end says how many were left out. */
  keep(): AsyncGenerator<KeptFile, number>
  /** For whoever starts another program on it, such as the worker that writes backups. */
  readonly address: WorkspaceAddress
  close(): Promise<void>
}

export interface WorkspaceAddress {
  readonly root: string
  /** The folder with the sockets of the container. */
  readonly door?: string
}

/** What the container says about itself. */
export interface DoorStatus {
  readonly isSeparate: boolean
  /** Why it isn't, in plain words. */
  readonly problem: string
  /** Changes with each start. */
  readonly boot: string
  readonly freeBytes: number
  readonly packages: readonly string[]
  /** Where programs in there find the way to the app. */
  readonly inward: number
}

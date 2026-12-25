/**
 * Where Nyx works: her files and the programs that she runs.
 * @module @nyx-os/workspace/types
 */

import type { Readable } from 'node:stream'

/** What her tools can have done in the workspace. */
export const JOBS = ['bash_exec', 'process_manage', 'fs_read', 'fs_write', 'fs_edit', 'fs_list', 'fs_search', 'git_ops', 'data_query'] as const
export type JobName = typeof JOBS[number]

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

export interface Workspace {
  /** The folder as her programs see it. */
  readonly root: string
  /** Whether nothing of Nyx herself can be reached from there: no memory, no key, no sign-in, no network of the owner. */
  isSeparate(): boolean
  /** Do the work of a tool. What comes back can hold anything that a program there wrote. */
  run(job: JobName, args: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown>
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
}

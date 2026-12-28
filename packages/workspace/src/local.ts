/**
 * The workspace as a folder on this computer. Programs run beside Nyx here, with the rights of her user.
 * @module @nyx-os/workspace/local
 */

import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { inspect, observe, previewChange, trackedChange, type ChangeOptions } from './change.ts'
import { withWorkspaceFolder, keepWorkspaceFiles, listWorkspaceFiles, openWorkspaceFile, saveWorkspaceFile, takeWorkspaceFile } from './files.ts'
import { WorkspaceJobs, type JobOptions } from './jobs.ts'
import { startBesideHer } from './programs.ts'
import type { FileChange, FileChangeGuard, FileChangeState, JobName, KeptFile, OpenFile, ProgramToStart, RunningProgram, Workspace, WorkspaceAddress, WorkspaceFile, WorkspaceView } from './types.ts'

export class LocalWorkspace implements Workspace {
  readonly root: string
  private readonly jobs: WorkspaceJobs
  private readonly options: JobOptions
  private anchored: ChangeOptions | undefined
  private readonly problem: string

  /** @param options `problem`: why nothing keeps her programs away from the rest here */
  constructor({ problem = '', ...options }: JobOptions & { readonly problem?: string }) {
    this.root = resolve(options.root)
    this.problem = problem
    this.options = { ...options, root: this.root }
    this.jobs = new WorkspaceJobs(this.options)
  }

  get address(): WorkspaceAddress { return { root: this.root } }
  isSeparate(): boolean { return false }
  describe(): WorkspaceView { return { kind: 'open', problem: this.problem } }
  private get changing(): ChangeOptions {
    return this.anchored ??= { ...this.options, real: realpathSync(this.root) }
  }
  async run(job: JobName, args: Readonly<Record<string, unknown>>, signal?: AbortSignal, guard?: FileChangeGuard): Promise<unknown> {
    return guard === undefined ? this.jobs.run(job, args, signal) : trackedChange(this.changing, job, args, guard, signal)
  }
  previewChange(job: JobName, args: Readonly<Record<string, unknown>>): object { return previewChange(this.changing, job, args) }
  observe(path: string): string | null { return observe(this.changing, path) }
  inspectChange(change: FileChange, signal?: AbortSignal): Promise<FileChangeState> {
    return inspect(this.root, change, async () => this.observe(change.path), signal)
  }
  async startProgram(program: ProgramToStart): Promise<RunningProgram> { return startBesideHer(program) }
  async forgetProgram(): Promise<void> { /* What it kept lies with her own data, where the plugins clear up. */ }
  async save(folder: string, name: string, content: Buffer): Promise<string> { return saveWorkspaceFile(this.root, folder, name, content) }
  async take(path: string, most: number): Promise<{ readonly name: string, readonly content: Buffer }> { return takeWorkspaceFile(this.root, path, most) }
  async open(path: string): Promise<OpenFile | undefined> { return openWorkspaceFile(this.root, path) }
  async list(limit?: number): Promise<WorkspaceFile[]> { return listWorkspaceFiles(this.root, limit) }
  async makeFolder(path: string): Promise<void> { withWorkspaceFolder(this.root, path, () => undefined) }
  keep(): AsyncGenerator<KeptFile, number> { return keepWorkspaceFiles(this.root) }
  async close(): Promise<void> { this.jobs.stop() }
}

/**
 * The workspace as a folder on this computer. Programs run beside Nyx here, with the rights of her user.
 * @module @nyx-os/workspace/local
 */

import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { keepWorkspaceFiles, listWorkspaceFiles, openWorkspaceFile, saveWorkspaceFile, takeWorkspaceFile } from './files.ts'
import { WorkspaceJobs, type JobOptions } from './jobs.ts'
import { startBesideHer } from './programs.ts'
import type { JobName, KeptFile, OpenFile, ProgramToStart, RunningProgram, Workspace, WorkspaceAddress, WorkspaceFile } from './types.ts'

export class LocalWorkspace implements Workspace {
  readonly root: string
  private readonly jobs: WorkspaceJobs

  constructor(options: JobOptions) {
    this.root = resolve(options.root)
    this.jobs = new WorkspaceJobs({ ...options, root: this.root })
  }

  get address(): WorkspaceAddress { return { root: this.root } }
  isSeparate(): boolean { return false }
  run(job: JobName, args: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<unknown> { return this.jobs.run(job, args, signal) }
  async startProgram(program: ProgramToStart): Promise<RunningProgram> { return startBesideHer(program) }
  async forgetProgram(): Promise<void> { /* What it kept lies with her own data, where the plugins clear up. */ }
  async save(folder: string, name: string, content: Buffer): Promise<string> { return saveWorkspaceFile(this.root, folder, name, content) }
  async take(path: string, most: number): Promise<{ readonly name: string, readonly content: Buffer }> { return takeWorkspaceFile(this.root, path, most) }
  async open(path: string): Promise<OpenFile | undefined> { return openWorkspaceFile(this.root, path) }
  async list(limit?: number): Promise<WorkspaceFile[]> { return listWorkspaceFiles(this.root, limit) }
  async makeFolder(path: string): Promise<void> { mkdirSync(resolve(this.root, path), { recursive: true }) }
  keep(): AsyncGenerator<KeptFile, number> { return keepWorkspaceFiles(this.root) }
  async close(): Promise<void> { this.jobs.stop() }
}

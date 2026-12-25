/**
 * Runs a command with an end: by itself, after its time, or when the owner stops her. All programs that it started end with it.
 * @module @nyx-os/workspace/commands
 */

import { spawn, type ChildProcess } from 'node:child_process'

const HALF = 16_000

/** The start and the end of what a program writes. The middle of a long output says least. */
export class Output {
  private head = ''
  private tail = ''
  private left = 0
  private readonly half: number

  constructor(half: number = HALF) { this.half = half }

  add(chunk: Buffer | string): void {
    let text = chunk.toString()
    const room = this.half - this.head.length
    if (room > 0) { this.head += text.slice(0, room); text = text.slice(room) }
    if (text === '') return
    this.tail += text
    if (this.tail.length > this.half) { this.left += this.tail.length - this.half; this.tail = this.tail.slice(-this.half) }
  }

  get text(): string { return this.left === 0 ? this.head + this.tail : `${this.head}\n[… ${this.left} characters left out …]\n${this.tail}` }
}

/** Ends a program and all that it started. */
export function endGroup(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (child.pid === undefined) return
  try { process.kill(-child.pid, signal) } catch { child.kill(signal) }
}

/** Whether anything of its group still runs, after the program itself has ended. */
function isRunning(child: ChildProcess): boolean {
  if (child.pid === undefined || process.platform === 'win32') return false
  try { process.kill(-child.pid, 0); return true } catch { return false }
}

export interface CommandResult {
  readonly ok: boolean
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly stopped?: string
  readonly hint?: string
}

export function runCommand(file: string, args: readonly string[], options: { readonly cwd: string, readonly env: NodeJS.ProcessEnv, readonly timeoutMs: number, readonly signal?: AbortSignal }): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
    const [out, err] = [new Output(), new Output()]
    let stopped: string | undefined
    let ended: NodeJS.Timeout | undefined
    let hint: string | undefined
    const stop = (why: string): void => {
      stopped ??= why
      endGroup(child, 'SIGTERM')
      ended ??= setTimeout(() => { endGroup(child) }, 2000)
    }
    const timer = setTimeout(() => { stop(`It ran for ${Math.round(options.timeoutMs / 1000)} seconds and was stopped. Give it more time with timeoutMs, or start it with process_manage.`) }, options.timeoutMs)
    const onAbort = (): void => { stop('It was stopped.') }
    if (options.signal?.aborted === true) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    const finish = (code: number, problem = ''): void => {
      clearTimeout(timer)
      clearTimeout(ended)
      options.signal?.removeEventListener('abort', onAbort)
      if (problem !== '') err.add(problem)
      resolve({ ok: code === 0 && stopped === undefined, exitCode: code, stdout: out.text, stderr: err.text, ...(stopped === undefined ? {} : { stopped }), ...(hint === undefined ? {} : { hint }) })
    }
    child.stdout.on('data', (chunk: Buffer) => { out.add(chunk) })
    child.stderr.on('data', (chunk: Buffer) => { err.add(chunk) })
    child.on('error', (error) => { finish(127, error.message) })
    child.on('exit', (code, signal) => {
      child.once('close', () => { finish(code ?? (signal === null ? 1 : 137)) })
      if (!isRunning(child)) return
      // What it left in the background would hold on to the output, and nobody would ever end it.
      endGroup(child)
      if (stopped === undefined) hint = 'What it left running in the background was ended with it. Start such a program with process_manage.'
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy() }, 500).unref()
    })
  })
}

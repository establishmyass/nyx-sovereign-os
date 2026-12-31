/**
 * Runs a command with an end: by itself, after its time, or when the owner stops her. All programs that it started end with it.
 * @module @nyx-os/workspace/commands
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const HALF = 16_000
const MAX_SPILL_BYTES = 4 * 1024 * 1024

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

  get truncated(): boolean { return this.left > 0 }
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
  readonly outputFile?: string
  readonly stopped?: string
  readonly hint?: string
}

export function runCommand(
  file: string,
  args: readonly string[],
  options: {
    readonly cwd: string
    readonly env: NodeJS.ProcessEnv
    readonly timeoutMs: number
    readonly signal?: AbortSignal
    /** When output is truncated, spill complete output (up to 4 MB) to this directory. */
    readonly spillDir?: string
    readonly spillRelativeDir?: string
  },
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
    // Compact model-facing previews only when the full log can be recovered.
    const half = options.spillDir ? 6_000 : HALF
    const [out, err] = [new Output(half), new Output(half)]
    const rawOut: Buffer[] = []
    const rawErr: Buffer[] = []
    let rawBytes = 0
    let rawCapped = false
    const capture = (target: Buffer[], chunk: Buffer): void => {
      if (!options.spillDir || rawCapped) return
      const room = MAX_SPILL_BYTES - rawBytes
      if (room <= 0) { rawCapped = true; return }
      if (chunk.length <= room) { target.push(chunk); rawBytes += chunk.length }
      else { target.push(chunk.subarray(0, room)); rawBytes += room; rawCapped = true }
    }
    let stopped: string | undefined
    let ended: NodeJS.Timeout | undefined
    let hint: string | undefined
    const stop = (why: string): void => {
      stopped ??= why
      endGroup(child, 'SIGTERM')
      ended ??= setTimeout(() => { endGroup(child) }, 2000)
    }
    const timer = setTimeout(() => { stop(`It ran for ${Math.round(options.timeoutMs / 1000)} seconds and was stopped. Give it more time with timeoutSeconds/timeoutMs, or start it with background: true / process_manage.`) }, options.timeoutMs)
    const onAbort = (): void => { stop('It was stopped.') }
    if (options.signal?.aborted === true) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    const finish = (code: number, problem = ''): void => {
      clearTimeout(timer)
      clearTimeout(ended)
      options.signal?.removeEventListener('abort', onAbort)
      if (problem !== '') err.add(problem)
      let outputFile: string | undefined
      if (options.spillDir && (out.truncated || err.truncated)) {
        try {
          mkdirSync(options.spillDir, { recursive: true })
          const name = `cmd-${Date.now()}-${randomBytes(3).toString('hex')}.log`
          const full = [
            rawOut.length > 0 ? Buffer.concat(rawOut).toString('utf8') : '',
            rawErr.length > 0 ? `\n--- stderr ---\n${Buffer.concat(rawErr).toString('utf8')}` : '',
            rawCapped ? '\n[… output log capped at 4 MB …]\n' : '',
          ].filter(Boolean).join('')
          writeFileSync(join(options.spillDir, name), full, 'utf8')
          outputFile = `${options.spillRelativeDir ?? '.nyx-jobs'}/${name}`
          const spillNote = `Full output saved to ${outputFile} (inspect with fs_read or grep).`
          hint = hint ? `${hint} ${spillNote}` : spillNote
        } catch { /* Non-fatal if workspace is read-only. */ }
      }
      resolve({
        ok: code === 0 && stopped === undefined,
        exitCode: code,
        stdout: out.text,
        stderr: err.text,
        ...(outputFile === undefined ? {} : { outputFile }),
        ...(stopped === undefined ? {} : { stopped }),
        ...(hint === undefined ? {} : { hint }),
      })
    }
    child.stdout.on('data', (chunk: Buffer) => { out.add(chunk); capture(rawOut, chunk) })
    child.stderr.on('data', (chunk: Buffer) => { err.add(chunk); capture(rawErr, chunk) })
    child.on('error', (error) => { finish(127, error.message) })
    child.on('exit', (code, signal) => {
      child.once('close', () => { finish(code ?? (signal === null ? 1 : 137)) })
      if (!isRunning(child)) return
      // What it left in the background would hold on to the output, and nobody would ever end it.
      endGroup(child)
      if (stopped === undefined) hint = 'What it left running in the background was ended with it. Start such a program with background: true or process_manage.'
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy() }, 500).unref()
    })
  })
}

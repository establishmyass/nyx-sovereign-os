/**
 * Small settings that the owner changes in the app, kept in one readable JSON file. Secrets belong in the vault.
 * @module @nyx-os/kernel/settings
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export class SettingsStore {
  private readonly path: string | undefined
  private values: Record<string, unknown> = {}
  /** The file was damaged, so every choice in it is back at what it was on the first day. */
  readonly wasBroken: boolean = false

  /** Without a path the settings last as long as the program. */
  constructor(path?: string) {
    this.path = path
    if (path === undefined) return
    if (!existsSync(path)) {
      this.wasBroken = existsSync(path + '.broken')
      return
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Invalid settings file')
      this.values = parsed as Record<string, unknown>
    } catch {
      // Keep the broken file for the owner to look at, and start with the defaults, which are the careful ones.
      renameSync(path, `${path}.broken`)
      this.wasBroken = true
    }
  }

  /** Survives unrelated writes and restarts until the owner restores the damaged file. */
  get hasDamagedCopy(): boolean {
    return this.wasBroken || (this.path !== undefined && existsSync(this.path + '.broken'))
  }

  get(name: string): unknown {
    return this.values[name]
  }

  set(name: string, value: unknown): void {
    const values = { ...this.values, [name]: value }
    if (this.path === undefined) { this.values = values; return }
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    // Write beside the file and swap, so that a crash never leaves half a file.
    const next = this.path + '.' + randomUUID() + '.new'
    try {
      writeFileSync(next, JSON.stringify(values, null, 2), { mode: 0o600, flag: 'wx', flush: true })
      renameSync(next, this.path)
      this.values = values
    } finally { rmSync(next, { force: true }) }
  }
}

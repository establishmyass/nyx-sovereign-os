/**
 * Small settings that the owner changes in the app, kept in one readable JSON file. Secrets belong in the vault.
 * @module @nyx-os/kernel/settings
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export class SettingsStore {
  private readonly path: string | undefined
  private values: Record<string, unknown> = {}
  /** The file was damaged, so every choice in it is back at what it was on the first day. */
  readonly wasBroken: boolean = false

  /** Without a path the settings last as long as the program. */
  constructor(path?: string) {
    this.path = path
    if (path === undefined || !existsSync(path)) return
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) this.values = parsed as Record<string, unknown>
    } catch {
      // Keep the broken file for the owner to look at, and start with the defaults, which are the careful ones.
      renameSync(path, `${path}.broken`)
      this.wasBroken = true
    }
  }

  get(name: string): unknown {
    return this.values[name]
  }

  set(name: string, value: unknown): void {
    this.values = { ...this.values, [name]: value }
    if (this.path === undefined) return
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    // Write beside the file and swap, so that a crash never leaves half a file.
    const next = `${this.path}.new`
    writeFileSync(next, JSON.stringify(this.values, null, 2), { mode: 0o600 })
    renameSync(next, this.path)
  }
}

/**
 * Files that the owner attached in a chat, as they were. The model reads their text, and with `attached_file` she takes
 * one into the workspace when she wants to work on it. Until then no program of hers can reach it.
 * @module @nyx-os/agent/received-files
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, lstatSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { replacePrivate } from './sealed-pages.ts'
import { defineTool, type CredentialsVault, type NyxTool } from '@nyx-os/kernel'

/** What isn't used by then is attached again more quickly than it is found. */
const KEEP_MS = 30 * 24 * 60 * 60 * 1000
const MOST_BYTES = 500 * 1024 * 1024

export interface ReceivedFile {
  readonly number: number
  readonly name: string
  readonly size: number
}

export class ReceivedFiles {
  private readonly folder: string

  constructor(folder: string, private readonly vault?: CredentialsVault) {
    this.folder = folder
    this.sweep()
    if (vault && existsSync(folder)) for (const dir of readdirSync(folder, { withFileTypes: true })) {
      if (!dir.isDirectory() || !/^[0-9a-f]{32}$/.test(dir.name)) continue
      const path = join(folder, dir.name)
      const { atime, mtime } = statSync(path)
      for (const file of readdirSync(path)) {
        if (!/^[1-9]\d*\.name$/.test(file)) continue
        const number = Number.parseInt(file, 10)
        const stem = join(path, String(number))
        if (![file, number + '.file'].every(name => lstatSync(join(path, name)).isFile())) throw new Error('Invalid attachment.')
        this.save(path, number, readFileSync(stem + '.name', 'utf8'), readFileSync(stem + '.file'))
        rmSync(stem + '.name')
        rmSync(stem + '.file')
        utimesSync(path, atime, mtime)
      }
    }
  }

  private folderOf(sessionId: string): string {
    return join(this.folder, createHash('sha256').update(sessionId).digest('hex').slice(0, 32))
  }

  /** Keep a file of this chat, and say under which number. */
  keep(sessionId: string, name: string, content: Buffer): ReceivedFile {
    this.sweep()
    const folder = this.folderOf(sessionId)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const number = (this.list(sessionId).at(-1)?.number ?? 0) + 1
    this.save(folder, number, name, content)
    return { number, name, size: content.length }
  }

  private save(folder: string, number: number, name: string, content: Buffer): void {
    const stem = join(folder, String(number))
    if (!this.vault) {
      writeFileSync(stem + '.file', content, { mode: 0o600 })
      writeFileSync(stem + '.name', name, { mode: 0o600 })
      return
    }
    const purpose = 'attachment:' + basename(folder) + ':' + number
    const sealed = this.vault.sealBytes(content, purpose)
    const digest = createHash('sha256').update(sealed).digest('hex')
    replacePrivate(stem + '.sealed', sealed)
    replacePrivate(stem + '.meta', this.vault.seal(JSON.stringify({ name, size: content.length, digest }), purpose + ':meta'))
  }

  private meta(folder: string, number: number): { name: string, size: number, digest: string } {
    const value = this.vault?.unseal(readFileSync(join(folder, number + '.meta'), 'utf8'), 'attachment:' + basename(folder) + ':' + number + ':meta')
    if (value === undefined) throw new Error('Cannot authenticate attachment metadata.')
    return JSON.parse(value) as { name: string, size: number, digest: string }
  }

  list(sessionId: string): ReceivedFile[] {
    const folder = this.folderOf(sessionId)
    if (!existsSync(folder)) return []
    const pattern = this.vault ? /^[1-9]\d*\.meta$/ : /^[1-9]\d*\.name$/
    return readdirSync(folder).filter(name => pattern.test(name)).map(name => Number.parseInt(name, 10)).sort((a, b) => a - b)
      .map(number => {
        if (this.vault) {
          const { name, size } = this.meta(folder, number)
          return { number, name, size }
        }
        return { number, name: readFileSync(join(folder, number + '.name'), 'utf8'), size: statSync(join(folder, number + '.file')).size }
      })
  }

  read(sessionId: string, number: number): Buffer {
    const folder = this.folderOf(sessionId)
    if (!this.vault) return readFileSync(join(folder, number + '.file'))
    const meta = this.meta(folder, number)
    const sealed = readFileSync(join(folder, number + '.sealed'))
    const data = this.vault.unsealBytes(sealed, 'attachment:' + basename(folder) + ':' + number)
    if (data === undefined || data.length !== meta.size || createHash('sha256').update(sealed).digest('hex') !== meta.digest) throw new Error('Cannot authenticate attachment.')
    return data
  }

  forget(sessionId: string): void {
    rmSync(this.folderOf(sessionId), { recursive: true, force: true })
  }

  /** Let go of the chats whose last file is old, and of the oldest ones when it gets too much. */
  private sweep(): void {
    if (!existsSync(this.folder)) return
    const chats = readdirSync(this.folder, { withFileTypes: true })
      .filter(dir => dir.isDirectory() && /^[0-9a-f]{32}$/.test(dir.name)).map(({ name }) => {
      const path = join(this.folder, name)
      return { path, at: statSync(path).mtimeMs, size: readdirSync(path).reduce((sum, file) => sum + lstatSync(join(path, file)).size, 0) }
    }).sort((a, b) => b.at - a.at)
    let total = 0
    for (const { path, at, size } of chats) {
      total += size
      if (Date.now() - at > KEEP_MS || total > MOST_BYTES) rmSync(path, { recursive: true, force: true })
    }
  }
}

export const ATTACHED_FILE = 'attached_file'

/** How such a line begins. The app leaves these out of what she remembered. */
export const RECEIVED_LINE = '- They attached "'

/** The line about it that stands with the owner's message. */
export const showReceived = ({ number, name, size }: ReceivedFile): string => `${RECEIVED_LINE}${name.replace(/[\s"]+/g, ' ')}" (${size} bytes). It isn't in your workspace. To work on it with a program, get it there with ${ATTACHED_FILE} and the number ${number}.`

export function createReceivedFilesTool(files: () => ReceivedFiles, save: (folder: string, name: string, content: Buffer) => Promise<string>): NyxTool<Record<string, unknown>, unknown> {
  return defineTool({
    name: ATTACHED_FILE,
    description: 'Put a file that the owner attached in this chat into your workspace, as it is, to work on it with a program: change a picture, read a big table, open an archive.',
    parameters: { number: { type: 'integer', required: true, description: 'Its number, as it stands with the owner\'s message.' } },
    execute: async (args, { sessionId }) => {
      const there = files().list(sessionId)
      const file = there.find(item => item.number === args.number)
      if (file === undefined) throw new Error(there.length === 0 ? 'No file of this chat is kept any more. Ask the owner to attach it again.' : `The files of this chat: ${there.map(item => `${item.number} is "${item.name}"`).join(', ')}.`)
      return { saved: await save('attached', file.name, files().read(sessionId, file.number)), size: file.size }
    },
  }) as NyxTool<Record<string, unknown>, unknown>
}

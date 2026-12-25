/**
 * Files that the owner attached in a chat, as they were. The model reads their text, and with `attached_file` she takes
 * one into her workspace when she wants to work on it. Until then no program of hers can reach it.
 * @module @nyx-os/agent/received-files
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { defineTool, type NyxTool } from '@nyx-os/kernel'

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

  constructor(folder: string) {
    this.folder = folder
    this.sweep()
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
    writeFileSync(join(folder, `${number}.file`), content, { mode: 0o600 })
    // Last, so that a file without a name is one that didn't arrive whole.
    writeFileSync(join(folder, `${number}.name`), name, { mode: 0o600 })
    return { number, name, size: content.length }
  }

  list(sessionId: string): ReceivedFile[] {
    const folder = this.folderOf(sessionId)
    if (!existsSync(folder)) return []
    return readdirSync(folder).filter(name => name.endsWith('.name')).map(name => Number.parseInt(name, 10)).sort((a, b) => a - b)
      .map(number => ({ number, name: readFileSync(join(folder, `${number}.name`), 'utf8'), size: statSync(join(folder, `${number}.file`)).size }))
  }

  read(sessionId: string, number: number): Buffer {
    return readFileSync(join(this.folderOf(sessionId), `${number}.file`))
  }

  forget(sessionId: string): void {
    rmSync(this.folderOf(sessionId), { recursive: true, force: true })
  }

  /** Let go of the chats whose last file is old, and of the oldest ones when it gets too much. */
  private sweep(): void {
    if (!existsSync(this.folder)) return
    const chats = readdirSync(this.folder).map((name) => {
      const path = join(this.folder, name)
      return { path, at: statSync(path).mtimeMs, size: readdirSync(path).reduce((sum, file) => sum + statSync(join(path, file)).size, 0) }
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

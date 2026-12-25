/**
 * The line between the app and the program of a plugin in the container. The app says first what to start: its length,
 * then JSON. From then on it sends only what the program hears. What comes back is in parts: one byte for what it is, the
 * length, then the bytes. Neither side trusts the other, so everything has a limit.
 * @module @nyx-os/workspace/door/line
 */

import { once } from 'node:events'
import type { Duplex } from 'node:stream'

/** More than Linux itself takes for a program's words and settings. */
const MAX_WANTED = 1_000_000
const MAX_PART = 1_000_000

/** The kinds of a part. The last one says how the program ended. */
export const [END, OUT, ERR] = [0, 1, 2]

export interface Wanted {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

export function writeWanted({ name, command, args, env }: Wanted): Buffer {
  const said = Buffer.from(JSON.stringify({ name, command, args, env }))
  if (said.length > MAX_WANTED) throw new Error('The command and the settings of this plugin are too long.')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(said.length)
  return Buffer.concat([length, said])
}

const isText = (value: unknown): value is string => typeof value === 'string' && !value.includes('\0')

/** What stays unread on the line afterwards is the first that the program hears. */
export async function readWanted(line: Duplex): Promise<Wanted> {
  const take = async (size: number): Promise<Buffer> => {
    for (;;) {
      const got = line.read(size) as Buffer | null
      if (got?.length === size) return got
      if (got !== null) throw new Error('The line broke off before a program was named.')
      await once(line, 'readable')
    }
  }
  const length = (await take(4)).readUInt32BE()
  if (length === 0 || length > MAX_WANTED) throw new Error('The command and the settings of this plugin are too long.')
  const { name, command, args, env } = JSON.parse((await take(length)).toString('utf8')) as Record<string, unknown>
  // The name becomes a folder.
  if (typeof name !== 'string' || !/^[a-z0-9_]{1,32}$/.test(name)) throw new Error('This is no name of a plugin.')
  if (!isText(command) || command === '' || !Array.isArray(args) || !args.every(isText)) throw new Error('This is no command.')
  if (typeof env !== 'object' || env === null || Array.isArray(env) || !Object.entries(env).every(([key, value]) => /^[^=\0]+$/.test(key) && isText(value))) throw new Error('These are no settings of a program.')
  return { name, command, args, env: env as Record<string, string> }
}

export function writePart(kind: number, bytes: Buffer): Buffer {
  const head = Buffer.alloc(5)
  head.writeUInt8(kind)
  head.writeUInt32BE(bytes.length, 1)
  return Buffer.concat([head, bytes])
}

export async function* readParts(line: AsyncIterable<Buffer>): AsyncGenerator<{ readonly kind: number, readonly bytes: Buffer }> {
  let waiting: Buffer = Buffer.alloc(0)
  for await (const chunk of line) {
    waiting = waiting.length === 0 ? chunk : Buffer.concat([waiting, chunk])
    while (waiting.length >= 5) {
      const [kind, size] = [waiting.readUInt8(), waiting.readUInt32BE(1)]
      if (kind > ERR || size > MAX_PART) throw new Error('Her workspace sent something that no program said.')
      if (waiting.length < 5 + size) break
      yield { kind, bytes: waiting.subarray(5, 5 + size) }
      waiting = waiting.subarray(5 + size)
    }
  }
}

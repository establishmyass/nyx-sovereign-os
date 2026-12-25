/**
 * Files one after the other in one stream: the length of a head, the head as JSON, then the bytes. An empty head ends it.
 * Whoever reads this can't trust whoever wrote it, so everything has a limit.
 * @module @nyx-os/workspace/door/frames
 */

import type { KeptFile } from '../types.ts'

const MAX_HEAD = 20_000
/** Twice what the other side keeps to, so an honest one never meets it. */
const MAX_FILE = 100_000_000
const MAX_ALL = 2_000_000_000

const lengthOf = (value: number): Buffer => { const out = Buffer.alloc(4); out.writeUInt32BE(value); return out }

export async function* writeFrames(files: AsyncGenerator<KeptFile, number>): AsyncGenerator<Buffer> {
  for (;;) {
    const next = await files.next()
    if (next.done === true) { yield Buffer.concat([lengthOf(0), lengthOf(next.value)]); return }
    const { path, mode, size, content } = next.value
    const head = Buffer.from(JSON.stringify({ path, mode, size }))
    yield Buffer.concat([lengthOf(head.length), head])
    yield* content
  }
}

/** A path from the workspace on that stays in it. */
export const isInsidePath = (path: unknown): path is string => typeof path === 'string' && path !== '' && path.length < 5000 && !path.includes('\0') && !path.includes('\\')
  && !path.startsWith('/') && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')

export async function* readFrames(stream: AsyncIterable<Buffer>): AsyncGenerator<KeptFile, number> {
  const chunks = stream[Symbol.asyncIterator]()
  let waiting: Buffer = Buffer.alloc(0)
  const more = async (): Promise<void> => {
    const { value, done } = await chunks.next()
    if (done === true) throw new Error('The files from her workspace broke off in the middle.')
    waiting = waiting.length === 0 ? value : Buffer.concat([waiting, value])
  }
  const take = async (size: number): Promise<Buffer> => {
    while (waiting.length < size) await more()
    const out = waiting.subarray(0, size)
    waiting = waiting.subarray(size)
    return out
  }
  let total = 0
  for (;;) {
    const length = (await take(4)).readUInt32BE()
    if (length === 0) return Math.min((await take(4)).readUInt32BE(), 1_000_000)
    if (length > MAX_HEAD) throw new Error('Her workspace sent something that is no file.')
    const { path, mode, size } = JSON.parse((await take(length)).toString('utf8')) as Record<string, unknown>
    if (!isInsidePath(path) || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > MAX_FILE) throw new Error('Her workspace sent something that is no file.')
    total += size
    if (total > MAX_ALL) throw new Error('Her workspace sent more than a backup can hold.')
    let left = size
    yield {
      path, mode: typeof mode === 'number' ? mode & 0o755 : 0o600, size,
      content: (async function* () {
        while (left > 0) {
          if (waiting.length === 0) await more()
          const part = waiting.subarray(0, left)
          waiting = waiting.subarray(part.length)
          left -= part.length
          yield part
        }
      })(),
    }
    // Whoever asked for the file may have left it.
    while (left > 0) { const part = await take(Math.min(left, 65_536)); left -= part.length }
  }
}

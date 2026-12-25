/**
 * What the tools for files answer, made from the text of a file alone. The guard makes the same answer again from a text
 * that it knows. So it notices when a program in the workspace put something else into one.
 * @module @nyx-os/workspace/answers
 */

type Args = Readonly<Record<string, unknown>>

/** The longest part of a line that a search shows. */
const LONGEST_HIT = 240

export function readAnswer(path: string, documentKind: string, content: string, args: Args): object {
  const lines = content.split(/\r?\n/)
  const start = typeof args.startLine === 'number' ? Math.max(1, Math.floor(args.startLine)) : 1
  const end = Math.min(lines.length, typeof args.endLine === 'number' ? Math.floor(args.endLine) : start + 399)
  return { path, documentKind, totalLines: lines.length, startLine: start, endLine: end, content: lines.slice(start - 1, end).map((line, i) => `${start + i}: ${line}`).join('\n').slice(0, 65_536) }
}

export const writeAnswer = (path: string, content: string): object => ({ ok: true, path, bytes: Buffer.byteLength(content, 'utf8') })

/** @throws when the change doesn't fit the text */
export function editAnswer(path: string, before: string, args: Args): { readonly after: string, readonly answer: object } {
  const [oldText, newText, isAll] = [String(args.oldText ?? ''), String(args.newText ?? ''), args.allowMultiple === true]
  if (oldText === '') throw new Error('Say in oldText what stands there now.')
  const first = before.indexOf(oldText)
  if (first < 0) throw new Error(`oldText doesn't stand in ${path}. Read the file again, and copy it character for character.`)
  if (!isAll && before.includes(oldText, first + oldText.length)) throw new Error(`oldText stands more than once in ${path}. Take more of the lines around it, or set allowMultiple to true.`)
  const after = isAll ? before.replaceAll(oldText, () => newText) : before.slice(0, first) + newText + before.slice(first + oldText.length)
  const now: string[] = []
  for (let count = 0, at = first; at >= 0 && now.length < 2000; at = isAll ? before.indexOf(oldText, at + oldText.length) : -1, count += 1) now.push(around(after, at + count * (newText.length - oldText.length), newText.length))
  return { after, answer: { ok: true, path, replaced: isAll ? before.split(oldText).length - 1 : 1, now: [...new Set(now)] } }
}

/** A changed part with the rest of the words that it stands in. So she sees what it says now, and the shield sees a whole address. */
export function around(text: string, at: number, length: number): string {
  let [start, end] = [at, at + length]
  while (start > 0 && at - start < 8000 && !/[\s"'<>]/.test(text[start - 1] ?? ' ')) start -= 1
  while (end < text.length && end - at - length < 8000 && !/[\s"'<>]/.test(text[end] ?? ' ')) end += 1
  const part = text.slice(start, end)
  return part.length > 20_000 ? `${part.slice(0, 9000)} … ${part.slice(-9000)}` : part
}

export interface Hit { readonly file: string, readonly line: number, readonly text: string }
export function hitsIn(file: string, content: string, query: string): Hit[] {
  const needle = query.toLowerCase()
  return content.split(/\r?\n/).flatMap((line, i) => line.toLowerCase().includes(needle) ? [{ file, line: i + 1, text: line.slice(0, LONGEST_HIT) }] : [])
}

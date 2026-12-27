/**
 * How one thing that she knows stands in a file: a few lines about it between two lines of dashes, and then the words
 * themselves. Everybody can read and change it with any editor. The folder says what kind it is and who knows it.
 * @module @nyx-os/memory/page
 */

export type Head = Readonly<Record<string, string | readonly string[] | undefined>>

/** What a file will hold. `name` gives the file its name, so that a person finds it. */
export interface Page {
  readonly folder: string
  readonly name: string
  readonly head: Head
  readonly text: string
}

/** A value that needs no quotes in YAML, so that other programs read the same as this one. */
const isPlain = (value: string): boolean => /^[\p{L}\p{N}_./+-][^\n\r"\\]*$/u.test(value) && !value.includes('\0') && !/:\s|\s#|[\s:]$/.test(value) && !/^[-.]+$/.test(value)
const show = (value: string | readonly string[]): string => typeof value === 'string' && isPlain(value) ? value : JSON.stringify(value)

export function writePage(head: Head, text: string): string {
  const lines = Object.entries(head).flatMap(([key, value]) => value === undefined || value.length === 0 ? [] : [`${key}: ${show(value)}`])
  return `---\n${lines.join('\n')}\n---\n\n${text}\n`
}

/** What stands in a file, also when a person wrote it. Without the lines at the top all of it is the text. */
export function readPage(raw: string): { readonly head: Readonly<Record<string, string>>, readonly text: string } {
  const plain = raw.replace(/^\u{feff}/u, '').replace(/\r\n?/g, '\n')
  const found = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n([\s\S]*))?$/.exec(plain)
  if (found === null) return { head: {}, text: plain.trim() }
  const head: Record<string, string> = {}
  for (const line of (found[1] ?? '').split('\n')) {
    const at = line.indexOf(':')
    if (at > 0) head[line.slice(0, at).trim().toLowerCase()] = readValue(line.slice(at + 1).trim())
  }
  return { head, text: (found[2] ?? '').trim() }
}

function readValue(value: string): string {
  if (/^'.*'$/.test(value)) return value.slice(1, -1).replaceAll('\'\'', '\'')
  if (!/^".*"$/.test(value)) return value
  try { return String(JSON.parse(value)) } catch { return value.slice(1, -1) }
}

/** Several words in one value: `["a", "b"]` as it is written here, or `a, b` as a person writes it. */
export function readList(value: string | undefined): string[] {
  if (value === undefined) return []
  try {
    const list: unknown = JSON.parse(value)
    if (Array.isArray(list)) return list.map(String)
  } catch { /* A person wrote it. */ }
  return value.replace(/^\[|\]$/g, '').split(',').map(item => item.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
}

export const isYes = (value: string | undefined): boolean => /^(?:yes|true|on|1)$/i.test(value ?? '')

/** Whether a number is a time at all. An old row can hold 0, or anything that a model made up. */
export const isTime = (at: unknown): at is number => typeof at === 'number' && at > 0 && at <= 8.64e15
/** A time as people and programs read it. Nothing for one that nobody knows. */
export const showTime = (at: number | undefined): string | undefined => isTime(at) ? new Date(at).toISOString() : undefined

/** Undefined without a time. Throws for one that can't be read. */
export function readTime(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined
  const at = Date.parse(value)
  if (!Number.isFinite(at)) throw new Error(`"${value.slice(0, 40)}" is no time that she can read. Write it like 2026-12-31 or 2026-12-31T18:00:00Z.`)
  return at
}

/** Text as it stands in a file. A zero sign, as a copied document can hold, makes it no text for every other program. */
export const plain = (text: unknown): string => String(text ?? '').replaceAll('\0', '').replace(/\r\n?/g, '\n').trim()

/** A few words of a text as the name of a file. */
export const fileName = (words: string): string => [...(words.normalize('NFC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join('-')].slice(0, 40).join('').replace(/-$/, '')

/** The beginning of a text, on one line. */
export function firstWords(text: string, longest: number = 160): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= longest ? line : `${line.slice(0, longest - 1).trimEnd()}…`
}

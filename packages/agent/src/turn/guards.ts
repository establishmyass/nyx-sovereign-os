/**
 * Notices when a model is stuck. Three things happen now and then with every model: the arguments of a tool call turn
 * into one short piece repeated without end, a thought goes round in circles until the longest length is reached, and
 * the same call is made again and again with the same result. All of them only cost the owner time and money.
 *
 * The guards read exact repetition and nothing else. So thinking that comes back to something in other words, and a file
 * with many similar lines, are left alone.
 *
 * Parts adapted from Alma, MIT, Copyright (c) 2025-2026 yetone. See NOTICE.
 * @module @nyx-os/agent/turn/guards
 */

/** So much of a text must be one piece, repeated, before it is stopped. */
export const RUNAWAY_WINDOW = 16 * 1024
/** The longest piece that counts as repeated. */
const LONGEST_PIECE = 256
const LOOK_EVERY = 1024

/** The piece that the last `RUNAWAY_WINDOW` characters repeat, if they are nothing else. */
export function repeatedPiece(text: string): string | undefined {
  if (text.length < RUNAWAY_WINDOW) return undefined
  const end = text.slice(-RUNAWAY_WINDOW)
  for (let length = 1; length <= LONGEST_PIECE; length += 1) {
    let at = length
    while (at < end.length && end.charCodeAt(at) === end.charCodeAt(at - length)) at += 1
    if (at === end.length) return readable(end.slice(-length))
  }
  return undefined
}

/** Where a piece starts depends on where the text ended: "e tim" out of "time time time". Turn it so that it reads as a word. */
function readable(piece: string): string {
  for (const isBreak of [/\s/, /[\s.,;:!?()[\]{}"'`]/]) {
    for (let shift = 0; shift < piece.length; shift += 1) {
      const turned = piece.slice(shift) + piece.slice(0, shift)
      if (!isBreak.test(turned.charAt(0)) && isBreak.test(turned.slice(-1))) return turned
    }
  }
  return piece
}

const LOOP_WINDOW = 32 * 1024
/** The end of a thought, which is looked for further up. */
const LOOP_END = 200
const LOOP_SPAN = 4000
const LOOP_TIMES = 4
/** A short passage can be an empty row of a table or a board that she thinks about. So it has to go on for longer. */
const SHORT_PASSAGE = 200
const SHORT_LOOP_SPAN = 16 * 1024

/** Whether a text ends in one passage that is repeated word for word, at least four times and for a long stretch. */
export function goesInCircles(text: string): boolean {
  const tail = text.slice(-LOOP_WINDOW)
  const { length } = tail
  if (length < LOOP_SPAN) return false
  const before = tail.lastIndexOf(tail.slice(length - LOOP_END), length - LOOP_END - 1)
  if (before < 0) return false
  const passage = length - LOOP_END - before
  let at = length - passage - 1
  while (at >= 0 && tail.charCodeAt(at) === tail.charCodeAt(at + passage)) at -= 1
  const span = length - (at + 1)
  return span >= (passage < SHORT_PASSAGE ? SHORT_LOOP_SPAN : LOOP_SPAN) && span >= LOOP_TIMES * passage
}

/** A text that ends in one piece without end, with that piece only a few times. */
export function withoutRepeats(text: string): string {
  const piece = repeatedPiece(text)
  if (piece === undefined) return text
  let start = text.length - piece.length
  while (start > 0 && text.charCodeAt(start - 1) === text.charCodeAt(start - 1 + piece.length)) start -= 1
  return `${text.slice(0, start + 3 * piece.length)}…`
}

/** Reads a text that grows, and looks at it only now and then. */
class GrowingText {
  private text = ''
  private unread = 0

  /** @returns whether enough has come to look again. */
  add(delta: string, keep: number, every: number): string | undefined {
    this.text += delta
    if (this.text.length > 2 * keep) this.text = this.text.slice(-keep)
    this.unread += delta.length
    if (this.unread < every) return undefined
    this.unread = 0
    return this.text
  }
}

export type Stuck =
  | { readonly at: 'call', readonly id: string, readonly tool: string, readonly piece: string }
  | { readonly at: 'thinking' }
  | { readonly at: 'text', readonly piece: string }

/** Watches one answer while it comes in. */
export class AnswerWatch {
  private readonly calls = new Map<string, GrowingText>()
  private readonly thinking = new GrowingText()
  private readonly text = new GrowingText()

  call(id: string, tool: string, delta: string): Stuck | undefined {
    const input = this.calls.get(id) ?? new GrowingText()
    this.calls.set(id, input)
    const piece = repeatedPiece(input.add(delta, RUNAWAY_WINDOW, LOOK_EVERY) ?? '')
    return piece === undefined ? undefined : { at: 'call', id, tool, piece }
  }

  thought(delta: string): Stuck | undefined {
    return goesInCircles(this.thinking.add(delta, LOOP_WINDOW, LOOK_EVERY / 2) ?? '') ? { at: 'thinking' } : undefined
  }

  words(delta: string): Stuck | undefined {
    const piece = repeatedPiece(this.text.add(delta, RUNAWAY_WINDOW, LOOK_EVERY) ?? '')
    return piece === undefined ? undefined : { at: 'text', piece }
  }
}

/** A piece as it stands in a sentence: short, in quotes, and with signs for what can't be seen. */
export const quotePiece = (piece: string): string => JSON.stringify(piece.length > 40 ? `${piece.slice(0, 40)}…` : piece)

/** From here on she reads that the same call brought the same result. */
const SAY_SO_AT = 3
/** So often in a row, and the turn comes to its end. */
export const SAME_CALL_MAX = 12

/** A result without what is different every time, such as how long it took. */
function withoutTimes(output: string): string {
  return output.replace(/("(?:[A-Za-z]\w*(?:Ms|At)|ms|at|durationMs)":\s*)(?:-?\d+(?:\.\d+)?|"[^"]*")/g, '$1_')
}

// Equivalent JSON object keys can arrive in any order. Array order matters.
function callKey(tool: string, args: unknown): string {
  return JSON.stringify([tool, args], (_key, value: unknown) =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value)
}

/** Counts how often one call brought the same result in this turn. Something that changes while she waits for it is a new result. */
export class RepeatedCalls {
  private readonly counts = new Map<string, number>()
  // Only negative decisions are remembered, for this request. A new owner
  // instruction resets the guard. No positive grant is cached here.
  private readonly denied = new Set<string>()
  blocked(tool: string, args: unknown): boolean {
    return this.denied.size > 0 && this.denied.has(callKey(tool, args))
  }

  private last = ''
  private inARow = 0
  /** The tool whose call was made so often that the turn has to end. */
  stuckOn: string | undefined

  /** @returns what she should read with the result. */
  note(tool: string, args: unknown, output: string, outcome: 'ok' | 'blocked' | 'failed' = 'ok'): string {
    const input = callKey(tool, args)
    if (outcome === 'blocked') this.denied.add(input)
    const key = JSON.stringify([input, outcome, withoutTimes(output)])
    const count = (this.counts.get(key) ?? 0) + 1
    this.counts.set(key, count)
    this.inARow = key === this.last ? this.inARow + 1 : 1
    this.last = key
    // Give failures a chance to recover, then one chance to heed the
    // warning. A successful poll keeps its longer allowance.
    if (this.inARow >= (outcome === 'ok' ? SAME_CALL_MAX : SAY_SO_AT + 1)) this.stuckOn = tool
    return count < SAY_SO_AT ? '' : `\n[This call has brought the same result ${count} times now. Try something else, or tell the owner what is in the way.]`
  }
}

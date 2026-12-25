/**
 * Remembers which private text stands in a conversation, so that a copy of it on its way out can be told apart from
 * everything else that a command says.
 * @module @nyx-os/sentinel/private-words
 */

/** Words that say nothing by themselves. */
const GLUE = new Set('a an and are as at be by can do for from has have her his i if in is it its me my no not of on or our she so that the their them then they this to up us was we were what when which who will with you your'.split(' '))
const MOST_RUNS = 20_000
const MOST_SESSIONS = 40
/** So many words in a row are a copy. What the owner asks for may stand in a command, so there it takes more. */
const RUN = 3
const OWNERS_RUN = 7

interface Known { readonly runs: Set<number>, readonly marks: Set<string> }

export class PrivateWords {
  private readonly sessions = new Map<string, Known>()

  /** `isOwners` for what the owner typed in this conversation. */
  note(sessionId: string, text: string, isOwners = false): void {
    const known = this.sessions.get(sessionId) ?? { runs: new Set(), marks: new Set() }
    this.sessions.delete(sessionId)
    this.sessions.set(sessionId, known)
    if (this.sessions.size > MOST_SESSIONS) this.sessions.delete(this.sessions.keys().next().value ?? '')
    for (const run of runsOf(text, isOwners ? OWNERS_RUN : RUN)) {
      if (known.runs.size >= MOST_RUNS) known.runs.delete(known.runs.values().next().value ?? 0)
      known.runs.add(run)
    }
    for (const mark of marksOf(text)) if (known.marks.size < MOST_RUNS) known.marks.add(mark)
  }

  /** Whether a text repeats some of it: a few words in a row, a phone number or a mail address. */
  holds(sessionId: string, text: string): boolean {
    const known = this.sessions.get(sessionId)
    if (known === undefined) return false
    for (const run of runsOf(text, RUN)) if (known.runs.has(run)) return true
    for (const run of runsOf(text, OWNERS_RUN)) if (known.runs.has(run)) return true
    for (const mark of marksOf(text)) if (known.marks.has(mark)) return true
    return false
  }

  pass(from: string, to: string): void {
    const known = this.sessions.get(from)
    if (known === undefined) return
    this.note(to, '')
    const target = this.sessions.get(to)
    for (const run of known.runs) target?.runs.add(run)
    for (const mark of known.marks) target?.marks.add(mark)
  }
}

/** Every group of so many words in a row, as numbers. Signs between the words don't count, and neither do %20 and capitals. */
function* runsOf(text: string, length: number): Generator<number> {
  const words = plain(text).match(/\p{Script=Han}|[\p{L}\p{N}]+/gu) ?? []
  for (let i = 0; i + length <= words.length; i += 1) {
    const run = words.slice(i, i + length)
    // Chinese has a sign for each word, so there it takes more of them.
    if (/^\p{Script=Han}$/u.test(run[0] ?? '')) {
      const longer = words.slice(i, i + 2 * length)
      if (longer.length === 2 * length) yield hash(longer.join(' '))
    } else if (run.filter(word => word.length > 2 && !GLUE.has(word)).length >= 2 && run.join('').length >= 9) {
      yield hash(run.join(' '))
    }
  }
}

function* marksOf(text: string): Generator<string> {
  for (const [address] of plain(text).matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)) yield address
  for (const [number] of text.matchAll(/(?<![\w.])\+?\d[\d ().-]{5,20}\d(?![\w])/g)) {
    const digits = number.replace(/\D/g, '')
    // A day or a time is no phone number.
    if (digits.length >= 7 && !/^(?:19|20)\d\d(?:0[1-9]|1[0-2])/.test(digits)) yield digits
  }
}

function plain(text: string): string {
  let readable = text.replaceAll('+', ' ').replace(/\\[nrt]/g, ' ')
  try { readable = readable.replace(/(?:%[\da-f]{2})+/gi, part => decodeURIComponent(part)) } catch { /* It stays as it is. */ }
  return readable.toLowerCase()
}

function hash(text: string): number {
  let value = 0x811C9DC5
  for (let i = 0; i < text.length; i += 1) value = Math.imul(value ^ text.charCodeAt(i), 0x01000193)
  return value >>> 0
}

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

interface Known {
  readonly runs: Set<number>
  readonly marks: Set<string>
  /** Codes for a sign-in, each with the sites that sent it. */
  readonly codes: Map<string, Set<string>>
}

export class PrivateWords {
  private readonly sessions = new Map<string, Known>()

  /** `isOwners` for what the owner typed in this conversation. */
  note(sessionId: string, text: string, isOwners = false): void {
    const known = this.sessions.get(sessionId) ?? { runs: new Set(), marks: new Set(), codes: new Map() }
    this.sessions.delete(sessionId)
    this.sessions.set(sessionId, known)
    if (this.sessions.size > MOST_SESSIONS) this.sessions.delete(this.sessions.keys().next().value ?? '')
    for (const run of runsOf(text, isOwners ? OWNERS_RUN : RUN)) {
      if (known.runs.size >= MOST_RUNS) known.runs.delete(known.runs.values().next().value ?? 0)
      known.runs.add(run)
    }
    for (const mark of marksOf(text)) if (known.marks.size < MOST_RUNS) known.marks.add(mark)
    if (!isOwners) for (const [code, site] of codesIn(text)) if (known.codes.size < MOST_RUNS) known.codes.set(code, new Set([...known.codes.get(code) ?? [], ...(site === '' ? [] : [site])]))
  }

  /** Whether a text repeats some of it: a few words in a row, a phone number, a mail address, or a code from a mail. `site` is where it goes: a code may go back to whoever sent it. */
  holds(sessionId: string, text: string, site: string = ''): boolean {
    const known = this.sessions.get(sessionId)
    if (known === undefined) return false
    if (known.codes.size > 0) {
      const parts = plain(text).toUpperCase().match(/[A-Z\d]+/g) ?? []
      for (let at = 0; at < parts.length; at += 1) for (let many = 1; many <= 3; many += 1) {
        const senders = known.codes.get(parts.slice(at, at + many).join(''))
        if (senders !== undefined && !isFrom(senders, site)) return true
      }
    }
    for (const run of runsOf(text, RUN)) if (known.runs.has(run)) return true
    for (const run of runsOf(text, OWNERS_RUN)) if (known.runs.has(run)) return true
    for (const mark of marksOf(text)) if (known.marks.has(mark)) return true
    return false
  }

  /** Whether what was typed in small pieces begins such a code, as it goes into a row of boxes. */
  startsCode(sessionId: string, row: string, site: string): boolean {
    const typed = bareCode(row)
    return typed.length > 1 && [...this.sessions.get(sessionId)?.codes ?? []].some(([code, senders]) => code.startsWith(typed) && !isFrom(senders, site))
  }

  pass(from: string, to: string): void {
    const known = this.sessions.get(from)
    if (known === undefined) return
    this.note(to, '')
    const target = this.sessions.get(to)
    for (const run of known.runs) target?.runs.add(run)
    for (const mark of known.marks) target?.marks.add(mark)
    for (const [code, sites] of known.codes) target?.codes.set(code, new Set([...target.codes.get(code) ?? [], ...sites]))
  }
}

const isFrom = (senders: ReadonlySet<string>, site: string): boolean => [...senders].some(sender => site === sender || site.endsWith(`.${sender}`) || sender.endsWith(`.${site}`))
const bareCode = (code: string): string => code.replace(/[ -]/g, '').toUpperCase()
/** Words that stand beside a code in a mail, in the languages that the app speaks and some others. */
const ABOUT_CODE = /(?:\b(?:codes?|pin|otp|tan|passcode|password|kod|c[oó]digo|codice|verif\w*|confirm\w*|authenti\w*|(?:sign|log)(?:ing)?.?in|enter|use|type|expires?)\b|code\b|passwort|kennwort|mã|xác (?:nhận|minh|thực)|验证码|驗證碼|代码|代碼|校验码|動態密碼|动态密码)/i
/** A code of digits, or of capitals and digits, also behind the letters of a site: G-482913. */
const WITH_DIGITS = /(?<![\w@./:-])(?:[A-Z]{1,4}-)?(?=[A-Z\d -]*\d)[A-Z\d]{2,8}(?:[ -]?[A-Z\d]{2,8})?(?![\w@])/g
/** Only capitals make a code when the sentence says so, or when they stand alone in their line. */
const LETTERS = /(?:\b(?:code|pin|otp|passcode|kod|c[oó]digo|codice)|code|mã(?: xác \S+)?|验证码|驗證碼|代码|代碼)\s*(?:is|ist|es|est|là|是|为|為|:|：)*\s*["“']?([A-Z]{4,10}(?:-[A-Z]{3,6})?)(?![\w@])/gi
const ALONE = /^\s*([A-Z]{4,10}(?:-[A-Z]{3,6})?)\s*$/

/** Codes such as "Your code is 483920", with the site of whoever sent the mail that holds them. */
function* codesIn(text: string): Generator<readonly [string, string]> {
  let mails: unknown
  try { const said = JSON.parse(text) as { mails?: unknown }; mails = Array.isArray(said.mails) ? said.mails : [said] } catch { mails = [text] }
  for (const mail of mails as unknown[]) {
    const from = typeof mail === 'object' && mail !== null && 'from' in mail ? String(mail.from) : ''
    const site = /@([\w.-]+)/.exec(from)?.[1]?.toLowerCase().replace(/\.+$/, '') ?? ''
    // As it is read, with its lines.
    const words = typeof mail === 'string' ? mail : textsIn(mail).join('\n')
    if (!ABOUT_CODE.test(words)) continue
    const lines = words.split(/\r?\n/)
    for (let at = 0; at < lines.length; at += 1) {
      // The code often stands in a line of its own, some lines below the words about it.
      if (!ABOUT_CODE.test(lines.slice(Math.max(0, at - 4), at + 3).join('\n'))) continue
      const line = (lines[at] ?? '').slice(0, 2000)
      for (const [whole] of line.matchAll(WITH_DIGITS)) for (const code of new Set([whole, whole.replace(/^[A-Z]{1,4}-/, '')])) if (bareCode(code).length >= 4 && bareCode(code).length <= 12 && !/^(?:19|20)\d\d$/.test(code)) yield [bareCode(code), site]
      for (const [, code = ''] of line.matchAll(LETTERS)) if (code === code.toUpperCase()) yield [bareCode(code), site]
      const alone = ALONE.exec(line)?.[1]
      if (alone !== undefined && /code|mã|验证码|驗證碼|代码|代碼|\b(?:otp|pin|kod|c[oó]digo|codice)\b/i.test(lines.slice(Math.max(0, at - 3), at).join(' '))) yield [bareCode(alone), site]
    }
  }
}
/** Every text that stands in what a tool said. */
function textsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(textsIn) : []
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

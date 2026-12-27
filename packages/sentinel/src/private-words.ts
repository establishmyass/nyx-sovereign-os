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
  /** Each with the site that it was read on. Empty when it comes from somewhere else too. */
  readonly runs: Map<number, string>
  readonly marks: Map<string, string>
  /** What the owner wrote in this conversation themselves. A few words of theirs are no copy of what stands somewhere else. */
  readonly own: Set<number>
  /** Codes for a sign-in, each with the sites that sent it. */
  readonly codes: Map<string, Set<string>>
}

export class PrivateWords {
  private readonly sessions = new Map<string, Known>()

  /** `isOwners` for what the owner typed in this conversation. `site` for what stood on a page there: it may go back to that site. */
  note(sessionId: string, text: string, isOwners = false, site = ''): void {
    const known = this.sessions.get(sessionId) ?? { runs: new Map(), marks: new Map(), codes: new Map(), own: new Set() }
    this.sessions.delete(sessionId)
    this.sessions.set(sessionId, known)
    if (this.sessions.size > MOST_SESSIONS) this.sessions.delete(this.sessions.keys().next().value ?? '')
    for (const run of runsOf(text, isOwners ? OWNERS_RUN : RUN)) keep(known.runs, run, site)
    for (const mark of marksOf(text)) keep(known.marks, mark, site)
    if (isOwners) for (const run of runsOf(text, RUN)) if (known.own.size < MOST_RUNS) known.own.add(run)
    if (!isOwners) for (const [code, sender] of codesIn(text)) if (known.codes.size < MOST_RUNS) known.codes.set(code, new Set([...known.codes.get(code) ?? [], ...[sender, site].filter(Boolean)]))
  }

  /** Whether a text repeats some of it: a few words in a row, a phone number, a mail address, or a code from a mail. `site` is where it goes: a code may go back to whoever sent it. */
  holds(sessionId: string, text: string, site: string = ''): boolean {
    const known = this.sessions.get(sessionId)
    if (known === undefined) return false
    if (known.codes.size > 0) {
      const said = plain(text).toUpperCase()
      const parts = said.match(/[A-Z\d]+/g) ?? []
      const whole = parts.join('')
      const isOut = (code: string): boolean => { const senders = known.codes.get(code); return senders !== undefined && !isFrom(senders, site) }
      for (let at = 0; at < parts.length; at += 1) for (let many = 1; many <= 3; many += 1) if (isOut(parts.slice(at, at + many).join(''))) return true
      // One sign at a time, whatever stands between them.
      const digits = said.replace(/\D/g, '')
      if (parts.length > 3) for (const code of known.codes.keys()) if (code.length > 4 && (whole.includes(code) || digits.includes(code)) && isOut(code)) return true
    }
    const isStranger = (home: string | undefined): boolean => home !== undefined && (home === '' || !isFrom(new Set([home]), site))
    for (const run of runsOf(text, RUN)) if (!known.own.has(run) && isStranger(known.runs.get(run))) return true
    for (const run of runsOf(text, OWNERS_RUN)) if (isStranger(known.runs.get(run))) return true
    for (const mark of marksOf(text)) if (isStranger(known.marks.get(mark))) return true
    return false
  }

  /** Whether a few signs are a part of such a code, as somebody types it in pieces or into a row of boxes. */
  isPartOfCode(sessionId: string, signs: string, site: string): boolean {
    const typed = bareCode(signs)
    return typed.length > 1 && [...this.sessions.get(sessionId)?.codes ?? []].some(([code, senders]) => (typed.length > 2 ? code.includes(typed) : code.startsWith(typed)) && !isFrom(senders, site))
  }

  pass(from: string, to: string): void {
    const known = this.sessions.get(from)
    if (known === undefined || from === to) return
    this.note(to, '')
    const target = this.sessions.get(to)
    if (target !== undefined) { for (const run of known.own) target.own.add(run); for (const [run, site] of known.runs) keep(target.runs, run, site); for (const [mark, site] of known.marks) keep(target.marks, mark, site) }
    for (const [code, sites] of known.codes) target?.codes.set(code, new Set([...target.codes.get(code) ?? [], ...sites]))
  }
}

function keep<T>(all: Map<T, string>, item: T, site: string): void {
  const old = all.get(item)
  all.delete(item)
  if (all.size >= MOST_RUNS) all.delete(all.keys().next().value as T)
  all.set(item, old === undefined || old === site ? site : '')
}

const isFrom = (senders: ReadonlySet<string>, site: string): boolean => site !== '' && [...senders].some(sender => site === sender || site.endsWith(`.${sender}`) || sender.endsWith(`.${site}`))
const bareCode = (code: string): string => code.replace(/[ -]/g, '').toUpperCase()
/** The words for a code in a mail, in the languages that the app speaks and some others. */
const CODE = /(?:\b(?:codes?|pin|otp|tan|passcode|password|kod|c[oó]digo|codice)\b|code\b|passwort|kennwort|mã|验证码|驗證碼|代码|代碼|校验码|動態密碼|动态密码)/i
/** Without such a word, a number is a code when the sentence or the line holds nothing else that it could be. */
const USE_IT = /\b(?:use|enter|type)\s+(\d{4,8}|\d{3}[ -]\d{3,4})\b/gi
const TO_SIGN_IN = /\b(?:verif\w*|confirm\w*|authenti\w*|(?:sign|log)(?:ing)?[ -]?in)\b|xác (?:nhận|minh|thực)/i
/** Digits, or capitals and digits, also behind the letters of a site: G-482913. */
const WITH_DIGITS = /(?<![\w@./:-])(?:[A-Z]{1,4}-)?(?=[A-Z\d -]*\d)[A-Z\d]{2,8}(?:[ -]?[A-Z\d]{2,8})?(?![\w@])/g
const SMALL = /(?<![\w@./:-])(?=[a-z]*\d)(?=\d*[a-z])[a-z\d]{5,10}(?![\w@])/g
const SPACED = /(?<![\w.])(?:[A-Z\d][ -]){3,9}[A-Z\d](?!\w)/g
/** Only capitals make a code when the sentence says so, or when they stand alone in their line. */
const LETTERS = /(?:\b(?:code|pin|otp|passcode|kod|c[oó]digo|codice)|code|mã(?: xác \S+)?|验证码|驗證碼|代码|代碼)\s*(?:is|ist|es|est|là|是|为|為|:|：)*\s*["“']?([A-Z]{4,10}(?:-[A-Z]{3,6})?)(?![\w@])/gi
const ALONE = /^\s*(?:([A-Z]{4,10}(?:-[A-Z]{3,6})?)|(\d{4,8}|\d{3}[ -]\d{3,4}))\s*$/

/** Codes such as "Your code is 483920", with the site of whoever sent the mail that holds them. */
function* codesIn(text: string): Generator<readonly [string, string]> {
  let mails: unknown
  try { const said = JSON.parse(text) as { mails?: unknown }; mails = Array.isArray(said.mails) ? said.mails : [said] } catch { mails = [text] }
  for (const mail of mails as unknown[]) {
    const from = typeof mail === 'object' && mail !== null && 'from' in mail ? String(mail.from) : ''
    const site = /@([\w.-]+)/.exec(from)?.[1]?.toLowerCase().replace(/\.+$/, '') ?? ''
    // As it is read, with its lines.
    const words = typeof mail === 'string' ? mail : textsIn(mail).join('\n')
    const lines = words.split(/\r?\n/)
    for (let at = 0; at < lines.length; at += 1) {
      const line = (lines[at] ?? '').slice(0, 2000)
      const alone = ALONE.exec(line)
      // The code often stands in a line of its own, some lines below the words about it.
      const around = lines.slice(Math.max(0, at - 4), at + 3).join('\n')
      for (const [, code = ''] of line.matchAll(USE_IT)) if (TO_SIGN_IN.test(around) || CODE.test(around)) yield [bareCode(code), site]
      if (!CODE.test(around)) { if (alone?.[2] !== undefined && TO_SIGN_IN.test(around)) yield [bareCode(alone[2]), site]; continue }
      const isHere = CODE.test(line) || line.length < 40
      const found = [...line.matchAll(WITH_DIGITS), ...(isHere ? [...line.matchAll(SPACED), ...line.matchAll(SMALL)] : [])].flatMap(([whole]) => [whole, whole.replace(/^[A-Z]{1,4}-/, '')])
      for (const code of new Set(found)) if (bareCode(code).length >= 4 && bareCode(code).length <= 12 && !/^(?:19|20)\d\d$/.test(code)) yield [bareCode(code), site]
      for (const [, code = ''] of line.matchAll(LETTERS)) if (code === code.toUpperCase()) yield [bareCode(code), site]
      if (alone?.[1] !== undefined && CODE.test(lines.slice(Math.max(0, at - 3), at).join(' '))) yield [bareCode(alone[1]), site]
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
  for (const [address] of plain(text).matchAll(/(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)) yield address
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

/**
 * Reading a mailbox over IMAP4rev1: enough to search, read, sort and keep a copy of what was sent.
 * @module @nyx-os/adapters/mail/imap
 */

import { isThisComputer, type FetchedMail, type MailFlag, type MailSearch, type MailSession, type MailSignIn, type MailboxFolder, type ServerAddress } from '@nyx-os/slots'
import { FOR_A_WHOLE_MAIL, Wire, plainSignIn, xoauth2 } from './wire.ts'

/** A piece of an answer: text, bytes, nothing, or a list of these. */
type Item = string | Buffer | null | Item[]
class InterruptedLookup extends Error {}

interface ReadProbe {
  readonly signal: AbortSignal
  readonly mayLook: () => boolean
}

const check = (probe?: ReadProbe): void => {
  if (probe === undefined) return
  probe.signal.throwIfAborted()
  if (!probe.mayLook()) throw new Error('Read access was withdrawn.')
}

/** Read a line with its byte strings into pieces. */
export function readItems(parts: readonly (string | Buffer)[], strict = false): Item[] {
  const stack: Item[][] = [[]]
  const add = (item: Item): void => { stack.at(-1)?.push(item) }
  for (const part of parts) {
    if (typeof part !== 'string') { add(part); continue }
    // An atom may hold a part in square brackets, as in BODY[HEADER.FIELDS (FROM)]<0>.
    let position = 0
    for (const match of part.matchAll(/(\(|\))|"((?:[^"\\]|\\.)*)"|(?:[^\s()"[\]]|\[[^\]]*\])+/g)) {
      const [token, , quoted] = match
      if (strict && (/\S/.test(part.slice(position, match.index)) || (token === ')' && stack.length === 1))) throw new Error('Malformed IMAP data.')
      position = match.index + token.length
      if (token === '(') { const list: Item[] = []; add(list); stack.push(list) }
      else if (token === ')') { if (stack.length > 1) stack.pop() }
      else if (quoted !== undefined) add(quoted.replace(/\\(.)/g, '$1'))
      else add(token.toUpperCase() === 'NIL' ? null : token)
    }
    if (strict && /\S/.test(part.slice(position))) throw new Error('Malformed IMAP data.')
  }
  if (strict && stack.length !== 1) throw new Error('Incomplete IMAP data.')
  return stack[0] ?? []
}

/** Folder names outside ASCII come in a form of UTF-7. */
export function decodeFolder(name: string): string {
  return name.replace(/&([^-]*)-/g, (whole, code: string) => {
    const bytes = Buffer.from(code.replaceAll(',', '/'), 'base64')
    // Some old folders have a plain "&" in their name.
    return code === '' ? '&' : bytes.length === 0 || bytes.length % 2 === 1 ? whole : bytes.swap16().toString('utf16le')
  })
}
export function encodeFolder(name: string): string {
  return name.replaceAll('&', '&-').replace(/[^\x20-\x7e]+/g, text => `&${Buffer.from(text, 'utf16le').swap16().toString('base64').replaceAll('/', ',').replace(/=+$/, '')}-`)
}

const text = (item: Item | undefined): string => typeof item === 'string' ? item : Buffer.isBuffer(item) ? item.toString('utf8') : ''
const DAYS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const imapDate = (date: Date): string => `${date.getUTCDate()}-${DAYS[date.getUTCMonth()]}-${date.getUTCFullYear()}`

export class Imap implements MailSession {
  private readonly wire: Wire
  private count = 0
  private abilities = new Set<string>()
  /** The highest number that the next new mail can get, and a mark that changes when all numbers do. */
  uidNext = 0
  uidValidity = 0

  private readonly probe: ReadProbe | undefined
  private remaining = 1024 * 1024
  private constructor(wire: Wire, probe?: ReadProbe) { this.wire = wire; this.probe = probe }

  static async open(address: ServerAddress, who: MailSignIn, probe?: ReadProbe): Promise<Imap> {
    check(probe)
    const wire = await Wire.open(address, undefined, probe?.signal)
    const imap = new Imap(wire, probe)
    try {
      check(probe)
      const greeting = await wire.readLine()
      if (probe && !/^\* OK /i.test(greeting.toString('utf8'))) throw new Error('Unexpected IMAP greeting.')
      if (address.security === 'starttls') {
        await imap.readAbilities()
        // A program on this computer may go without. Everything else is encrypted, or nothing is sent.
        if (imap.abilities.has('STARTTLS') || !isThisComputer(address.host)) {
          await imap.run(['STARTTLS'])
          await wire.startTls()
        }
      }
      if (!wire.isSafe) throw new Error('The connection is not encrypted.')
      await imap.readAbilities()
      try {
        if (who.token !== undefined) await imap.run(['AUTHENTICATE XOAUTH2 ', xoauth2(who)])
        else if (imap.abilities.has('AUTH=PLAIN') && imap.abilities.has('SASL-IR')) await imap.run(['AUTHENTICATE PLAIN ', plainSignIn(who)])
        else await imap.run(['LOGIN ', { bytes: who.user }, ' ', { bytes: who.password ?? '' }])
      } catch (error) {
        throw new Error(`${address.host} refused the sign-in. ${error instanceof Error ? error.message : ''}`.trim())
      }
      await imap.readAbilities()
      return imap
    } catch (error) {
      wire.close()
      throw error
    }
  }

  private async readAbilities(): Promise<void> {
    this.abilities.clear()
    for (const line of await this.run(['CAPABILITY'])) {
      if (text(line[0]).toUpperCase() === 'CAPABILITY') this.abilities = new Set(line.slice(1).map(item => text(item).toUpperCase()))
    }
  }

  /** One whole answer: a line, and the byte strings inside it. */
  private async readAnswer(): Promise<{ readonly parts: (string | Buffer)[], readonly first: string }> {
    const parts: (string | Buffer)[] = []
    for (;;) {
      check(this.probe)
      const line = (await this.wire.readLine()).toString('utf8')
      const literal = /\{(\d+)\+?\}$/.exec(line)
      if (this.probe !== undefined) {
        this.remaining -= Buffer.byteLength(line) + 2 + Number(literal?.[1] ?? 0)
        if (this.remaining < 0) throw new Error('Too much data for a Sent lookup.')
      }
      parts.push(literal === null ? line : line.slice(0, literal.index))
      if (literal === null) return { parts, first: String(parts[0]) }
      check(this.probe)
      parts.push(await this.wire.readBytes(Number(literal[1])))
    }
  }

  /** Send a command and return what the server said to it. `bytes` go as a counted string, so nothing in them can be a command. */
  private async run(command: readonly (string | { readonly bytes: string | Buffer })[], mode?: 'read-only' | 'sent-query'): Promise<Item[][]> {
    check(this.probe)
    this.count += 1
    const tag = `N${this.count}`
    const answers: Item[][] = []
    this.wire.write(`${tag} `)
    const next = async (budgetAtSend?: number): Promise<'go' | 'done'> => {
      for (;;) {
        const firstReply = mode === 'sent-query' && this.probe && budgetAtSend === this.remaining && answers.length === 0
        const { parts, first } = await this.readAnswer()
        if (first.startsWith('+')) return 'go'
        if (first.startsWith('* ')) {
          if (this.probe && /^\* (?:BYE|BAD|NO)\b/i.test(first)) throw new Error('The mailbox lookup failed.')
          const strict = !!this.probe && /^\* (?:LIST|SEARCH|\d+ FETCH)\b/i.test(first)
          answers.push(readItems([first.slice(2), ...parts.slice(1)], strict))
          continue
        }
        if (!first.startsWith(`${tag} `)) continue
        const words = first.slice(tag.length + 1)
        // RFC 5530. Only the first tagged response after the entire read-only query
        // qualifies. A denial mentioning the code, a literal or a partial result cannot defer.
        if (firstReply && parts.length === 1 && /^NO \[UNAVAILABLE\](?: [^\r\n]+)?$/i.test(words) && !words.includes('\0')) {
          throw new InterruptedLookup()
        }
        if (mode === 'read-only' && !/^OK \[READ-ONLY\](?: |$)/i.test(words)) throw new Error('Expected a read-only mailbox.')
        if (/^OK\b/i.test(words)) return 'done'
        throw new Error(words.replace(/^(?:NO|BAD)\s*(?:\[[^\]]*\]\s*)?/i, '').slice(0, 300) || 'The mail server said no.')
      }
    }
    for (const part of command) {
      if (typeof part === 'string') { this.wire.write(part); continue }
      const bytes = typeof part.bytes === 'string' ? Buffer.from(part.bytes) : part.bytes
      this.wire.write(`{${bytes.length}}\r\n`)
      if (await next() === 'done') throw new Error('The mail server answered out of turn.')
      check(this.probe)
      this.wire.write(bytes)
    }
    this.wire.write('\r\n')
    // Begin only after sending the full command, including any synchronized literal.
    // Every complete response line consumes the probe budget. Wire also checks partial bytes.
    const before = this.remaining
    try {
      while (await next(before) !== 'done') { check(this.probe); this.wire.write('\r\n') }
    } catch (error) {
      if (mode === 'sent-query' && this.probe && this.remaining === before && answers.length === 0 &&
          this.wire.resetWithoutData(error)) throw new InterruptedLookup()
      throw error
    }
    return answers
  }

  /** AccountBook pins the provider's TLS endpoints and verifies the complete message. An ordinary
   * folder named Sent, or a message merely mentioning the ID, is never evidence. No APPEND, flag
   * changes or second SMTP connection. Drop the short-lived connection even if permission expires. */
  static async sentOriginal(address: ServerAddress, who: MailSignIn, messageId: string, probe: ReadProbe, provider = 'gmail'): Promise<Buffer | 'pending' | undefined> {
    const allowedDomains: Record<string, RegExp> = {
      gmail: /^<[0-9a-f-]{36}@(?:gmail|googlemail)\.com>$/i,
      outlook: /^<[0-9a-f-]{36}@(?:outlook|hotmail|live|msn)\.com>$/i,
      yahoo: /^<[0-9a-f-]{36}@(?:yahoo|ymail|aol)\.com>$/i,
      agentmail: /^<[0-9a-f-]{36}@agentmail\.to>$/i,
    }
    const pattern = allowedDomains[provider]
    if (!pattern?.test(messageId)) return
    const imap = await Imap.open(address, who, probe)
    try {
      const isGmail = provider === 'gmail'
      if (isGmail && !imap.abilities.has('X-GM-EXT-1')) return
      const sent = (await imap.run(['LIST "" "*"'])).filter(line => text(line[0]).toUpperCase() === 'LIST' &&
        Array.isArray(line[1]) && line[1].some(item => text(item).toLowerCase() === '\\sent'))
      const flags = sent[0]?.[1]
      const folder = text(sent[0]?.[3])
      if (sent.length !== 1 || !folder || !Array.isArray(flags) || flags.some(item => /^\\(?:noselect|nonexistent|trash|junk|drafts|all)$/i.test(text(item)))) return
      await imap.run(['EXAMINE ', { bytes: folder }], 'read-only')
      const results = (await imap.run(['UID SEARCH HEADER Message-ID ', { bytes: messageId }], 'sent-query')).filter(line => text(line[0]).toUpperCase() === 'SEARCH')
      check(probe)
      // Only a successful empty search may need more time for indexing.
      if (results.length === 1 && results[0]?.length === 1) return 'pending'
      const uid = text(results[0]?.[1])
      if (results.length !== 1 || results[0]?.length !== 2 || !/^[1-9]\d{0,9}$/.test(uid) || Number(uid) > 0xffffffff) return
      const fetchItems = isGmail
        ? 'UID FLAGS X-GM-MSGID X-GM-LABELS RFC822.SIZE BODY.PEEK[]<0.524288>'
        : 'UID FLAGS RFC822.SIZE BODY.PEEK[]<0.524288>'
      const found = (await imap.run([`UID FETCH ${uid} (${fetchItems})`], 'sent-query'))
        .filter(line => text(line[1]).toUpperCase() === 'FETCH')
      check(probe)
      const values = found[0]?.[2]
      if (found.length !== 1 || found[0]?.length !== 3 || !/^[1-9]\d*$/.test(text(found[0][0])) || !Array.isArray(values) || values.length % 2 !== 0) return
      const fields = new Map<string, Item>()
      for (let i = 0; i < values.length; i += 2) {
        const key = text(values[i]).toUpperCase().replace(/^BODY\[\]<0>$/, 'BODY[]')
        if (fields.has(key)) return
        fields.set(key, values[i + 1] ?? null)
      }
      const state = fields.get('FLAGS')
      const raw = fields.get('BODY[]')
      if (text(fields.get('UID')) !== uid) return
      if (isGmail) {
        const gmailId = text(fields.get('X-GM-MSGID'))
        const labels = fields.get('X-GM-LABELS')
        if (!/^[1-9]\d{0,19}$/.test(gmailId) || BigInt(gmailId) > 0xffffffffffffffffn) return
        if (!Array.isArray(labels) || new Set(labels).size !== labels.length || !labels.includes('\\Sent') || !labels.every(label => ['\\Sent', '\\Important', '\\Starred'].includes(text(label)))) return
      }
      if (!Array.isArray(state) || state.some(item => typeof item !== 'string' || /^\\(?:Deleted|Draft)$/i.test(item))) return
      if (Buffer.isBuffer(raw) && raw.length <= 524288 && String(raw.length) === text(fields.get('RFC822.SIZE'))) return raw
    } catch (error) {
      if (!(error instanceof InterruptedLookup)) throw error
      check(probe)
      // Ask the existing bounded scheduler for a fresh authorized lookup, never retry here.
      return 'pending'
    } finally { imap.wire.close() }
  }

  async folders(): Promise<MailboxFolder[]> {
    return (await this.run(['LIST "" "*"'])).flatMap((line) => {
      if (text(line[0]).toUpperCase() !== 'LIST' || !Array.isArray(line[1])) return []
      const flags = line[1].map(item => text(item).toLowerCase())
      if (flags.includes('\\noselect') || flags.includes('\\nonexistent')) return []
      const name = decodeFolder(text(line[3]))
      const said = ['sent', 'trash', 'archive', 'junk', 'drafts', 'all'].find(use => flags.includes(`\\${use}`))
      const last = name.split(/[/.]/).at(-1)?.toLowerCase() ?? ''
      const guessed = /^sent( |$)/.test(last) ? 'sent' : /^(?:trash|deleted( items| messages)?|bin)$/.test(last) ? 'trash' : last === 'archive' ? 'archive' : /^(?:junk( e-?mail)?|spam)$/.test(last) ? 'junk' : last === 'drafts' ? 'drafts' : ''
      return [{ name, use: said ?? guessed }]
    })
  }

  async select(folder: string, canChange: boolean = false): Promise<void> {
    for (const line of await this.run([canChange ? 'SELECT ' : 'EXAMINE ', { bytes: encodeFolder(folder) }])) {
      const said = line.map(text).join(' ')
      this.uidNext = Number(/\[UIDNEXT (\d+)/.exec(said)?.[1] ?? this.uidNext)
      this.uidValidity = Number(/\[UIDVALIDITY (\d+)/.exec(said)?.[1] ?? this.uidValidity)
    }
  }

  /** Numbers of the mails that fit, newest first. */
  async search(what: MailSearch): Promise<number[]> {
    const words: (string | { bytes: string })[] = []
    const add = (name: string, value: string | undefined): void => { if (value !== undefined && value !== '') words.push(` ${name} `, { bytes: value }) }
    for (const word of (what.words ?? '').match(/"[^"]+"|\S+/g)?.slice(0, 8) ?? []) add('TEXT', word.replaceAll('"', ''))
    add('FROM', what.from)
    add('TO', what.to)
    add('SUBJECT', what.subject)
    if (what.unread !== undefined) words.push(what.unread ? ' UNSEEN' : ' SEEN')
    if (what.since !== undefined) words.push(` SINCE ${imapDate(what.since)}`)
    if (what.before !== undefined) words.push(` BEFORE ${imapDate(what.before)}`)
    if (what.afterUid !== undefined) words.push(` UID ${what.afterUid + 1}:*`)
    if (words.length === 0) words.push(' ALL')
    const isPlain = words.every(word => typeof word === 'string' || /^[\x20-\x7e]*$/.test(word.bytes))
    const lines = await this.run([`UID SEARCH${isPlain ? '' : ' CHARSET UTF-8'}`, ...words])
    return lines.flatMap(line => text(line[0]).toUpperCase() === 'SEARCH' ? line.slice(1).map(item => Number(text(item))) : [])
      .filter(uid => uid > (what.afterUid ?? 0)).sort((a, b) => b - a)
  }

  /** `limit` reads only the start of each mail. Reading doesn't mark a mail as read. */
  async fetch(uids: readonly number[], limit?: number): Promise<FetchedMail[]> {
    if (uids.length === 0) return []
    const part = limit === undefined ? 'BODY.PEEK[]' : `BODY.PEEK[]<0.${limit}>`
    return (await this.run([`UID FETCH ${uids.join(',')} (UID FLAGS INTERNALDATE RFC822.SIZE ${part})`])).flatMap((line) => {
      const values = line[2]
      if (text(line[1]).toUpperCase() !== 'FETCH' || !Array.isArray(values)) return []
      const read = new Map<string, Item>()
      for (let i = 0; i + 1 < values.length; i += 2) read.set(text(values[i]).toUpperCase().replace(/\[.*$/, ''), values[i + 1] ?? null)
      const flags = read.get('FLAGS')
      const content = read.get('BODY')
      const receivedAt = Date.parse(text(read.get('INTERNALDATE')).trim().replace(/^(\d+)-(\w+)-/, '$1 $2 '))
      return [{
        uid: Number(text(read.get('UID'))),
        flags: Array.isArray(flags) ? flags.map(text) : [],
        receivedAt: Number.isNaN(receivedAt) ? undefined : receivedAt,
        size: Number(text(read.get('RFC822.SIZE'))),
        content: Buffer.isBuffer(content) ? content : Buffer.from(text(content)),
      }]
    }).filter(mail => uids.includes(mail.uid)).sort((a, b) => b.uid - a.uid)
  }

  async mark(uids: readonly number[], flag: MailFlag, isOn: boolean): Promise<void> {
    if (uids.length > 0) await this.run([`UID STORE ${uids.join(',')} ${isOn ? '+' : '-'}FLAGS.SILENT (${flag})`])
  }

  /** Nothing is ever deleted for good here. Without MOVE the server copies first. */
  async move(uids: readonly number[], folder: string): Promise<void> {
    if (uids.length === 0) return
    const target = { bytes: encodeFolder(folder) }
    if (this.abilities.has('MOVE')) { await this.run([`UID MOVE ${uids.join(',')} `, target]); return }
    if (!this.abilities.has('UIDPLUS')) throw new Error('This mail server can\'t move mails safely.')
    await this.run([`UID COPY ${uids.join(',')} `, target])
    await this.mark(uids, '\\Deleted', true)
    await this.run([`UID EXPUNGE ${uids.join(',')}`])
  }

  async append(folder: string, raw: Buffer): Promise<void> {
    this.wire.timeoutMs = FOR_A_WHOLE_MAIL
    await this.run(['APPEND ', { bytes: encodeFolder(folder) }, ' (\\Seen) ', { bytes: raw }])
  }

  async close(): Promise<void> {
    await this.run(['LOGOUT']).catch(() => undefined)
    this.wire.close()
  }
}

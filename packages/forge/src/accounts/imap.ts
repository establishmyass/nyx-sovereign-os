/**
 * Reading a mailbox over IMAP4rev1: enough to search, read, sort and keep a copy of what was sent.
 * @module @nyx-os/forge/accounts/imap
 */

import { FOR_A_WHOLE_MAIL, Wire, isThisComputer, plainSignIn, xoauth2, type MailSignIn, type ServerAddress } from './wire.ts'

/** A piece of an answer: text, bytes, nothing, or a list of these. */
type Item = string | Buffer | null | Item[]

export interface MailboxFolder {
  readonly name: string
  /** What it is for, as the server says: `sent`, `trash`, `archive`, `junk`, `drafts`, `all` or an empty string. */
  readonly use: string
}

export interface FetchedMail {
  readonly uid: number
  readonly flags: readonly string[]
  readonly receivedAt: number | undefined
  readonly size: number
  readonly content: Buffer
}

export interface MailSearch {
  readonly words?: string
  readonly from?: string
  readonly to?: string
  readonly subject?: string
  readonly unread?: boolean
  readonly since?: Date
  readonly before?: Date
  readonly afterUid?: number
}

/** Read a line with its byte strings into pieces. */
export function readItems(parts: readonly (string | Buffer)[]): Item[] {
  const stack: Item[][] = [[]]
  const add = (item: Item): void => { stack.at(-1)?.push(item) }
  for (const part of parts) {
    if (typeof part !== 'string') { add(part); continue }
    // An atom may hold a part in square brackets, as in BODY[HEADER.FIELDS (FROM)]<0>.
    for (const [token, , quoted] of part.matchAll(/(\(|\))|"((?:[^"\\]|\\.)*)"|(?:[^\s()"[\]]|\[[^\]]*\])+/g)) {
      if (token === '(') { const list: Item[] = []; add(list); stack.push(list) }
      else if (token === ')') { if (stack.length > 1) stack.pop() }
      else if (quoted !== undefined) add(quoted.replace(/\\(.)/g, '$1'))
      else add(token.toUpperCase() === 'NIL' ? null : token)
    }
  }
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

export class Imap {
  private readonly wire: Wire
  private count = 0
  private abilities = new Set<string>()
  /** The highest number that the next new mail can get, and a mark that changes when all numbers do. */
  uidNext = 0
  uidValidity = 0

  private constructor(wire: Wire) { this.wire = wire }

  static async open(address: ServerAddress, who: MailSignIn): Promise<Imap> {
    const wire = await Wire.open(address)
    const imap = new Imap(wire)
    try {
      await wire.readLine()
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
    for (const line of await this.run(['CAPABILITY'])) {
      if (text(line[0]).toUpperCase() === 'CAPABILITY') this.abilities = new Set(line.slice(1).map(item => text(item).toUpperCase()))
    }
  }

  /** One whole answer: a line, and the byte strings inside it. */
  private async readAnswer(): Promise<{ readonly parts: (string | Buffer)[], readonly first: string }> {
    const parts: (string | Buffer)[] = []
    for (;;) {
      const line = (await this.wire.readLine()).toString('utf8')
      const literal = /\{(\d+)\+?\}$/.exec(line)
      parts.push(literal === null ? line : line.slice(0, literal.index))
      if (literal === null) return { parts, first: String(parts[0]) }
      parts.push(await this.wire.readBytes(Number(literal[1])))
    }
  }

  /** Send a command and return what the server said to it. `bytes` go as a counted string, so nothing in them can be a command. */
  private async run(command: readonly (string | { readonly bytes: string | Buffer })[]): Promise<Item[][]> {
    this.count += 1
    const tag = `N${this.count}`
    const answers: Item[][] = []
    this.wire.write(`${tag} `)
    const next = async (): Promise<'go' | 'done'> => {
      for (;;) {
        const { parts, first } = await this.readAnswer()
        if (first.startsWith('+')) return 'go'
        if (first.startsWith('* ')) {
          answers.push(readItems([first.slice(2), ...parts.slice(1)]))
          continue
        }
        if (!first.startsWith(`${tag} `)) continue
        const words = first.slice(tag.length + 1)
        if (/^OK\b/i.test(words)) return 'done'
        throw new Error(words.replace(/^(?:NO|BAD)\s*(?:\[[^\]]*\]\s*)?/i, '').slice(0, 300) || 'The mail server said no.')
      }
    }
    for (const part of command) {
      if (typeof part === 'string') { this.wire.write(part); continue }
      const bytes = typeof part.bytes === 'string' ? Buffer.from(part.bytes) : part.bytes
      this.wire.write(`{${bytes.length}}\r\n`)
      if (await next() === 'done') throw new Error('The mail server answered out of turn.')
      this.wire.write(bytes)
    }
    this.wire.write('\r\n')
    while (await next() !== 'done') this.wire.write('\r\n')
    return answers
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

  async mark(uids: readonly number[], flag: '\\Seen' | '\\Flagged' | '\\Deleted', isOn: boolean): Promise<void> {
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

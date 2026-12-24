/**
 * Reading and writing mail messages (RFC 5322, MIME). No network here.
 * @module @nyx-os/forge/accounts/mime
 */

import { randomUUID } from 'node:crypto'
import { extractReadableHtml } from '@nyx-os/kernel'

export interface MailAddress {
  readonly name: string
  readonly address: string
}

export interface MailAttachment {
  readonly filename: string
  readonly mimeType: string
  readonly size: number
  readonly content: Buffer
}

export interface ParsedMail {
  readonly headers: ReadonlyMap<string, string>
  readonly subject: string
  readonly from: readonly MailAddress[]
  readonly to: readonly MailAddress[]
  readonly cc: readonly MailAddress[]
  readonly replyTo: readonly MailAddress[]
  readonly date: number | undefined
  readonly messageId: string
  readonly references: string
  /** The plain version, or an empty string when there is only `html`. */
  readonly text: string
  readonly html: string
  readonly attachments: readonly MailAttachment[]
}

function decodeCharset(bytes: Buffer, charset: string | undefined): string {
  const name = (charset ?? 'utf-8').toLowerCase()
  try {
    // Mail that says nothing, or only US-ASCII, often holds UTF-8.
    return new TextDecoder(/^(?:us-ascii|ascii|unknown.*|)$/.test(name) ? 'utf-8' : name).decode(bytes)
  } catch {
    return bytes.toString('utf8')
  }
}

function decodeQuotedPrintable(text: string): Buffer {
  const lines = text.split(/\r?\n/)
  const joined = lines.map((line, i) => {
    // Spaces at the end of a line came on the way.
    let end = line.length
    while (line[end - 1] === ' ' || line[end - 1] === '\t') end -= 1
    return line[end - 1] === '=' ? line.slice(0, end - 1) : line.slice(0, end) + (i === lines.length - 1 ? '' : '\r\n')
  }).join('')
  const bytes = Buffer.alloc(joined.length)
  let size = 0
  for (let i = 0; i < joined.length; i += 1) {
    const hex = joined[i] === '=' ? joined.slice(i + 1, i + 3) : ''
    const isHex = /^[0-9a-f]{2}$/i.test(hex)
    bytes[size] = isHex ? Number.parseInt(hex, 16) : joined.charCodeAt(i) & 0xff
    size += 1
    if (isHex) i += 2
  }
  return bytes.subarray(0, size)
}

/** `=?utf-8?Q?Gr=C3=BC=C3=9Fe?=` as people read it. */
export function decodeWords(value: string): string {
  return value.replace(/=\?[^?\s]+\?[bq]\?[^?]*\?=(?:\s*=\?[^?\s]+\?[bq]\?[^?]*\?=)*/gi, (run) => {
    // Some programs cut a letter in half, so words that belong together are put together before they are read.
    const pieces: { readonly charset: string, readonly bytes: Buffer[] }[] = []
    for (const [, charset = '', kind = '', data = ''] of run.matchAll(/=\?([^?*\s]+)(?:\*[^?\s]*)?\?([bq])\?([^?]*)\?=/gi)) {
      const bytes = kind.toLowerCase() === 'b' ? Buffer.from(data, 'base64') : decodeQuotedPrintable(data.replaceAll('_', '=20'))
      const last = pieces.at(-1)
      // In the old Japanese ones, each word starts anew.
      if (last?.charset === charset.toLowerCase() && !/^iso-2022/i.test(charset)) last.bytes.push(bytes)
      else pieces.push({ charset: charset.toLowerCase(), bytes: [bytes] })
    }
    return pieces.map(piece => decodeCharset(Buffer.concat(piece.bytes), piece.charset)).join('')
  })
}

/** No header that means something is longer. */
const MAX_HEADER = 60_000

function readHeaders(bytes: Buffer): Map<string, string> {
  let block: string
  // Newer programs write headers in plain UTF-8.
  try { block = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { block = decodeCharset(bytes, 'windows-1252') }
  const headers = new Map<string, string>()
  for (const line of block.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    // The first one counts. A second "From" is a trick.
    if (!headers.has(name)) headers.set(name, line.slice(colon + 1, colon + 1 + MAX_HEADER).trim())
  }
  return headers
}

/** A header such as `text/plain; charset="utf-8"; name*=utf-8''a%20b.txt`. */
function readParameters(value: string): { readonly main: string, readonly parameters: ReadonlyMap<string, string> } {
  const parameters = new Map<string, string>()
  const pieces = new Map<string, string[]>()
  for (const match of value.matchAll(/;\s*([\w-]+)(\*\d+)?(\*)?\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]*))/g)) {
    const [, name = '', part, star, quoted, bare = ''] = match
    let text = quoted === undefined ? bare : quoted.replace(/\\(.)/g, '$1')
    if (star !== undefined) {
      const encoded = /^([^']*)'[^']*'(.*)$/s.exec(text)
      const raw = encoded?.[2] ?? text
      const bytes = Buffer.from(raw.replace(/%([0-9a-f]{2})/gi, (_whole, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), 'latin1')
      text = decodeCharset(bytes, encoded?.[1] || 'utf-8')
    } else {
      text = decodeWords(text)
    }
    const key = name.toLowerCase()
    if (part === undefined) parameters.set(key, text)
    else pieces.set(key, [...pieces.get(key) ?? [], text])
  }
  for (const [key, parts] of pieces) if (!parameters.has(key)) parameters.set(key, parts.join(''))
  return { main: (value.split(';')[0] ?? '').trim().toLowerCase(), parameters }
}

interface WrittenAddress {
  /** What stands outside of `<` and `>`, without comments. */
  readonly words: string
  readonly angled: string | undefined
  /** Something behind the address, or a quote that never ends. */
  readonly isOdd: boolean
}

/** Cut a list at its commas, but not at those inside a name. */
function splitAddresses(value: string, isStrict: boolean = false): WrittenAddress[] {
  // A sign that never ends is a part of the name, as in `5" Pipe Co`.
  const lastOf = { '"': value.lastIndexOf('"'), '(': value.lastIndexOf(')') }
  const found: WrittenAddress[] = []
  let words = ''
  let angled: string | undefined
  let isOdd = false
  let open = ''
  const end = (): void => {
    if (words.trim() !== '' || angled !== undefined) found.push({ words: words.trim(), angled: angled?.trim(), isOdd: isOdd || open !== '' })
    words = ''
    angled = undefined
    isOdd = false
  }
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i] ?? ''
    if (open === '"') {
      if (char === '\\') { words += char + (value[i + 1] ?? ''); i += 1; continue }
      if (char === '"') open = ''
      words += char
    } else if (open === '(') {
      if (char === ')') open = ''
    } else if (open === '<') {
      if (char === '>') open = ''
      else angled = (angled ?? '') + char
    } else if (char === ',' || char === ';') {
      end()
    } else if (char === '<' && angled === undefined) {
      open = char
      angled = ''
    } else if ((char === '"' || char === '(') && (isStrict || lastOf[char] > i)) {
      open = char
      if (char === '"') words += char
      if (angled !== undefined) isOdd = true
    } else {
      if (angled !== undefined && char.trim() !== '') isOdd = true
      words += char
    }
  }
  end()
  return found
}

const nameOf = (words: string): string => decodeWords((words.startsWith('"') && words.endsWith('"') && words.length > 1 ? words.slice(1, -1) : words).replace(/\\(.)/g, '$1')).trim()

export function readAddresses(value: string | undefined): MailAddress[] {
  return splitAddresses(value ?? '').flatMap(({ words, angled }) => {
    // A group name, such as "Friends: a@example.com, b@example.com;".
    const clean = words.replace(/^[^"<>@:]*:/, '').trim()
    const address = angled ?? clean
    return address.includes('@') ? [{ name: angled === undefined ? '' : nameOf(clean), address }] : []
  })
}

/** An address with its name, written so that it reads back as the same one. A name such as `boss@example.com, x` can't pass for an address of its own. */
export const showAddress = ({ name, address }: MailAddress): string => name === '' || name === address ? address
  : `${/[,;:<>"@()[\]\\]/.test(name) ? `"${name.replace(/(["\\])/g, '\\$1')}"` : name} <${address}>`

interface Found {
  text: string
  html: string
  readonly attachments: MailAttachment[]
  parts: number
}

function readPart(raw: Buffer, found: Found, depth: number): ReadonlyMap<string, string> {
  const source = raw.toString('latin1')
  found.parts += 1
  const end = /\r?\n\r?\n/.exec(source)
  const isBare = /^\r?\n/.test(source)
  const headers = readHeaders(isBare ? Buffer.alloc(0) : raw.subarray(0, end?.index ?? source.length))
  const bodyAt = isBare ? 0 : end === null ? source.length : end.index + end[0].length
  const { main, parameters } = readParameters(headers.get('content-type') ?? 'text/plain')
  if (main.startsWith('multipart/') && depth < 12) {
    const boundary = parameters.get('boundary')
    if (boundary === undefined) return headers
    const mark = `--${boundary}`
    const starts: number[] = []
    for (let at = source.indexOf(mark, bodyAt); at !== -1; at = source.indexOf(mark, at + mark.length)) {
      if (at === bodyAt || source[at - 1] === '\n') starts.push(at)
    }
    for (const [i, at] of starts.entries()) {
      // Nobody writes a mail with so many parts by hand.
      if (found.parts > 500) break
      if (source.startsWith('--', at + mark.length)) break
      const line = source.indexOf('\n', at)
      if (line === -1) break
      const stop = starts[i + 1] ?? raw.length
      readPart(raw.subarray(line + 1, stop - (source[stop - 2] === '\r' ? 2 : source[stop - 1] === '\n' ? 1 : 0)), found, depth + 1)
    }
    return headers
  }
  const body = raw.subarray(bodyAt)
  const encoding = (headers.get('content-transfer-encoding') ?? '').trim().toLowerCase()
  const bytes = encoding === 'base64' ? Buffer.from(body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64')
    : encoding === 'quoted-printable' ? decodeQuotedPrintable(body.toString('latin1')) : body
  const disposition = readParameters(headers.get('content-disposition') ?? '')
  const filename = disposition.parameters.get('filename') ?? parameters.get('name')
  if (disposition.main !== 'attachment' && filename === undefined && (main === 'text/plain' || main === 'text/html')) {
    const text = decodeCharset(bytes, parameters.get('charset'))
    if (main === 'text/html') found.html += text
    else found.text += (found.text === '' ? '' : '\n') + text
    return headers
  }
  if (main === 'message/rfc822' && filename === undefined && depth < 12) {
    const inner = readMail(bytes, depth + 1)
    found.text += `\n\n--- Forwarded mail from ${inner.from.map(showAddress).join(', ')}: ${inner.subject} ---\n${readableText(inner)}`
    found.attachments.push(...inner.attachments)
    return headers
  }
  found.attachments.push({ filename: (filename ?? (main === 'text/calendar' ? 'invitation.ics' : 'file')).replace(/[\\/\0]/g, '_').slice(0, 200), mimeType: main, size: bytes.length, content: Buffer.from(bytes) })
  return headers
}

/** Read a whole message, or the first part of one. */
export const parseMail = (raw: Buffer): ParsedMail => readMail(raw, 0)

function readMail(raw: Buffer, depth: number): ParsedMail {
  const found: Found = { text: '', html: '', attachments: [], parts: 0 }
  const headers = readPart(raw, found, depth)
  const date = Date.parse((headers.get('date') ?? '').slice(0, 100).replace(/\([^)]*\)/g, ''))
  return {
    headers,
    subject: decodeWords(headers.get('subject') ?? ''),
    from: readAddresses(headers.get('from')),
    to: readAddresses(headers.get('to')),
    cc: readAddresses(headers.get('cc')),
    replyTo: readAddresses(headers.get('reply-to')),
    date: Number.isNaN(date) ? undefined : date,
    messageId: headers.get('message-id') ?? '',
    references: headers.get('references') ?? headers.get('in-reply-to') ?? '',
    text: found.text.replace(/\r\n/g, '\n').trim(),
    html: found.html,
    attachments: found.attachments,
  }
}

/** What the mail says. Some mails have only a line such as "unsubscribe here" in plain text, and everything else in HTML. */
export function readableText({ text, html }: Pick<ParsedMail, 'text' | 'html'>): string {
  if (html === '') return text
  const rich = extractReadableHtml(html).text
  if (text === '') return rich
  return rich.length > 3 * text.length + 200 ? `${rich}${rich.includes(text) ? '' : `\n\n${text}`}` : text
}

export interface NewMail {
  readonly from: MailAddress
  readonly to: readonly MailAddress[]
  readonly cc?: readonly MailAddress[]
  readonly bcc?: readonly MailAddress[]
  readonly subject: string
  readonly text: string
  /** The message that this one answers. */
  readonly inReplyTo?: string
  readonly references?: string
  readonly attachments?: readonly { readonly filename: string, readonly mimeType: string, readonly content: Buffer }[]
}

/** One line, whatever was put in. A line break in a header would let text add headers of its own. */
const oneLine = (value: string): string => value.replace(/[\r\n\0]+/g, ' ').trim()

function encodeHeader(value: string): string {
  const clean = oneLine(value)
  if (/^[\x20-\x7e]*$/.test(clean)) return clean
  const words: string[] = []
  let word = ''
  for (const char of clean) {
    if (Buffer.byteLength(word + char) > 42) { words.push(word); word = '' }
    word += char
  }
  words.push(word)
  return words.map(item => `=?UTF-8?B?${Buffer.from(item).toString('base64')}?=`).join('\r\n ')
}

const encodeAddress = ({ name, address }: MailAddress): string => {
  const clean = oneLine(name)
  if (clean === '') return address
  return `${/^[\x20-\x7e]*$/.test(clean) ? `"${clean.replace(/(["\\])/g, '\\$1')}"` : encodeHeader(clean)} <${address}>`
}

const lines = (data: Buffer): string => data.toString('base64').replace(/(.{76})/g, '$1\r\n').trimEnd()

/** Read the recipients that somebody wrote. Everything that isn't surely an address is an error. */
export function parseRecipients(value: unknown): MailAddress[] {
  const text = Array.isArray(value) ? value.join(', ') : typeof value === 'string' ? value : ''
  if (text.length > MAX_HEADER) throw new Error('That are too many addresses.')
  return splitAddresses(text, true).map(({ words, angled, isOdd }) => {
    const found = { name: angled === undefined ? '' : nameOf(words), address: angled ?? words }
    if (isOdd || !/^[^\s@<>()[\],;:\\"]+@[^\s@<>()[\],;:\\"]+\.[^\s@<>()[\],;:\\"]+$/.test(found.address)) throw new Error(`"${(angled === undefined ? words : `${words} <${angled}>`).trim().slice(0, 100)}" is no mail address.`)
    return found
  })
}

/** Write a message. Hidden recipients (Bcc) are left out of it on purpose. */
export function buildMail(mail: NewMail, now: Date = new Date()): { readonly raw: Buffer, readonly messageId: string } {
  const messageId = `<${randomUUID()}@${mail.from.address.split('@')[1] ?? 'localhost'}>`
  const text = lines(Buffer.from(mail.text.replace(/\r?\n/g, '\r\n')))
  const textPart = ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', text]
  const files = mail.attachments ?? []
  const boundary = `nyx-${randomUUID()}`
  const content = files.length === 0 ? textPart : [
    `Content-Type: multipart/mixed; boundary="${boundary}"`, '',
    `--${boundary}`, ...textPart,
    ...files.flatMap(file => [
      `--${boundary}`,
      `Content-Type: ${/^[\w.+-]+\/[\w.+-]+$/.test(file.mimeType) ? file.mimeType : 'application/octet-stream'}`,
      `Content-Disposition: attachment; filename*=utf-8''${encodeURIComponent(oneLine(file.filename)).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`)}`,
      'Content-Transfer-Encoding: base64', '', lines(file.content),
    ]),
    `--${boundary}--`,
  ]
  const headers = [
    `From: ${encodeAddress(mail.from)}`,
    `To: ${mail.to.map(encodeAddress).join(',\r\n ')}`,
    ...(mail.cc === undefined || mail.cc.length === 0 ? [] : [`Cc: ${mail.cc.map(encodeAddress).join(',\r\n ')}`]),
    `Subject: ${encodeHeader(mail.subject)}`,
    `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${messageId}`,
    ...(mail.inReplyTo ? [`In-Reply-To: ${oneLine(mail.inReplyTo)}`] : []),
    ...(mail.references || mail.inReplyTo ? [`References: ${oneLine(`${mail.references ?? ''} ${mail.inReplyTo ?? ''}`).replace(/\s+/g, '\r\n ')}`] : []),
    'MIME-Version: 1.0',
  ]
  return { raw: Buffer.from([...headers, ...content, ''].join('\r\n')), messageId }
}

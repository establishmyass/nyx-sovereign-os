/**
 * Reading and writing mail messages (RFC 5322, MIME). No network here.
 * @module @nyx-os/forge/accounts/mime
 */

import { randomUUID } from 'node:crypto'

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
  const joined = text.replace(/[ \t]+(?=\r?\n|$)/g, '').replace(/=\r?\n/g, '')
  const bytes: number[] = []
  for (let i = 0; i < joined.length; i += 1) {
    const hex = joined.slice(i + 1, i + 3)
    if (joined[i] === '=' && /^[0-9a-f]{2}$/i.test(hex)) {
      bytes.push(Number.parseInt(hex, 16))
      i += 2
    } else {
      bytes.push(joined.charCodeAt(i) & 0xff)
    }
  }
  return Buffer.from(bytes)
}

/** `=?utf-8?Q?Gr=C3=BC=C3=9Fe?=` as people read it. */
export function decodeWords(value: string): string {
  return value
    .replace(/(\?=)\s+(?==\?)/g, '$1')
    .replace(/=\?([^?*]+)(?:\*[^?]*)?\?([bq])\?([^?]*)\?=/gi, (_whole, charset: string, kind: string, data: string) =>
      decodeCharset(kind.toLowerCase() === 'b' ? Buffer.from(data, 'base64') : decodeQuotedPrintable(data.replaceAll('_', ' ')), charset))
}

function readHeaders(block: string): Map<string, string> {
  const headers = new Map<string, string>()
  for (const line of block.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    // The first one counts. A second "From" is a trick.
    if (!headers.has(name)) headers.set(name, line.slice(colon + 1).trim())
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

export function readAddresses(value: string | undefined): MailAddress[] {
  if (value === undefined) return []
  const parts = value.match(/(?:"(?:[^"\\]|\\.)*"|\([^)]*\)|<[^>]*>|[^,;"(<])+/g) ?? []
  return parts.flatMap((part) => {
    // A group name, such as "Friends: a@example.com, b@example.com;".
    const clean = part.replace(/^\s*[^"<>@:]*:/, '').trim()
    const angled = /^(.*?)<([^>]*)>/s.exec(clean)
    const address = (angled?.[2] ?? clean.replace(/\([^)]*\)/g, '')).trim()
    if (!address.includes('@')) return []
    const name = decodeWords((angled?.[1] ?? '').trim().replace(/^"(.*)"$/s, '$1').replace(/\\(.)/g, '$1')).trim()
    return [{ name, address }]
  })
}

export const showAddress = ({ name, address }: MailAddress): string => name === '' || name === address ? address : `${name} <${address}>`

interface Found {
  text: string
  html: string
  readonly attachments: MailAttachment[]
}

function readPart(raw: Buffer, found: Found, depth: number): ReadonlyMap<string, string> {
  const source = raw.toString('latin1')
  const end = /\r?\n\r?\n/.exec(source)
  const isBare = /^\r?\n/.test(source)
  const headers = readHeaders(isBare ? '' : source.slice(0, end?.index ?? source.length))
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
  if (main === 'message/rfc822' && filename === undefined) {
    const inner = parseMail(bytes)
    found.text += `\n\n--- Forwarded mail from ${inner.from.map(showAddress).join(', ')}: ${inner.subject} ---\n${inner.text || inner.html.replace(/<[^>]+>/g, ' ')}`
    found.attachments.push(...inner.attachments)
    return headers
  }
  found.attachments.push({ filename: (filename ?? (main === 'text/calendar' ? 'invitation.ics' : 'file')).replace(/[\\/\0]/g, '_').slice(0, 200), mimeType: main, size: bytes.length, content: Buffer.from(bytes) })
  return headers
}

/** Read a whole message, or the first part of one. */
export function parseMail(raw: Buffer): ParsedMail {
  const found: Found = { text: '', html: '', attachments: [] }
  const headers = readPart(raw, found, 0)
  const date = Date.parse((headers.get('date') ?? '').replace(/\([^)]*\)/g, ''))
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
  const parts = text.split(/[,;](?=(?:[^"]*"[^"]*")*[^"]*$)/).map(part => part.trim()).filter(part => part !== '')
  return parts.map((part) => {
    const [found] = readAddresses(part)
    if (found === undefined || (part !== found.address && !part.endsWith(`<${found.address}>`)) || !/^[^\s@<>()[\],;:\\"]+@[^\s@<>()[\],;:\\"]+\.[^\s@<>()[\],;:\\"]+$/.test(found.address)) throw new Error(`"${part.slice(0, 100)}" is no mail address.`)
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

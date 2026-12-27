/**
 * Zero-dependency structured document text extractor for `.pdf`, `.docx`, `.xlsx`,
 * `.pptx`, and UTF-8 text/markdown/csv/json files using pure `node:zlib` & `Buffer`.
 * @module @nyx-os/workspace/doc-extract
 */

import { inflateRawSync, inflateSync } from 'node:zlib'

export interface ExtractedDocument {
  readonly kind: 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'text'
  readonly text: string
  readonly sections: number
}

const MAX_ZIP_ENTRIES = 64
const MAX_ENTRY_BYTES = 16 * 1024 * 1024
const MAX_TOTAL_BYTES = 32 * 1024 * 1024
/** No reader takes more than a small part of this. */
const MOST_TEXT = 5_000_000
/** So many pieces of a PDF are tried. A thousand pages have fewer. */
const MOST_STREAMS = 20_000

function decodeXmlEntities(input: string): string {
  return input
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&#39;', "'")
    .replaceAll('&nbsp;', ' ')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replaceAll('&amp;', '&')
}

/** Read stored (method 0) and deflate (method 8) entries from a ZIP buffer with bomb bounds. */
export function readZipEntries(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>()
  if (buf.length < 22) return entries

  // Find End of Central Directory (0x06054b50) within last 65557 bytes
  const minOffset = Math.max(0, buf.length - 65_557)
  let eocd = -1
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return entries

  const totalEntries = Math.min(buf.readUInt16LE(eocd + 10), MAX_ZIP_ENTRIES)
  let cdOffset = buf.readUInt32LE(eocd + 16)
  let totalUncompressed = 0

  for (let i = 0; i < totalEntries && cdOffset + 46 <= buf.length; i += 1) {
    if (buf.readUInt32LE(cdOffset) !== 0x02014b50) break
    const method = buf.readUInt16LE(cdOffset + 10)
    const compSize = buf.readUInt32LE(cdOffset + 20)
    const uncompSize = buf.readUInt32LE(cdOffset + 24)
    const nameLen = buf.readUInt16LE(cdOffset + 28)
    const extraLen = buf.readUInt16LE(cdOffset + 30)
    const commentLen = buf.readUInt16LE(cdOffset + 32)
    const localOffset = buf.readUInt32LE(cdOffset + 42)
    const name = buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8')
    cdOffset += 46 + nameLen + extraLen + commentLen

    if (name.endsWith('/') || uncompSize > MAX_ENTRY_BYTES || totalUncompressed + uncompSize > MAX_TOTAL_BYTES) {
      continue
    }
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue
    const lNameLen = buf.readUInt16LE(localOffset + 26)
    const lExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > buf.length) continue
    const compressed = buf.subarray(dataStart, dataEnd)

    try {
      let raw: Buffer | undefined
      if (method === 0) raw = Buffer.from(compressed)
      else if (method === 8) raw = inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES })
      if (raw !== undefined) {
        totalUncompressed += raw.length
        if (totalUncompressed <= MAX_TOTAL_BYTES) {
          entries.set(name, raw)
        }
      }
    } catch {
      // Skip malformed entry safely.
    }
  }
  return entries
}

/**
 * What stands in each element of this name, one after the other. This and all that follows only goes forward: a file of
 * a few kilobytes can unpack to megabytes of signs that never end, and a search that starts over at each of them would
 * stand still for hours, and Nyx with it.
 */
function* inside(xml: string, name: string): Generator<{ readonly attributes: string, readonly text: string }> {
  const begin = new RegExp(`<${name}(?=[\\s/>])`, 'gi')
  const end = new RegExp(`</${name}\\s*>`, 'gi')
  for (let found = begin.exec(xml); found !== null; found = begin.exec(xml)) {
    const from = found.index + found[0].length
    const close = xml.indexOf('>', from)
    if (close === -1) return
    begin.lastIndex = close + 1
    // An empty cell of a table still has its place.
    if (xml[close - 1] === '/') { yield { attributes: xml.slice(from, close - 1), text: '' }; continue }
    end.lastIndex = close + 1
    const last = end.exec(xml)
    if (last === null) return
    yield { attributes: xml.slice(from, close), text: xml.slice(close + 1, last.index) }
    begin.lastIndex = end.lastIndex
  }
}

const textIn = (xml: string, name: string): string => [...inside(xml, name)].map(({ text }) => decodeXmlEntities(text)).join('')

/** What a tag of Word means for the text around it. */
const WORD_BREAKS: Readonly<Record<string, string>> = { 'w:tab/': '\t', 'w:br/': '\n', '/w:tc': '\t', '/w:tr': '\n', '/w:p': '\n' }

function extractDocx(entries: Map<string, Buffer>): ExtractedDocument {
  const xml = entries.get('word/document.xml')?.toString('utf8') ?? ''
  const parts: string[] = []
  let at = 0
  for (let open = xml.indexOf('<'); open !== -1; open = xml.indexOf('<', at)) {
    const close = xml.indexOf('>', open)
    if (close === -1) break
    parts.push(xml.slice(at, open))
    const name = /^\/?[\w:]{1,40}/.exec(xml.slice(open + 1, open + 42))?.[0].toLowerCase() ?? ''
    parts.push(WORD_BREAKS[xml[close - 1] === '/' ? `${name}/` : name] ?? '')
    at = close + 1
  }
  parts.push(xml.slice(at))
  const text = decodeXmlEntities(parts.join(''))
    .split('\n')
    .map(line => line.replace(/\t+/g, ' | ').replace(/[ \t]{2,}/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
  return { kind: 'docx', text, sections: text ? text.split('\n').length : 0 }
}

function extractXlsx(entries: Map<string, Buffer>): ExtractedDocument {
  const sharedStrings = [...inside(entries.get('xl/sharedStrings.xml')?.toString('utf8') ?? '', 'si')].map(({ text }) => textIn(text, 't'))
  const sheetNames = [...entries.keys()]
    .filter(name => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const outSections: string[] = []
  // A long text that stands once in the file can be in every cell.
  let room = MOST_TEXT
  for (const sheetName of sheetNames) {
    const rows: string[] = []
    for (const { text: row } of inside(entries.get(sheetName)?.toString('utf8') ?? '', 'row')) {
      const cells: string[] = []
      for (const { attributes, text: body } of inside(row, 'c')) {
        const type = /\bt=["']([^"']+)["']/.exec(attributes)?.[1] ?? ''
        const value = type === 'inlineStr' ? textIn(body, 't') : [...inside(body, 'v')][0]?.text ?? ''
        const cell = type === 's' ? sharedStrings[/^\d+$/.test(value) ? Number(value) : -1] ?? '' : type === 'inlineStr' ? value : decodeXmlEntities(value)
        room -= cell.length
        if (room < 0) break
        cells.push(cell)
      }
      if (cells.some(c => c.trim().length > 0)) {
        rows.push(`| ${cells.map(c => c.replace(/\r?\n/g, ' ').trim()).join(' | ')} |`)
      }
      if (room < 0) break
    }
    if (rows.length > 0) {
      outSections.push(`### ${sheetName.replace('xl/worksheets/', '').replace('.xml', '')}\n${rows.join('\n')}`)
    }
  }
  return { kind: 'xlsx', text: outSections.join('\n\n'), sections: outSections.length }
}

function extractPptx(entries: Map<string, Buffer>): ExtractedDocument {
  const slideNames = [...entries.keys()]
    .filter(name => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const slides: string[] = []
  for (const name of slideNames) {
    const paras = [...inside(entries.get(name)?.toString('utf8') ?? '', 'a:p')].map(({ text }) => textIn(text, 'a:t').trim()).filter(Boolean)
    if (paras.length > 0) {
      const num = /\d+/.exec(name)?.[0] ?? String(slides.length + 1)
      slides.push(`### Slide ${num}\n${paras.join('\n')}`)
    }
  }
  return { kind: 'pptx', text: slides.join('\n\n'), sections: slides.length }
}

function decodePdfLiteralString(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? ''
    if (ch !== '\\') {
      out += ch
      continue
    }
    i += 1
    const next = raw[i] ?? ''
    if (next === 'n') out += '\n'
    else if (next === 'r') out += '\r'
    else if (next === 't') out += '\t'
    else if (next === 'b') out += '\b'
    else if (next === 'f') out += '\f'
    else if (next === '(' || next === ')' || next === '\\') out += next
    else if (/[0-7]/.test(next)) {
      const oct = raw.slice(i, i + 3).match(/^[0-7]{1,3}/)?.[0] ?? next
      out += String.fromCharCode(Number.parseInt(oct, 8))
      i += oct.length - 1
    } else {
      out += next
    }
  }
  return out
}

function decodePdfHexString(hexRaw: string): string {
  const hex = hexRaw.replace(/\s+/g, '')
  const padded = hex.length % 2 === 1 ? `${hex}0` : hex
  const bytes = Buffer.from(padded, 'hex')
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = ''
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode(bytes.readUInt16BE(i))
    }
    return out
  }
  return bytes.toString('latin1')
}

/** Where a text in brackets ends. It may hold others, and a sign behind a backslash counts for nothing. */
function endOfLiteral(text: string, from: number): number {
  let depth = 0
  for (let i = from; i < text.length; i += 1) {
    const char = text[i]
    if (char === '\\') i += 1
    else if (char === '(') depth += 1
    else if (char === ')' && (depth -= 1) === 0) return i
  }
  return -1
}

/** The texts that one block shows: `(…) Tj`, `<…> Tj` and `[(…) -20 (…)] TJ`. */
function shownIn(block: string): string {
  const parts: string[] = []
  let texts: string[] = []
  let isList = false
  const sign = /[(<[\]]|[A-Za-z'"*]+/g
  for (let found = sign.exec(block); found !== null; found = sign.exec(block)) {
    const at = found.index
    const [word] = found
    if (word === '(' || word === '<') {
      const end = word === '(' ? endOfLiteral(block, at) : block.indexOf('>', at)
      if (end === -1) break
      const inner = block.slice(at + 1, end)
      if (word === '(') texts.push(decodePdfLiteralString(inner))
      else if (/^[0-9a-fA-F\s]+$/.test(inner)) texts.push(decodePdfHexString(inner))
      sign.lastIndex = end + 1
    } else if (word === '[') {
      texts = []
      isList = true
    } else if (word !== ']') {
      if (word === 'TJ' && isList && texts.length > 0) parts.push(texts.join(''))
      else if ((word === 'Tj' || word === '\'' || word === '"') && texts.length > 0) parts.push(texts.at(-1) ?? '')
      texts = []
      isList = false
    }
  }
  return parts.join(' ').replace(/[ \t]{2,}/g, ' ').trim()
}

function parsePdfTextOperators(streamText: string): string[] {
  const chunks: string[] = []
  const [begin, end] = [/\bBT\b/g, /\bET\b/g]
  while (begin.exec(streamText) !== null) {
    end.lastIndex = begin.lastIndex
    const last = end.exec(streamText)
    if (last === null) break
    const joined = shownIn(streamText.slice(begin.lastIndex, last.index))
    if (joined.length > 0) chunks.push(joined)
    begin.lastIndex = end.lastIndex
  }
  return chunks
}

function extractPdf(buf: Buffer): ExtractedDocument {
  const raw = buf.toString('latin1')
  const sections: string[] = []
  let cursor = 0
  let streams = 0
  // Each of a thousand small pieces can unpack to megabytes.
  let room = MAX_TOTAL_BYTES
  while (cursor < raw.length && sections.length < 400 && streams < MOST_STREAMS && room > 0) {
    const startIdx = raw.indexOf('stream', cursor)
    if (startIdx < 0) break
    let dataStart = startIdx + 6
    if (raw[dataStart] === '\r' && raw[dataStart + 1] === '\n') dataStart += 2
    else if (raw[dataStart] === '\n' || raw[dataStart] === '\r') dataStart += 1
    else {
      cursor = dataStart
      continue
    }
    const endIdx = raw.indexOf('endstream', dataStart)
    if (endIdx < 0) break
    let dataEnd = endIdx
    while (dataEnd > dataStart && (raw[dataEnd - 1] === '\n' || raw[dataEnd - 1] === '\r')) dataEnd -= 1
    const slice = buf.subarray(dataStart, dataEnd)
    cursor = endIdx + 9
    streams += 1

    let decoded: string | undefined
    try {
      decoded = inflateSync(slice, { maxOutputLength: 4 * 1024 * 1024 }).toString('latin1')
    } catch {
      const candidate = slice.toString('latin1')
      if (candidate.includes('BT') && candidate.includes('ET')) decoded = candidate
    }
    room -= decoded?.length ?? 0
    if (decoded !== undefined && decoded.includes('BT')) {
      const extracted = parsePdfTextOperators(decoded)
      if (extracted.length > 0) sections.push(extracted.join('\n'))
    }
  }
  return { kind: 'pdf', text: sections.join('\n\n'), sections: sections.length }
}

/** Return true when filename/MIME or file magic bytes indicate a binary PDF or Office ZIP document. */
export function isBinaryDocument(nameOrMime: string, head?: Buffer): boolean {
  const lower = nameOrMime.toLowerCase()
  if (/\.(pdf|docx|xlsx|pptx)$/i.test(lower)) return true
  if (
    lower.includes('application/pdf')
    || lower.includes('wordprocessingml')
    || lower.includes('spreadsheetml')
    || lower.includes('presentationml')
  ) {
    return true
  }
  if (head !== undefined && head.length >= 4) {
    if (head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) return true // %PDF
    if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return true // PK..
  }
  return false
}

/** Extract clean structured text/tables from PDF, DOCX, XLSX, PPTX, or UTF-8 text buffers. */
export function extractDocumentText(buf: Buffer, filenameOrMime: string): ExtractedDocument {
  const lower = filenameOrMime.toLowerCase()
  const isPdfMagic = buf.length >= 4 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46
  if (lower.endsWith('.pdf') || lower.includes('application/pdf') || isPdfMagic) {
    return extractPdf(buf)
  }
  const isZipMagic = buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04
  if (isZipMagic || /\.(docx|xlsx|pptx)$/i.test(lower) || lower.includes('openxmlformats-officedocument')) {
    const entries = readZipEntries(buf)
    if (lower.endsWith('.docx') || lower.includes('wordprocessingml') || entries.has('word/document.xml')) {
      return extractDocx(entries)
    }
    if (lower.endsWith('.xlsx') || lower.includes('spreadsheetml') || entries.has('xl/workbook.xml')) {
      return extractXlsx(entries)
    }
    if (lower.endsWith('.pptx') || lower.includes('presentationml') || entries.has('ppt/presentation.xml')) {
      return extractPptx(entries)
    }
  }
  const text = buf.toString('utf8')
  return { kind: 'text', text, sections: text ? text.split(/\r?\n\r?\n/).length : 0 }
}

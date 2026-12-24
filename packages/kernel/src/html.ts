/**
 * Turn HTML into text that is good to read, without its frame and scripts.
 * @module @nyx-os/kernel/html
 */

const NAMED: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»',
  copy: '©', reg: '®', trade: '™', deg: '°', euro: '€', pound: '£', yen: '¥', cent: '¢', middot: '·', bull: '•', times: '×', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü',
  szlig: 'ß', eacute: 'é', egrave: 'è', ecirc: 'ê', agrave: 'à', aacute: 'á', acirc: 'â', ccedil: 'ç', ntilde: 'ñ', oacute: 'ó', iacute: 'í', uacute: 'ú', shy: '', zwnj: '', zwj: '',
}

export function decodeEntities(input: string): string {
  return input.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,8}));/gi, (whole, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name !== undefined) return NAMED[name] ?? whole
    const code = hex === undefined ? Number(dec) : Number.parseInt(hex, 16)
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : ''
  })
}

interface Token {
  /** The name of a tag, or an empty string for text. */
  readonly tag: string
  readonly isEnd: boolean
  /** The text, or what stands in the tag behind its name. */
  readonly value: string
}

/** Longer pages are cut. */
const MAX_HTML = 4_000_000
/** What stands inside isn't HTML, so a "<" there means nothing. */
const RAW = new Set(['script', 'style', 'textarea', 'title'])
/** Parts that nobody reads for what a page says. */
const SKIPPED = new Set(['script', 'style', 'noscript', 'svg', 'template', 'iframe', 'nav', 'footer', 'aside', 'select', 'textarea', 'head'])
const NEW_LINE = new Set(['p', 'div', 'tr', 'section', 'article', 'header', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'table', 'dd', 'dt', 'blockquote', 'pre'])

/** Cut HTML into tags and text. It goes from the start to the end once, so that no page can keep her busy for minutes. */
function readTokens(source: string): Token[] {
  const html = source.slice(0, MAX_HTML)
  // Only these letters, because others can get longer that way.
  const low = html.replace(/[A-Z]+/g, letters => letters.toLowerCase())
  const tokens: Token[] = []
  const add = (value: string): void => { if (value !== '') tokens.push({ tag: '', isEnd: false, value }) }
  const endless = new Set<string>()
  // Where the next ">" and "-->" are. Looking for them again only behind the last place keeps this quick.
  const nextOf = { '>': 0, '-->': 0 }
  const find = (sign: '>' | '-->', from: number): number => {
    if (nextOf[sign] !== -1 && nextOf[sign] < from) nextOf[sign] = html.indexOf(sign, from)
    return nextOf[sign]
  }
  let at = 0
  for (;;) {
    const open = html.indexOf('<', at)
    if (open === -1) { add(html.slice(at)); return tokens }
    const isComment = html.startsWith('<!--', open)
    let close = find(isComment ? '-->' : '>', open + (isComment ? 4 : 1))
    // Without an end, the rest is no tag but text, as in "a < b".
    if (close === -1) { add(html.slice(at, isComment ? open : undefined)); return tokens }
    const name = isComment ? null : /^<(\/?)([a-z][a-z0-9:-]{0,30})/i.exec(html.slice(open, open + 40))
    if (name === null && !/^<[!?/]/.test(html.slice(open, open + 2))) { add(html.slice(at, open + 1)); at = open + 1; continue }
    if (name !== null) close = endOfTag(html, open, close)
    add(html.slice(at, open))
    at = close + (isComment ? 3 : 1)
    if (name === null) continue
    const tag = (name[2] ?? '').toLowerCase()
    tokens.push({ tag, isEnd: name[1] === '/', value: html.slice(open + name[0].length, Math.min(close, open + 8000)) })
    if (name[1] === '/' || !RAW.has(tag) || endless.has(tag)) continue
    const end = low.indexOf(`</${tag}`, at)
    if (end === -1) { endless.add(tag); continue }
    add(html.slice(at, end))
    at = end
  }
}

/** A ">" can also stand inside a value, as in `alt="a > b"`. The search goes only a little further, so that a forgotten quote takes no whole page along. */
function endOfTag(html: string, open: number, close: number): number {
  for (let tries = 0; tries < 5; tries += 1) {
    let quote = ''
    const tag = html.slice(open, Math.min(close, open + 8000))
    for (let i = 0; i < tag.length; i += 1) {
      const char = tag[i]
      if (quote !== '') { if (char === quote) quote = '' }
      else if ((char === '"' || char === '\'') && /=\s{0,3}$/.test(tag.slice(Math.max(0, i - 4), i))) quote = char
    }
    if (quote === '') return close
    const window = html.slice(close + 1, close + 2000)
    const end = window.indexOf(quote)
    const next = end === -1 ? -1 : window.indexOf('>', end)
    if (next === -1) return close
    close += 1 + next
  }
  return close
}

const attribute = (tag: Token, name: string): string | undefined => {
  for (const match of tag.value.matchAll(/([^\s"'>/=]+)(?:\s{0,9}=\s{0,9}(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    if (match[1]?.toLowerCase() === name) return decodeEntities(match[2] ?? match[3] ?? match[4] ?? '')
  }
  return undefined
}
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** The words of a small piece of HTML, in one line. */
export const plainText = (html: string): string => oneLine(decodeEntities(readTokens(html).map(token => token.tag === '' ? token.value : ' ').join('')))

/** Extract clean readable text and title from raw HTML, stripping script/style/svg noise. */
export function extractReadableHtml(html: string, baseUrl?: string): { title: string; text: string } {
  const tokens = readTokens(html)
  const lastEnd = new Map<string, number>()
  for (const [i, token] of tokens.entries()) if (token.isEnd) lastEnd.set(token.tag, i)

  const out: string[] = []
  const parts: { readonly from: number, readonly to: number }[] = []
  const openParts: { readonly tag: string, readonly from: number }[] = []
  let title: string | undefined
  let skipped = ''
  let depth = 0
  let link: { readonly target: string | undefined, readonly from: number } | undefined
  const endLink = (): void => {
    if (link === undefined) return
    const label = oneLine(out.splice(link.from).join('').replace(/\n(?:## |- )/g, ' '))
    out.push(link.target === undefined ? ` ${label} ` : label === '' ? '' : ` ${label} (${link.target}) `)
    link = undefined
  }
  for (const [i, token] of tokens.entries()) {
    const { tag, isEnd, value } = token
    if (tag === 'title' && !isEnd && title === undefined && skipped !== 'svg') title = oneLine(decodeEntities(tokens[i + 1]?.tag === '' ? tokens[i + 1]?.value ?? '' : ''))
    if (skipped !== '') {
      if (tag === skipped) depth += isEnd ? -1 : 1
      // Without a last end it would swallow the whole page.
      if (depth === 0 || i >= (lastEnd.get(skipped) ?? 0)) skipped = ''
      continue
    }
    if (tag === '') { out.push(value); continue }
    if (!isEnd && SKIPPED.has(tag) && !value.endsWith('/') && (lastEnd.get(tag) ?? 0) > i) {
      out.push(' ')
      skipped = tag
      depth = 1
      continue
    }
    if (tag === 'a') {
      endLink()
      const href = isEnd ? undefined : attribute(token, 'href')
      if (href !== undefined) link = { target: resolveLink(href, baseUrl), from: out.length }
      continue
    }
    if (tag === 'main' || tag === 'article') {
      endLink()
      if (!isEnd) openParts.push({ tag, from: out.length })
      else if (openParts.at(-1)?.tag === tag) parts.push({ from: openParts.pop()?.from ?? 0, to: out.length })
    }
    if (tag === 'img') { const alt = attribute(token, 'alt'); if (alt) out.push(` [Picture: ${alt}] `) }
    else if (!isEnd && /^h[1-6]$/.test(tag)) out.push('\n## ')
    else if (!isEnd && tag === 'li') out.push('\n- ')
    else if (isEnd && (tag === 'td' || tag === 'th')) out.push(' | ')
    else if (tag === 'br' || tag === 'hr' || (isEnd && NEW_LINE.has(tag))) out.push('\n')
    else out.push(' ')
  }
  endLink()

  // The part that holds what the page is about, if the page says so itself and it isn't just a frame.
  const before = [0]
  for (const piece of out) before.push((before.at(-1) ?? 0) + piece.length)
  const size = ({ from, to }: { readonly from: number, readonly to: number }): number => (before[to] ?? 0) - (before[from] ?? 0)
  const longest = parts.reduce((best, part) => size(part) > size(best) ? part : best, { from: 0, to: 0 })
  const main = out.slice(longest.from, longest.to).join('')
  const text = decodeEntities(oneLine(main).length > 600 ? main : out.join(''))
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/(?:\n(?:-|##|\|)? ?)+(?=\n)/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { title: title ?? '', text }
}

function resolveLink(href: string, baseUrl: string | undefined): string | undefined {
  if (href === '' || href.startsWith('#')) return undefined
  try {
    const url = new URL(href, baseUrl)
    return /^https?:$/.test(url.protocol) ? url.href : undefined
  } catch {
    return undefined
  }
}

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

/** The words of a small piece of HTML, in one line. */
export const plainText = (html: string): string => decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()

/** The part of a page that holds what it is about, if the page says so itself and it isn't just a frame. */
function mainPart(html: string): string {
  const parts = [...html.matchAll(/<(main|article)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map(match => match[2] ?? '')
  const longest = parts.reduce((best, part) => part.length > best.length ? part : best, '')
  return plainText(longest).length > 600 ? longest : html
}

/** Extract clean readable text and title from raw HTML, stripping script/style/svg noise. */
export function extractReadableHtml(html: string, baseUrl?: string): { title: string; text: string } {
  const title = plainText(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '')
  const clean = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|head)\b[\s\S]*?<\/\1>/gi, ' ')
  const body = mainPart(clean)
    .replace(/<(nav|footer|aside|form)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<a\b[^>]*?href=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (_whole, one: string | undefined, two: string | undefined, inner: string) => {
      const label = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      const target = resolveLink(decodeEntities(one ?? two ?? ''), baseUrl)
      if (target === undefined) return ` ${label} `
      return label.length > 0 ? ` ${label} (${target}) ` : ''
    })
    .replace(/<img\b[^>]*?alt=(?:"([^"]+)"|'([^']+)')[^>]*>/gi, (_whole, one: string | undefined, two: string | undefined) => ` [Picture: ${one ?? two ?? ''}] `)
    .replace(/<h[1-6][^>]*>/gi, '\n## ')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|section|article|header|h[1-6]|li|ul|ol|table|dd|dt|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  const text = decodeEntities(body)
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/(?:\n(?:-|##|\|)? *)+(?=\n)/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { title, text }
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

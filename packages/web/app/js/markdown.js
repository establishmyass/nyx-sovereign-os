/** Turns Nyx's Markdown into page elements. It never creates HTML from text, so an answer can't run code. */

import { h, icon, parseUrl, toast } from './dom.js'

/** Where the ids of her sources lead, while one text is turned into elements. @type {ReadonlyMap<string, string>} */
let known = new Map()

/** @param {string} source @param {ReadonlyMap<string, string>} [sources] Addresses of ids such as [s1] that have none behind them yet. @returns {HTMLElement} */
export function markdown(source, sources = new Map()) {
  known = sources
  return h('div.md', { dir: 'auto' }, blocks(source.replace(/\r\n?/g, '\n').split('\n')))
}

const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const MAX_DEPTH = 16

/** @param {string[]} lines @param {number} [depth] @returns {Node[]} */
function blocks(lines, depth = 0) {
  /** @type {Node[]} */
  const out = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    if (line.trim() === '') { i += 1; continue }

    const fence = FENCE.exec(line)
    if (fence) {
      const mark = fence[1] ?? '```'
      const body = []
      i += 1
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith(mark)) { body.push(lines[i]); i += 1 }
      i += 1
      out.push(codeBlock(body.join('\n'), fence[2] ?? ''))
      continue
    }

    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line)
    if (heading) {
      out.push(h((heading[1] ?? '#').length <= 2 ? 'h3' : 'h4', {}, inline(heading[2] ?? '')))
      i += 1
      continue
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push(h('hr')); i += 1; continue }

    if (/^\s*>/.test(line)) {
      const body = []
      while (i < lines.length && /^\s*>/.test(lines[i] ?? '')) { body.push((lines[i] ?? '').replace(/^\s*> ?/, '')); i += 1 }
      if (depth >= MAX_DEPTH) {
        out.push(h('blockquote', {}, h('p', {}, body.join('\n'))))
      } else {
        out.push(h('blockquote', {}, blocks(body, depth + 1)))
      }
      continue
    }

    if (ITEM.test(line)) {
      const [list, next] = readList(lines, i, depth)
      out.push(list)
      i = next
      continue
    }

    if (line.includes('|') && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1] ?? '')) {
      const head = cells(line)
      const rows = []
      i += 2
      while (i < lines.length && (lines[i] ?? '').includes('|')) { rows.push(cells(lines[i] ?? '')); i += 1 }
      out.push(h('div.table', {}, h('table', {},
        h('thead', {}, h('tr', {}, head.map(cell => h('th', {}, inline(cell))))),
        h('tbody', {}, rows.map(row => h('tr', {}, row.map(cell => h('td', {}, inline(cell)))))))))
      continue
    }

    const words = []
    while (i < lines.length && (lines[i] ?? '').trim() !== '' && (words.length === 0 || !startsBlock(lines[i] ?? ''))) { words.push(lines[i]); i += 1 }
    out.push(h('p', {}, words.flatMap((part, index) => [index > 0 ? h('br') : '', inline(part ?? '')])))
  }
  return out
}

/** @param {string} line */
const startsBlock = line => FENCE.test(line) || ITEM.test(line) || /^(#{1,6}\s|\s*>)/.test(line)

/** @param {string} line */
const cells = line => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll('\\|', '|'))

/** @param {string[]} lines @param {number} start @param {number} [depth] @returns {[HTMLElement, number]} */
function readList(lines, start, depth = 0) {
  const first = ITEM.exec(lines[start] ?? '')
  const indent = first?.[1]?.length ?? 0
  const ordered = /\d/.test(first?.[2] ?? '')
  const list = h(ordered ? 'ol' : 'ul', ordered && first?.[2] !== '1.' ? { start: Number.parseInt(first?.[2] ?? '1', 10) } : {})
  let i = start
  while (i < lines.length) {
    const item = ITEM.exec(lines[i] ?? '')
    if (!item || (item[1] ?? '').length !== indent || /\d/.test(item[2] ?? '') !== ordered) break
    const body = [item[3] ?? '']
    i += 1
    // Everything that is indented further belongs to this item.
    while (i < lines.length) {
      const line = lines[i] ?? ''
      const lineIndent = /^\s*/.exec(line)?.[0].length ?? 0
      if (line.trim() === '') {
        const next = lines[i + 1] ?? ''
        if (next.trim() === '' || (/^\s*/.exec(next)?.[0].length ?? 0) <= indent) break
        body.push('')
      } else if (lineIndent > indent) {
        body.push(line.slice(Math.min(lineIndent, indent + 2)))
      } else {
        break
      }
      i += 1
    }
    const [head = '', ...rest] = body
    const nested = rest.length === 0 ? [] : (depth >= MAX_DEPTH ? [h('p', {}, rest.join('\n'))] : blocks(rest, depth + 1))
    list.append(h('li', {}, inline(head.replace(/^\[( |x)\]\s/i, (_, mark) => mark === ' ' ? '☐ ' : '☑ ')), nested))
    if ((lines[i] ?? '').trim() === '' && ITEM.test(lines[i + 1] ?? '')) i += 1
  }
  return [list, i]
}

const INLINE = /(`+)([\s\S]+?)\1|\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|(?<![\w*])\*(?!\s)([^*\n]+?)\*(?!\w)|(?<!\w)_(?!\s)([^_\n]+?)_(?!\w)|~~([\s\S]+?)~~|\[([^\]\n]+)\]\(([^()\s]+(?:\([^()\s]*\)[^()\s]*)?)(?:\s+"[^"]*")?\)|\[(s\d+(?:\s*[,;]\s*s\d+)*)\]|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"*])/g

/** @param {string} text @param {number} [depth] @param {boolean} [allowLinks] @returns {(Node | string)[]} */
function inline(text, depth = 0, allowLinks = true) {
  if (depth >= MAX_DEPTH) return [text]
  /** @type {(Node | string)[]} */
  const out = []
  let last = 0
  for (const match of text.matchAll(INLINE)) {
    out.push(text.slice(last, match.index))
    last = match.index + match[0].length
    const [whole, , code, bold, bold2, italic, italic2, struck, label, target, ids, bare] = match
    if (code !== undefined) out.push(h('code', {}, code.trim() || code))
    else if (bold ?? bold2) out.push(h('strong', {}, inline(bold ?? bold2 ?? '', depth + 1, allowLinks)))
    else if (italic ?? italic2) out.push(h('em', {}, inline(italic ?? italic2 ?? '', depth + 1, allowLinks)))
    else if (struck) out.push(h('s', {}, inline(struck, depth + 1, allowLinks)))
    else if (ids) out.push(...ids.split(/\s*[,;]\s*/).map(id => known.has(id) && allowLinks ? sourceLink(id, known.get(id) ?? '') : `[${id}]`))
    else if (label !== undefined && target !== undefined && allowLinks && /^s\d+$/.test(label) && /^https?:/i.test(target)) out.push(sourceLink(label, target))
    else if (bare) out.push(allowLinks ? link(bare, [bare]) : bare)
    else if (label !== undefined && target !== undefined) out.push(allowLinks ? (link(target, inline(label, depth + 1, false)) ?? whole) : whole)
    else out.push(whole)
  }
  out.push(text.slice(last))
  return out
}

const SAFE_SHARE_TARGET = /^\/share\/[a-zA-Z0-9_-]+(?:\?exp=\d+&sig=[a-zA-Z0-9_-]+)?$/
const SAFE_LIBRARY_TARGET = /^\/library\?open=\w+$/
const SAFE_MAILTO_TARGET = /^mailto:[^\s<>()]+$/i
const CONTROL = /[\p{Cc}\p{Cf}]/u

/** The small number behind a claim, which leads to the page that says it. @param {string} id @param {string} address */
function sourceLink(id, address) {
  const url = parseUrl(address)
  if (url === null || !/^https?:\/\//i.test(address) || url.username || url.password || CONTROL.test(address)) return `[${id}]`
  const site = url.hostname.replace(/^www\./, '')
  return h('a.source', { href: url.href, target: '_blank', rel: 'noopener noreferrer', title: site, 'aria-label': `Source: ${site}` }, id.slice(1))
}

/** Only verified web, mail, share, and library addresses become links. @param {string} target @param {(Node | string)[]} label */
function link(target, label) {
  if (SAFE_LIBRARY_TARGET.test(target) || /^\/settings\?page=way-out&bot=[a-z0-9_-]{0,64}$/.test(target)) return h('a', { href: target, data: { nav: '1' } }, label)
  const isShare = SAFE_SHARE_TARGET.test(target)
  if (CONTROL.test(target)) return h('span', {}, label)
  const isMailto = SAFE_MAILTO_TARGET.test(target) && !/%0[ad]/i.test(target)
  const parsedHttp = /^https?:\/\//i.test(target) ? parseUrl(target) : null
  if (parsedHttp?.username || parsedHttp?.password) return h('span', {}, parsedHttp.hostname)
  const isHttp = parsedHttp !== null && (parsedHttp.protocol === 'http:' || parsedHttp.protocol === 'https:') && parsedHttp.hostname !== ''
  if (!isShare && !isMailto && !isHttp) return h('span', {}, label, ` (${target})`)
  const words = label.map(part => typeof part === 'string' ? part : part.textContent ?? '').join('')
  const host = parsedHttp?.hostname.replace(/^www\./, '') ?? ''
  // Words that look like an address, but of another place, get the real one behind them.
  const isOther = host !== '' && [...words.toLowerCase().matchAll(/(?:[a-z\d-]+\.)+[a-z]{2,}/g)].some(([shown]) => { const name = shown.replace(/^www\./, ''); return host !== name && !host.endsWith(`.${name}`) })
  return h('a', { href: isHttp ? parsedHttp.href : target, target: '_blank', rel: 'noopener noreferrer' }, label, isOther ? ` (${host})` : '')
}

/** @param {string} code @param {string} language */
function codeBlock(code, language) {
  return h('div.code', {},
    h('header', {}, h('span', {}, language || 'text'), h('button.icon', { type: 'button', 'aria-label': 'Copy the code', title: 'Copy', onclick: () => copy(code) }, icon('copy'))),
    h('pre', { tabindex: 0 }, h('code', {}, code)))
}

/** @param {string} text */
export async function copy(text) {
  try {
    await navigator.clipboard.writeText(text)
    toast('Copied')
  } catch {
    toast('Your browser didn\'t allow copying.')
  }
}

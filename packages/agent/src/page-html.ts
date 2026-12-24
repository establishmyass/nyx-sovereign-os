/**
 * Turns what she made into one page that looks right on a phone and on paper, in light and dark.
 * @module @nyx-os/agent/page-html
 */

const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const STYLE = `:root{color-scheme:light dark;--bg:#f4f3f0;--card:#fff;--text:#1a1a1d;--soft:#5f5e65;--line:#dedbd3;--gold:#86590c}
@media(prefers-color-scheme:dark){:root{--bg:#121214;--card:#1d1d20;--text:#f4f3f1;--soft:#a5a4ab;--line:#2e2e32;--gold:#e9bd62}}
*,::before,::after{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0 auto;max-width:860px;padding:28px 20px 60px;background:var(--bg);color:var(--text);font:16px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans",sans-serif;overflow-wrap:break-word}
h1{font-size:1.75em;line-height:1.2;margin:0 0 .6em}h2{font-size:1.3em;margin:1.7em 0 .5em}h3{font-size:1.1em;margin:1.4em 0 .4em}p,ul,ol,blockquote,pre,table{margin:0 0 1em}li{margin:.25em 0}
a{color:var(--gold)}img,svg,video,canvas{max-width:100%;height:auto}hr{border:0;border-top:1px solid var(--line);margin:2em 0}
blockquote{padding-left:16px;border-left:3px solid var(--gold);color:var(--soft)}code{font-size:.92em}pre{overflow:auto;padding:14px;background:var(--card);border:1px solid var(--line);border-radius:16px}
.table{overflow-x:auto;margin:0 0 1em}table{border-collapse:collapse;min-width:100%;margin:0;font-size:.95em}th,td{padding:9px 12px;text-align:left;vertical-align:top;border-bottom:1px solid var(--line)}th{color:var(--soft);font-weight:600}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}.soft{color:var(--soft)}@media print{body{max-width:none;padding:0;background:none}}`

/** Links can't leave the frame by themselves. The app asks the owner first, with the whole address. */
const LINKS = `addEventListener('click',e=>{const a=e.target.closest&&e.target.closest('a[href]');if(!a||parent===self)return;const h=a.getAttribute('href');if(h.startsWith('#'))return;e.preventDefault();parent.postMessage({nyx:'open',url:a.href},'*')})`

/** The rules of the frame let nothing out. This is the one way that not every browser counts as going out. */
const NO_CALLS = 'for(const n of["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel"])try{Object.defineProperty(self,n,{value:undefined})}catch{};'

const scriptOf = (data: unknown): string => `<script>${NO_CALLS}${data === undefined ? '' : `window.nyx=${JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')};`}${LINKS}</script>`

export function wrapPage(title: string, body: string, data?: unknown): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escape(title)}</title><style>${STYLE}</style>${scriptOf(data)}</head><body>${body}</body></html>`
}

/** A page that she wrote. A part of one gets the style, a whole one keeps its own. */
export function finishHtml(title: string, content: string, data?: unknown): string {
  if (!/<html[\s>]|<!doctype/i.test(content)) return wrapPage(title, content, data)
  const extra = `${/<meta[^>]+viewport/i.test(content) ? '' : '<meta name="viewport" content="width=device-width,initial-scale=1">'}${scriptOf(data)}`
  // Before anything of the page itself, wherever its head is. Browsers move it into the head.
  const at = /^\s*<!doctype[^>]*>/i.exec(content)?.[0].length ?? 0
  return content.slice(0, at) + extra + content.slice(at)
}

function inline(source: string): string {
  return source.split(/(`[^`\n]+`)/).map((part, i) => {
    if (i % 2 === 1) return `<code>${escape(part.slice(1, -1))}</code>`
    return escape(part)
      .replace(/!\[([^\]\n]*)\]\((data:image\/[a-z+]+;base64,[\w+/=]+)\)/g, '<img alt="$1" src="$2">')
      .replace(/\[([^\]\n]+)\]\(((?:https?:|mailto:)[^\s)]+)\)/g, '<a href="$2" rel="noopener noreferrer">$1</a>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])[*_](?!\s)([^*_\n]*[^*_\s])[*_](?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')
      .replace(/~~([^~\n]+)~~/g, '<s>$1</s>')
      .replace(/(^|\s)(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g, '$1<a href="$2" rel="noopener noreferrer">$2</a>')
  }).join('')
}

const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const cells = (line: string): string[] => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll('\\|', '|'))

export function markdownToHtml(source: string): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let i = 0
  const at = (index: number): string => lines[index] ?? ''
  while (i < lines.length) {
    const line = at(i)
    if (line.trim() === '') { i += 1; continue }
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence !== undefined) {
      const body: string[] = []
      for (i += 1; i < lines.length && !at(i).trim().startsWith(fence); i += 1) body.push(at(i))
      i += 1
      out.push(`<pre><code>${escape(body.join('\n'))}</code></pre>`)
      continue
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line)
    if (heading !== null) { const level = heading[1]?.length ?? 1; out.push(`<h${level}>${inline(heading[2] ?? '')}</h${level}>`); i += 1; continue }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push('<hr>'); i += 1; continue }
    if (/^\s*>/.test(line)) {
      const body: string[] = []
      for (; i < lines.length && /^\s*>/.test(at(i)); i += 1) body.push(at(i).replace(/^\s*> ?/, ''))
      out.push(`<blockquote>${markdownToHtml(body.join('\n'))}</blockquote>`)
      continue
    }
    const item = ITEM.exec(line)
    if (item !== null) {
      const indent = (item[1] ?? '').length
      const tag = /\d/.test(item[2] ?? '') ? 'ol' : 'ul'
      const items: string[] = []
      while (i < lines.length) {
        const next = ITEM.exec(at(i))
        if (next === null || (next[1] ?? '').length !== indent || (/\d/.test(next[2] ?? '') ? 'ol' : 'ul') !== tag) break
        const inner: string[] = []
        for (i += 1; i < lines.length && at(i).trim() !== '' && (/^\s*/.exec(at(i))?.[0].length ?? 0) > indent; i += 1) inner.push(at(i).slice(Math.min(/^\s*/.exec(at(i))?.[0].length ?? 0, indent + 2)))
        items.push(`<li>${inline((next[3] ?? '').replace(/^\[( |x)\]\s/i, (_all, mark: string) => mark === ' ' ? '☐ ' : '☑ '))}${inner.length === 0 ? '' : markdownToHtml(inner.join('\n'))}</li>`)
        if (at(i).trim() === '' && ITEM.test(at(i + 1))) i += 1
      }
      const first = Number.parseInt(item[2] ?? '1', 10)
      out.push(`<${tag}${tag === 'ol' && first !== 1 ? ` start="${first}"` : ''}>${items.join('')}</${tag}>`)
      continue
    }
    if (line.includes('|') && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(at(i + 1))) {
      const rows: string[][] = []
      for (i += 2; i < lines.length && at(i).includes('|'); i += 1) rows.push(cells(at(i)))
      out.push(tableHtml(cells(line), rows, inline))
      continue
    }
    const words: string[] = []
    do { words.push(at(i)); i += 1 } while (i < lines.length && at(i).trim() !== '' && !/^\s*(?:#{1,6}\s|>|`{3,}|~{3,})/.test(at(i)) && !ITEM.test(at(i)))
    out.push(`<p>${words.map(inline).join('<br>')}</p>`)
  }
  return out.join('\n')
}

const isNumber = (value: string): boolean => /^[-+]?[$€£¥]?\s?[\d.,]+\s?(?:%|[$€£¥₫]|[A-Za-z]{1,4})?$/.test(value)

export function tableHtml(head: readonly string[], rows: readonly (readonly string[])[], show: (cell: string) => string = escape): string {
  const numeric = head.map((_cell, i) => rows.length > 0 && rows.every(row => (row[i] ?? '') === '' || isNumber(row[i] ?? '')) && rows.some(row => (row[i] ?? '') !== ''))
  const line = (tag: string, row: readonly string[]): string => `<tr>${head.map((_cell, i) => `<${tag}${numeric[i] === true ? ' class="n"' : ''}>${show(row[i] ?? '')}</${tag}>`).join('')}</tr>`
  return `<div class="table"><table><thead>${line('th', head)}</thead><tbody>${rows.map(row => line('td', row)).join('')}</tbody></table></div>`
}

export function readCsv(source: string): string[][] {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const first = text.slice(0, text.indexOf('\n') === -1 ? undefined : text.indexOf('\n'))
  const mark = [',', ';', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0] ?? ','
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] ?? ''
    if (quoted) {
      if (char !== '"') cell += char
      else if (text[i + 1] === '"') { cell += '"'; i += 1 } else quoted = false
    } else if (char === '"' && cell === '') quoted = true
    else if (char === mark) { row.push(cell); cell = '' }
    else if (char === '\n') { row.push(cell); rows.push(row); row = []; cell = '' }
    else cell += char
  }
  if (cell !== '' || row.length > 0) { row.push(cell); rows.push(row) }
  return rows.filter(cellsOf => cellsOf.some(value => value !== ''))
}

/** One line of a CSV file. A sign at the start that would make a spreadsheet run something is made harmless. */
export const csvLine = (row: readonly string[]): string => row.map((cell) => {
  const safe = /^[=+\-@\t\r]/.test(cell) && !/^[-+]?[\d.,]+$/.test(cell) ? `'${cell}` : cell
  return /[",\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}).join(',')

export { escape as escapeHtml }

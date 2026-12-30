/**
 * What runs inside a page, in a world of its own that the page's scripts can't reach. Written as text, because it never
 * runs here: these functions know the page and nothing of Nyx.
 * @module @nyx-os/browser/page-scripts
 */

/** Something on a page that she can press or fill. */
export interface Mark {
  /** Stays the same for as long as the thing is on the page, and is never used again in this tab. */
  readonly number: number
  readonly what: string
  readonly name: string
  /** Where it is, from the corner of its own frame. */
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  /** What stands on the button that sends the form around it, and whether the form says that it writes something. */
  readonly sends?: string
  readonly posts?: boolean
  /** Something was filled in there that goes along. */
  readonly isFilled?: boolean
  /** This is that button. */
  readonly isSender?: boolean
  /** A field to look something up. */
  readonly isSearch?: boolean
  /** A field for a whole message, or one that says that it wants one. */
  readonly isMessage?: boolean
  /** No words say what it is. */
  readonly isPicture?: boolean
  /** It only leads to another page. */
  readonly isWay?: boolean
  /** It answers a question about cookies. */
  readonly isCookie?: boolean
  /** One of several to choose from, such as a size. */
  readonly isChoice?: boolean
  /** A password stands in it, whatever kind of field it is now. */
  readonly isSecret?: boolean
}

export interface PageText {
  readonly busy: boolean
  readonly waitingForMain: boolean
  readonly title: string
  readonly url: string
  readonly text: string
  readonly marks: readonly Mark[]
  readonly view: { readonly width: number, readonly height: number, readonly top: number, readonly full: number }
  /** A password that was filled in for her can be read on the page now. */
  readonly showsSecret: boolean
  /** What the whole page says that it all costs, also when that isn't on the screen. */
  readonly sum: string
  /** The first look at this page since it was loaded. */
  readonly isNew: boolean
  /** The next free number. */
  readonly next: number
  readonly keyboard: Keyboard
}

/** Where the keyboard is in a page, whether a card is asked for anywhere in it, and whether a message was begun. */
export interface Keyboard {
  readonly on?: Mark
  /** The page has it now, and not only had it once. */
  readonly isHere: boolean
  readonly takesCard: boolean
  readonly hasDraft: boolean
}

const HELP = String.raw`
const SIGNS = 'a[href],area[href],button,input:not([type=hidden]),textarea,select,summary,video[controls],audio[controls],[contenteditable=""],[contenteditable=true],[contenteditable=plaintext-only],[onclick],' +
  ['button','link','checkbox','radio','tab','menuitem','menuitemcheckbox','menuitemradio','option','switch','combobox','textbox','searchbox','slider','spinbutton','treeitem'].map(role => '[role=' + role + ']').join(',')
const tidy = (text, most) => { const line = String(text ?? '').replace(/\s+/g, ' ').trim(); return line.length > most ? line.slice(0, most - 1) + '…' : line }
const isShown = el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
// The words around a field, without what stands in the field itself.
const wordsOf = (label, field) => {
  if (!label.contains(field) || field.localName !== 'select') return label.innerText
  return [...label.childNodes].map(part => part.contains(field) ? (part === field ? '' : wordsOf(part, field)) : part.textContent).join(' ')
}
const spokenName = (el) => {
  const root = el.getRootNode()
  const by = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map(id => root.getElementById?.(id)?.textContent ?? '').join(' ')
  const labels = el.labels === undefined || el.labels === null ? '' : [...el.labels].map(label => wordsOf(label, el)).join(' ')
  const isField = /^(?:input|textarea|select)$/.test(el.localName)
  const own = isField ? (/^(?:button|submit|reset)$/.test(el.type) ? el.value || (el.type === 'submit' ? 'Submit' : '') : el.type === 'image' ? el.alt : '') : el.innerText
  const inside = isField ? '' : [...el.querySelectorAll('[aria-label],img[alt],svg title,[title]')].map(part => part.getAttribute('aria-label') || part.getAttribute('alt') || part.getAttribute('title') || part.textContent).find(Boolean)
  return tidy(by, 100) || tidy(el.getAttribute('aria-label'), 100) || tidy(labels, 100) || tidy(own, 100) || tidy(el.getAttribute('placeholder'), 100) || tidy(el.getAttribute('title'), 100) || tidy(inside, 100)
}
const nameOf = el => spokenName(el) || tidy(el.getAttribute('name') || el.id, 40)
const rootAt = (el, x, y) => { const root = el.getRootNode(); return (root.elementFromPoint ? root : document).elementFromPoint(x, y) }
/** Whether something else lies over this place. */
const isFree = (el, x, y) => {
  if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false
  let top = document.elementFromPoint(x, y)
  while (top?.shadowRoot) { const inner = top.shadowRoot.elementFromPoint(x, y); if (inner === null || inner === top) break; top = inner }
  if (top === null) return false
  for (let at = top; at; at = at.assignedSlot ?? at.parentNode ?? at.host) if (at === el) return true
  if (el.contains(top) || [...el.labels ?? []].some(label => label.contains(top))) return true
  // A field with an own picture over it, as many pages draw their boxes and switches.
  const label = top.closest?.('label')
  return label !== null && label !== undefined && label.control === el
}
const freePoint = (el) => {
  for (const box of [...el.getClientRects()].filter(rect => rect.width > 1 && rect.height > 1)) {
    const [left, top, right, bottom] = [Math.max(0, box.left), Math.max(0, box.top), Math.min(innerWidth, box.right), Math.min(innerHeight, box.bottom)]
    if (right - left < 1 || bottom - top < 1) continue
    for (const [a, b] of [[0.5, 0.5], [0.2, 0.5], [0.8, 0.5], [0.5, 0.2], [0.5, 0.8]]) {
      const [x, y] = [left + (right - left) * a, top + (bottom - top) * b]
      if (isFree(el, x, y)) return { x, y }
    }
  }
}
// What once stood in a password field stays secret, also when the owner typed it and the page shows it later.
// A page may also show it in a field or a line of its own, so the last words of each such field are known here, and only here.
const secret = globalThis.__nyxFilled ??= new WeakSet()
const typed = globalThis.__nyxTyped ??= { of: new WeakMap(), all: [] }
const keepSecret = (el) => {
  secret.add(el)
  if (!el.value) return
  let one = typed.of.get(el)
  if (one === undefined) { one = {}; typed.of.set(el, one); typed.all.push(one) }
  one.value = el.value
}
const guard = root => { for (const el of root.querySelectorAll('*')) { if (el.localName === 'input' && el.type === 'password') keepSecret(el); if (el.shadowRoot) guard(el.shadowRoot) } }
guard(document)
const isSecret = el => typeof el.value === 'string' && el.value !== '' && (secret.has(el) || typed.all.some(one => (one.filled || el.value.length > 3) && one.value === el.value))
const without = text => typed.all.reduce((rest, one) => one.filled || one.value.length > 5 ? rest.replaceAll(one.value, '•••') : rest, text)
const isBook = globalThis.__nyxBook !== undefined
const book = globalThis.__nyxBook ??= { next: 1, numbers: new WeakMap(), things: new Map() }
const numberOf = (el) => {
  let number = book.numbers.get(el)
  if (number === undefined) { number = book.next++; book.numbers.set(el, number); book.things.set(number, new WeakRef(el)) }
  return number
}
const kindOf = (el) => {
  const role = el.getAttribute('role')
  const type = el.localName === 'input' ? el.type : ''
  if (el.localName === 'select') return 'choice'
  if (type === 'password') return 'password field'
  if (type === 'file') return 'file field'
  if (/^(?:checkbox|radio|range)$/.test(type)) return type === 'range' ? 'slider' : type
  if (/^(?:button|submit|reset|image)$/.test(type) || el.localName === 'button' || el.localName === 'summary') return role && role !== 'button' ? role : 'button'
  if (type !== '' || el.localName === 'textarea' || el.isContentEditable || /^(?:textbox|searchbox|combobox)$/.test(role ?? '')) return 'field'
  if (role) return role
  return el.localName === 'a' || el.localName === 'area' ? 'link' : /^(?:video|audio)$/.test(el.localName) ? el.localName : 'button'
}
const about = el => [nameOf(el), el.name, el.id, el.placeholder, el.getAttribute('aria-label'), el.autocomplete].join(' ').replace(/([a-z])([A-Z])/g, '$1 $2')
const isRich = el => el.localName === 'textarea' || el.isContentEditable
const isMessage = el => isRich(el) || (el.localName === 'input' && /(?<![a-z])(?:message|comment|reply|chat|ask|say|write|type|post|aa)(?![a-z])|tin nhắn|bình luận|消息|评论|留言|说/i.test(about(el)) && !isLookup(el))
const isLookup = el => !isRich(el) && (el.type === 'search' || /^(?:searchbox|combobox)$/.test(el.getAttribute('role') ?? '') || /(?<![a-z])(?:search|find(?!ing)|filter|such|buscar?|recherch|cerca)|搜|查找|tìm/i.test(about(el)))
// Something that a visitor wrote there. A number is often there from the start, such as how many of something.
const isFilled = el => (el.localName === 'textarea' || (el.localName === 'input' && !/^(?:hidden|submit|button|reset|image|checkbox|radio|search|range|color|number)$/.test(el.type))) && el.value !== '' && el.checkVisibility()
// A choice that a visitor made there: a time, a size, a tick.
const isChosen = el => el.checkVisibility() && (/^(?:checkbox|radio)$/.test(el.type) ? el.checked !== el.defaultChecked : el.localName === 'select' && [...el.options].some(option => option.selected !== option.defaultSelected && (option.defaultSelected || option.index > 0)))
const isCard = el => el.localName === 'input' && (/\bcc-(?:number|csc|exp)/.test(el.autocomplete ?? '') || /card.?(?:number|num|no)\b|\bcc.?(?:num|number)|\bcvv\b|\bcvc\b|kartennummer|n[uú]mero de (?:la )?tarjeta|num[ée]ro de (?:la )?carte|卡号|số thẻ/i.test([el.name, el.id, el.placeholder, el.getAttribute('aria-label')].join(' ')))
const formOf = el => el.form ?? el.closest('form') ?? undefined
const isWay = el => (el.localName === 'a' || el.localName === 'area') && /^https?:/.test(el.href) && el.href.split('#')[0] !== location.href.split('#')[0] && !['onclick', 'data-method', 'data-turbo-method', 'data-remote'].some(name => el.hasAttribute(name))
const COOKIE_WORDS = /\b(?:accept|agree|allow|reject|decline|deny|refuse|confirm|save|ok(?:ay)?|got it|necessary|needed|essential|choices|preferences|settings)\b|akzeptieren|ablehnen|aceptar|rechazar|accepter|refuser|accetta|rifiuta|同意|接受|拒绝|đồng ý|chấp nhận|từ chối/i
// Anybody can write "cookies" on a page that others write on too. Only the page itself gives its box this name.
const isCookie = (el, name) => {
  if (!COOKIE_WORDS.test(name)) return false
  if (location.hostname.startsWith('consent.') && /cookie/i.test(document.body.innerText)) return true
  for (let at = el.parentElement, i = 0; at && at !== document.body && i < 15; at = at.parentElement, i += 1) {
    if (/cookie|gdpr|onetrust|didomi|usercentrics|\bcmp\b|\bcky/i.test([at.localName, at.id, at.getAttribute('class'), at.getAttribute('aria-label')].join(' '))) return !hasPrice(at.innerText ?? '') && ![...at.querySelectorAll('input,textarea')].some(isFilled)
  }
  return false
}
const hasPrice = text => /[$€£¥₫]\s?\d|\d\s?(?:[€£₫元]|(?:USD|EUR|VND)\b)/.test(text)
/** The line with the sum on the whole page, as in "Total: $77.00". The amount often stands in a line of its own. */
const sumOf = () => {
  const lines = (document.body?.innerText ?? '').slice(0, 300_000).split('\n').map(line => tidy(line, 200)).filter(Boolean)
  let found = ''
  lines.forEach((line, i) => {
    if (line.length > 150 || !/\b(?:total|amount due|to pay|you(?:'ll)? pay|due (?:now|today)|gesamt\w*|summe|importe|montant)\b|合计|合計|总计|總計|应付|tổng|thành tiền/i.test(line) || /\b(?:sav(?:ed|ings?)|discount|reviews?)\b/i.test(line)) return
    const all = hasPrice(line) ? line : line + ' ' + (lines[i + 1] ?? '')
    if (hasPrice(all)) found = tidy(all, 100)
  })
  return found
}
const isChoice = el => ['aria-pressed', 'aria-checked', 'aria-selected'].some(name => el.hasAttribute(name)) || el.closest('[role=radiogroup],[role=listbox],[role=tablist]') !== null
const SENDERS = 'button:not([type=button]):not([type=reset]),input[type=submit],input[type=image]'
const isPersonal = el => isFilled(el) && !isLookup(el) && (el.localName === 'textarea' || /^(?:email|tel|password)$/.test(el.type) || /\b(?:name|email|tel|street|address|postal|bday)/.test(el.autocomplete ?? ''))
const markOf = (el) => {
  const box = el.getBoundingClientRect()
  const name = nameOf(el)
  const form = formOf(el)
  const sender = form === undefined ? undefined : [...form.querySelectorAll(SENDERS)].find(isShown)
  // A form without "post" is sent by the scripts of the page, or looks something up. There only what is about a person counts.
  const isPost = form?.method === 'post'
  return {
    number: numberOf(el), what: kindOf(el), name, x: box.left, y: box.top, width: box.width, height: box.height,
    ...(sender === undefined ? {} : { sends: nameOf(sender) }), ...(isPost ? { posts: true } : {}), ...(form !== undefined && [...form.elements].some(isPost ? el => isFilled(el) || isChosen(el) : isPersonal) ? { isFilled: true } : {}), ...(form !== undefined && el.matches(SENDERS) ? { isSender: true } : {}),
    ...(isLookup(el) ? { isSearch: true } : {}), ...(isMessage(el) ? { isMessage: true } : {}),
    ...(isWay(el) ? { isWay: true } : {}), ...(spokenName(el) === '' ? { isPicture: true } : {}),
    ...(isCookie(el, name) ? { isCookie: true } : {}), ...(isChoice(el) ? { isChoice: true } : {}), ...(isSecret(el) ? { isSecret: true } : {}),
  }
}
const keyboard = () => {
  let on = document.activeElement
  while (on?.shadowRoot?.activeElement) on = on.shadowRoot.activeElement
  const isOn = on !== null && on !== undefined && (on !== document.body || on.isContentEditable) && on !== document.documentElement && !/^(?:iframe|frame|object|embed)$/.test(on.localName)
  return { ...(isOn ? { on: markOf(on) } : {}), isHere: document.hasFocus() && isOn, takesCard: [...document.querySelectorAll('input')].some(el => isCard(el) && isShown(el)), hasDraft: [...document.querySelectorAll('textarea,[contenteditable=""],[contenteditable=true],[contenteditable=plaintext-only]')].some(el => (el.value ?? el.innerText).trim() !== '' && isShown(el)) }
}
`

/** Reads the page from top to bottom, with a number at everything that can be pressed or filled. */
export const READ = String.raw`(({ isScreen, next }) => {
${HELP}
  book.next = Math.max(book.next, next)
  const marks = []
  let text = ''
  let showsSecret = false
  const line = () => { if (text !== '' && !text.endsWith('\n')) text += '\n' }
  const isHere = box => box.width > 1 && box.height > 1 && (!isScreen || (box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth))
  // A permanent navigation bar doesn't make a still-loading main panel usable.
  const main = document.querySelector('main,[role=main]')
  let waitingForMain = main?.getAttribute('aria-busy') === 'true' && isShown(main) && isHere(main.getBoundingClientRect())
  const stateOf = (el, what) => {
    const state = []
    if (what === 'field' || what === 'password field') {
      const value = el.isContentEditable && el.value === undefined ? el.innerText : el.value
      // The owner may have typed a card there.
      const isCard = /^cc-/.test(el.autocomplete ?? '') || /^(?:\d[ -]?){13,19}$/.test(String(value).trim())
      state.push(!value ? 'empty' : what === 'password field' || isSecret(el) || isCard ? 'filled' : 'holds "' + tidy(value, 80) + '"')
    }
    if (what === 'choice') {
      const options = [...el.options].map(option => tidy(option.label, 40))
      state.push('set to "' + tidy([...el.selectedOptions].map(option => option.label).join('", "'), 80) + '"', 'choices: ' + options.slice(0, 15).join(' | ') + (options.length > 15 ? ' | … ' + options.length + ' in all' : ''))
    }
    if (what === 'slider') state.push('at ' + (el.value ?? el.getAttribute('aria-valuenow')) + ' of ' + (el.min || el.getAttribute('aria-valuemin') || 0) + ' to ' + (el.max || el.getAttribute('aria-valuemax') || 100))
    const checked = el.checked ?? (el.getAttribute('aria-checked') ?? el.getAttribute('aria-pressed'))
    if (/^(?:checkbox|radio|switch|menuitemcheckbox|menuitemradio)$/.test(what) || el.hasAttribute('aria-pressed')) state.push(checked === true || checked === 'true' ? 'on' : 'off')
    if (el.getAttribute('aria-expanded') !== null) state.push(el.getAttribute('aria-expanded') === 'true' ? 'open' : 'closed')
    if (el.getAttribute('aria-selected') === 'true' || (el.getAttribute('aria-current') ?? 'false') !== 'false') state.push('chosen')
    if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') state.push('off limits now')
    if (el.readOnly === true || el.getAttribute('aria-readonly') === 'true') state.push('read only')
    if (el.required === true && !el.value) state.push('needed')
    if (el === el.getRootNode().activeElement && what.includes('field')) state.push('typing goes here')
    return state
  }
  const add = (el) => {
    const mark = markOf(el)
    if (isSecret(el) && el.type !== 'password') showsSecret = true
    if (waitingForMain && (main.contains(el) || !el.closest('nav,header,footer,[role=navigation],[role=banner]'))) waitingForMain = false
    marks.push(mark)
    const place = el.href && !isScreen && /^https?:/.test(el.href) ? ' ' + tidy(new URL(el.href).origin === location.origin ? new URL(el.href).pathname + new URL(el.href).search : el.href, 90) : ''
    text += '[' + mark.number + ' ' + mark.what + ' "' + mark.name + '"' + place + stateOf(el, mark.what).map(part => ', ' + part).join('') + ']'
  }
  const isPointer = el => getComputedStyle(el).cursor === 'pointer'
  const isPressed = el => el.matches(SIGNS) || (isPointer(el) && el.parentElement !== null && !isPointer(el.parentElement) && el.querySelector(SIGNS) === null && (el.innerText ?? '').length < 200 && !(el.localName === 'label' && el.control))
  const isOver = (el, box) => {
    if (!isScreen) return false
    const [left, top, right, bottom] = [Math.max(0, box.left), Math.max(0, box.top), Math.min(innerWidth, box.right), Math.min(innerHeight, box.bottom)]
    return ![[0.5, 0.5], [0.15, 0.5], [0.85, 0.5], [0.5, 0.1], [0.5, 0.9], [0.05, 0.1], [0.95, 0.9]].some(([a, b]) => isFree(el, left + (right - left) * a, top + (bottom - top) * b))
  }
  const walk = (node, isInside) => {
    if (text.length > 400_000 || marks.length > 1500) return
    if (node.nodeType === 3) {
      const words = node.data.replace(/\s+/g, ' ')
      if (isInside) return
      if (words.trim() === '') { if (text !== '' && !/\s$/.test(text)) text += ' '; return }
      if (isScreen) {
        const range = document.createRange()
        range.selectNodeContents(node)
        const box = range.getBoundingClientRect()
        if (!isHere(box) || (node.parentElement && isOver(node.parentElement, box))) return
      }
      text += words
      return
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return
    if (node.nodeType === 11) { for (const child of node.childNodes) walk(child, isInside); return }
    const tag = node.localName
    if (/^(?:script|style|noscript|template|head|title|meta|link|object|embed)$/.test(tag) || node.getAttribute('aria-hidden') === 'true' && node.querySelector(SIGNS) === null && node.innerText?.trim() === '') return
    const style = getComputedStyle(node)
    if (style.display === 'none') return
    const children = () => { if (node.shadowRoot) walk(node.shadowRoot, isInside); else for (const child of tag === 'slot' && node.assignedNodes().length > 0 ? node.assignedNodes() : node.childNodes) walk(child, isInside) }
    if (style.display === 'contents' || tag === 'slot') { children(); return }
    const box = node.getBoundingClientRect()
    // A box or a switch that a page draws itself hides the real one, and its label takes the press.
    const isDrawn = tag === 'input' && /^(?:checkbox|radio|file)$/.test(node.type) && (style.opacity === '0' || box.width < 3) && [...node.labels].some(isShown)
    if (!isShown(node) && !isDrawn) { if (style.visibility === 'hidden') children(); return }
    const isBlock = !/^(?:inline|inline-block|inline-flex|ruby|none)/.test(style.display)
    if (isBlock) line()
    if (tag === 'svg') return
    if (tag === 'img' && !isInside) { if (node.alt && isHere(box)) text += '(picture: ' + tidy(node.alt, 80) + ')'; return }
    if (tag === 'canvas' && isHere(box)) { text += '(drawn by the page: ' + Math.round(box.width) + ' x ' + Math.round(box.height) + ' at ' + Math.round(box.left) + ',' + Math.round(box.top) + ')'; return }
    if (tag === 'iframe' || tag === 'frame') { if (isHere(box)) text += '(a page inside this one' + (node.title ? ': ' + tidy(node.title, 60) : '') + ')'; return }
    if (tag === 'br') { text += '\n'; return }
    if (isPressed(node) && (isDrawn || (isHere(box) && !isOver(node, box)))) {
      if (text !== '' && !/\s$/.test(text)) text += ' '
      add(node)
      text += ' '
      if (!/^(?:input|textarea|select)$/.test(tag) && node.querySelector(SIGNS)) for (const child of node.childNodes) walk(child, true)
      if (isBlock) line()
      return
    }
    if (isPressed(node) && isHere(box) && isScreen) return
    const depth = /^h([1-6])$/.exec(tag)?.[1]
    if (depth && !isInside && isHere(box)) text += '#'.repeat(Number(depth)) + ' '
    if (tag === 'li' && !isInside && isHere(box)) text += '- '
    children()
    if (/^t[dh]$/.test(tag)) text += ' | '
    if (isBlock) line()
  }
  if (document.body) walk(document.body, false)
  text = text.replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{2,}/g, '\n').trim()
  const safe = without(text)
  if (safe !== text) showsSecret = true
  const busy = document.readyState === 'loading' || [document.documentElement, document.body, main].some(el => el?.getAttribute('aria-busy') === 'true') ||
    [...document.querySelectorAll('progress:not([value]),[role=progressbar]:not([aria-valuenow])')].some(el => isShown(el) && isHere(el.getBoundingClientRect()))
  return { busy, waitingForMain, title: without(document.title), url: location.href, text: safe, marks: safe === text ? marks : marks.map(mark => ({ ...mark, name: without(mark.name) })), showsSecret, sum: without(sumOf()), isNew: !isBook, keyboard: keyboard(), next: book.next, view: { width: innerWidth, height: innerHeight, top: Math.round(scrollY), full: Math.round(document.documentElement.scrollHeight) } }
})`

/** Only where the keyboard is, for a page inside the page that isn't on the screen. */
export const KEYBOARD = String.raw`((next) => {
${HELP}
  book.next = Math.max(book.next, next)
  return { keyboard: keyboard(), next: book.next }
})`

/** Only remembers what stands in the password fields right now, before the page shows it somewhere else. */
export const GUARD = String.raw`(() => {
${HELP}
})()`

/** What stands under a point where nothing has a number, for a press there. Null outside of this page, and for a page inside it. */
export const UNDER = String.raw`((x, y) => {
${HELP}
  if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return null
  let el = document.elementFromPoint(x, y)
  while (el?.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x, y); if (inner === null || inner === el) break; el = inner }
  if (el === null) return null
  if (/^(?:iframe|frame)$/.test(el.localName)) return { words: '', isFrame: true }
  const isDrawn = /^(?:canvas|img|svg|path|image|video|object|embed)$/.test(el.localName)
  const words = spokenName(el) || tidy(el.textContent, 160)
  return { words: /^(?:html|body|main)$/.test(el.localName) ? '' : words, isDrawn: isDrawn && words === '' }
})`

/** The thing with a number, as long as it is on the page. */
export const THING = (number: number): string => `globalThis.__nyxBook?.things.get(${number})?.deref()`
/** How it is right now, and whether a press at this place of its page reaches it. Called on the element. */
export const AGAIN = String.raw`function (x, y) {
${HELP}
  if (!this.isConnected) return undefined
  return { ...markOf(this), isUnder: x === undefined || isFree(this, x, y) || [...this.labels ?? []].some(label => isFree(label, x, y)) }
}`

/** Where a press on this element lands, or what lies over it. Called on the element. */
export const POINT = String.raw`function (measurePane) {
${HELP}
  if (!this.isConnected) return { isGone: true }
  this.scrollIntoViewIfNeeded(true)
  let el = this
  // A box that the page draws itself: its label takes the press.
  if (/^(?:checkbox|radio)$/.test(el.type) && freePoint(el) === undefined) el = [...el.labels ?? []].find(label => freePoint(label) !== undefined) ?? el
  const point = freePoint(el)
  if (point !== undefined) {
    if (!measurePane) return point
    for (let pane = el; pane; pane = pane.assignedSlot ?? pane.parentElement ?? pane.getRootNode().host) {
      if (pane.clientHeight > 0 && pane.scrollHeight > pane.clientHeight && /^(auto|scroll|overlay)$/.test(getComputedStyle(pane).overflowY)) {
        return { ...point, height: Math.min(innerHeight, pane.clientHeight) }
      }
    }
    return { ...point, height: innerHeight }
  }
  const box = el.getBoundingClientRect()
  const over = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
  return { over: over === null ? '' : tidy(over.innerText || nameOf(over) || over.localName, 120) }
}`

/** Set a list to one or more of its options, by what they say or by their value. */
export const CHOOSE = String.raw`function (wanted) {
  if (this.localName !== 'select') return { isNone: true }
  const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase()
  const options = [...this.options]
  const found = wanted.map(want => options.find(option => same(option.label, want) || same(option.value, want)) ?? options.find(option => option.label.toLowerCase().includes(want.trim().toLowerCase())))
  const missing = wanted.find((_, index) => found[index] === undefined)
  if (missing !== undefined) return { missing, options: options.map(option => option.label.trim()).slice(0, 60) }
  if (this.multiple) for (const option of options) option.selected = found.includes(option)
  else this.value = found[0].value
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  this.dispatchEvent(new Event('change', { bubbles: true }))
  return { chosen: found.map(option => option.label.trim()) }
}`

/** Get a field ready for typing. Says whether something is in it. */
export const FIELD = String.raw`function () {
  const isText = this.isContentEditable || this.localName === 'textarea' || (this.localName === 'input' && !/^(?:button|submit|reset|checkbox|radio|file|image|range|color)$/.test(this.type)) || /^(?:textbox|searchbox|combobox)$/.test(this.getAttribute('role') ?? '')
  const disabled = this.matches(':disabled,[aria-disabled=true]')
  const readOnly = this.matches('[aria-readonly=true]') || this.readOnly === true
  const active = this.getRootNode().activeElement
  const focused = this.isConnected && document.hasFocus() && (active === this || this.contains(active))
  return { isText, disabled, readOnly, focused, isRich: this.isContentEditable, isPassword: this.type === 'password' || globalThis.__nyxFilled?.has(this) === true, isEmpty: !(this.isContentEditable && this.value === undefined ? this.innerText : this.value), isDate: /^(?:date|time|month|week|datetime-local|color|range)$/.test(this.type) }
}`

/** Dates, times and sliders have parts of their own for typing, so they are set as a whole. */
export const SET = String.raw`function (value) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  setter.call(this, value)
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  this.dispatchEvent(new Event('change', { bubbles: true }))
  return this.value
}`

/** Put the numbers on the page for a picture. The page's own scripts can't look into them. */
export const DRAW = String.raw`((marks) => {
  const host = document.createElement('div')
  host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none'
  const root = host.attachShadow({ mode: 'closed' })
  for (const [number, x, y] of marks) {
    const tag = document.createElement('span')
    tag.textContent = String(number)
    tag.style.cssText = 'position:absolute;left:' + Math.max(0, x) + 'px;top:' + Math.max(0, y) + 'px;background:#b3123f;color:#fff;font:700 12px/14px sans-serif;padding:0 3px;border-radius:3px'
    root.append(tag)
  }
  document.documentElement.append(host)
  globalThis.__nyxDrawn = host
})`
export const UNDRAW = 'globalThis.__nyxDrawn?.remove()'

/** A submit button can override its form and can even stand outside it. Resolve relative actions as the browser does. */
export const LOGIN_TARGET = String.raw`(el => {
  if (!el.isConnected || el.ownerDocument !== document) return false
  const form = el.form
  if (!form) return true
  const local = (node, key) => {
    const action = node.getAttribute(key)
    if (!action) return true
    const url = URL.parse(action, document.baseURI)
    return url !== null && /^https?:$/.test(url.protocol) && url.origin === location.origin
  }
  if (!local(form, 'action')) return false
  for (const button of form.getRootNode().querySelectorAll('button[formaction],input[formaction]')) {
    if (button.form === form && !local(button, 'formaction')) return false
  }
  return true
})`

/** Find the fields of a sign-in on this page. */
export const LOGIN_FIELDS = String.raw`((isNew) => {
  const all = []
  const collect = (root) => { for (const el of root.querySelectorAll('*')) { if (el.localName === 'input') all.push(el); if (el.shadowRoot) collect(el.shadowRoot) } }
  collect(document)
  const open = all.filter(el => !el.disabled && !el.readOnly && el.type !== 'hidden' && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && el.getBoundingClientRect().width > 3)
  const about = el => [el.name, el.id, el.autocomplete, el.placeholder, el.getAttribute('aria-label'), ...[...el.labels ?? []].map(label => label.innerText)].join(' ')
  const isText = el => /^(?:text|email|tel|)$/.test(el.type)
  const passwords = open.filter(el => el.type === 'password')
  const first = open.find(el => /one-time-code/.test(el.autocomplete)) ?? (passwords.length > 0 ? undefined : open.find(el => /^(?:text|tel|number)$/.test(el.type) && /\b(?:otp|totp|2fa|mfa|code|verification|authenticator)\b|one.?time|kod|代码|验证码/i.test(about(el)) && !/zip|post|promo|coupon|country|area|voucher|gift/i.test(about(el))))
  const before = passwords[0] === undefined ? open : open.slice(0, open.indexOf(passwords[0]))
  const user = before.findLast(el => /\b(?:username|email|webauthn)\b/.test(el.autocomplete) && isText(el)) ?? before.findLast(el => isText(el) && el !== first && /user|mail|login|account|phone|identifier|benutzer|utilisateur|usuario/i.test(about(el))) ?? (passwords[0] === undefined ? undefined : before.findLast(el => isText(el) && el.form === passwords[0].form))
  // A box of its own for each of the six digits.
  const at = open.indexOf(first)
  const row = first !== undefined && first.maxLength === 1 ? open.slice(at).filter(el => el.maxLength === 1 && isText({ type: el.type === 'number' || el.type === 'password' ? 'text' : el.type })).slice(0, 8) : []
  const code = first === undefined ? [] : row.length > 3 ? row : [first]
  const password = passwords.slice(0, isNew ? 3 : 1)
  const chosen = (isNew ? password : [user, ...password, ...code]).filter(Boolean)
  const safe = () => chosen.every(${LOGIN_TARGET})
  globalThis.__nyxLogin = { user, password, code, safe }
  return { page: location.href, around: [...location.ancestorOrigins], safe: safe(), hasUser: user !== undefined, passwords: passwords.length, codes: code.length }
})`

/** Check live destinations before every fill. Track the full password or code before the page handles any event. */
export const SET_LOGIN = String.raw`function (value, origin, kind, wholeCode) {
  if (location.origin !== origin || !globalThis.__nyxLogin?.safe() || !(${LOGIN_TARGET})(this)) return false
  if (kind === 'password' && this.type !== 'password') return false
  if (kind !== 'user') {
    (globalThis.__nyxFilled ??= new WeakSet()).add(this)
    const typed = globalThis.__nyxTyped ??= { of: new WeakMap(), all: [] }
    const secret = wholeCode || value
    if (secret && !typed.all.some(one => one.filled && one.value === secret)) typed.all.push({ value: secret, filled: true })
  }
  (${SET}).call(this, value)
  return true
}`
export const LOGIN_READY = String.raw`(origin => location.origin === origin && globalThis.__nyxLogin?.safe() === true)`
export const CLEAR = String.raw`function () {
  if (!this.isConnected || !this.value) return false
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(this, '')
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  return true
}`

/** Fill an input, textarea, or select element cleanly from the owner's encrypted vault without exposing secrets to page readers. */
export const SET_VAULT_FIELD = String.raw`function (value, isSecret, altValues) {
  if (!this.isConnected || this.ownerDocument !== document) return false
  if (this.disabled || this.readOnly) return false
  if (isSecret) {
    (globalThis.__nyxFilled ??= new WeakSet()).add(this)
    const typed = globalThis.__nyxTyped ??= { of: new WeakMap(), all: [] }
    if (value && !typed.all.some(one => one.filled && one.value === value)) typed.all.push({ value, filled: true })
  }
  if (this.localName === 'select') {
    const candidates = [value, ...(Array.isArray(altValues) ? altValues : [])].map(v => String(v ?? '').trim()).filter(Boolean)
    const options = [...this.options]
    const norm = s => s.trim().toLowerCase()
    const match = candidates.map(want =>
      options.find(opt => norm(opt.value) === norm(want) || norm(opt.label) === norm(want))
      ?? options.find(opt => norm(opt.label).includes(norm(want)) || norm(opt.value).includes(norm(want))),
    ).find(Boolean)
    if (!match) return false
    this.value = match.value
    this.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    this.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  }
  const proto = this.localName === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  if (!setter) return false
  setter.call(this, String(value))
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  this.dispatchEvent(new Event('change', { bubbles: true }))
  return true
}`

/** Find visible payment card fields in this frame (supports standard forms, Shadow DOM, and payment iframes like Stripe/Shopify). */
export const CARD_FIELDS = String.raw`(() => {
  const all = []
  const collect = (root) => { for (const el of root.querySelectorAll('*')) { if (el.localName === 'input' || el.localName === 'select') all.push(el); if (el.shadowRoot) collect(el.shadowRoot) } }
  collect(document)
  const open = all.filter(el => !el.disabled && !el.readOnly && el.type !== 'hidden' && el.type !== 'checkbox' && el.type !== 'radio' && el.type !== 'submit' && el.type !== 'button' && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && el.getBoundingClientRect().width > 3)
  const ac = el => String(el.autocomplete ?? '').toLowerCase()
  const about = el => [el.name, el.id, el.autocomplete, el.placeholder, el.getAttribute('aria-label'), ...[...el.labels ?? []].map(l => l.innerText)].join(' ')
  const pick = (fn) => open.find(fn)

  const number = pick(el => /\bcc-number\b/.test(ac(el)))
    ?? pick(el => el.localName === 'input' && /(?:card.?num|cc.?num|credit.?card|debit.?card|pan\b|卡号|信用卡号)/i.test(about(el)) && !/cvc|cvv|csc|sec|exp|name|holder|zip|post/i.test(about(el)))
  const cvc = pick(el => /\bcc-csc\b/.test(ac(el)))
    ?? pick(el => el.localName === 'input' && /\b(?:cvc|cvv|csc|cvn|cid)\b|security.?code|card.?code|安全码|背面|校验码/i.test(about(el)))
  const expMonth = pick(el => /\bcc-exp-month\b/.test(ac(el)))
    ?? pick(el => /(?:exp.?month|card.?month|expiry.?month|有效期.?月|到期.?月)/i.test(about(el)))
  const expYear = pick(el => /\bcc-exp-year\b/.test(ac(el)))
    ?? pick(el => /(?:exp.?year|card.?year|expiry.?year|有效期.?年|到期.?年)/i.test(about(el)))
  const exp = (expMonth && expYear) ? undefined
    : (pick(el => /\bcc-exp\b/.test(ac(el)))
      ?? pick(el => el.localName === 'input' && el !== number && el !== cvc && /(?:expir|exp.?date|mm\s*\/\s*yy|valid.?thru|有效期|到期日)/i.test(about(el))))
  const holder = pick(el => /\bcc-name\b/.test(ac(el)))
    ?? pick(el => el.localName === 'input' && el !== number && el !== cvc && el !== exp && /(?:card.?holder|name.?on.?card|cc.?name|持卡人)/i.test(about(el)))
  const zip = pick(el => el !== number && el !== cvc && el !== exp && /\b(?:billing.*postal-code|postal-code)\b/.test(ac(el)))
    ?? pick(el => el.localName === 'input' && el !== number && el !== cvc && el !== exp && /(?:billing.?zip|billing.?post|card.?zip|zip.?code|postal.?code|邮编)/i.test(about(el)))

  const map = {}
  const meta = {}
  for (const [k, el] of Object.entries({ number, cvc, exp, expMonth, expYear, holder, zip })) {
    if (el) {
      map[k] = el
      meta[k] = { tag: el.localName, maxLength: el.maxLength ?? -1, placeholder: el.placeholder ?? '' }
    }
  }
  globalThis.__nyxCard = map
  return { page: location.href, keys: Object.keys(map), meta }
})`

/** Find visible contact, shipping, billing, and identity fields in this frame without touching password or payment-card inputs. */
export const PROFILE_FIELDS = String.raw`(() => {
  const all = []
  const collect = (root) => { for (const el of root.querySelectorAll('*')) { if (el.localName === 'input' || el.localName === 'select' || el.localName === 'textarea') all.push(el); if (el.shadowRoot) collect(el.shadowRoot) } }
  collect(document)
  const open = all.filter(el => !el.disabled && !el.readOnly && el.type !== 'hidden' && el.type !== 'password' && el.type !== 'checkbox' && el.type !== 'radio' && el.type !== 'submit' && el.type !== 'button' && el.type !== 'file' && el.type !== 'search' && el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && el.getBoundingClientRect().width > 3)
  const ac = el => String(el.autocomplete ?? '').toLowerCase()
  const about = el => [el.name, el.id, el.autocomplete, el.placeholder, el.getAttribute('aria-label'), ...[...el.labels ?? []].map(l => l.innerText)].join(' ')
  const notCard = el => !/\bcc-/.test(ac(el)) && !/(?:card.?num|cvc|cvv|csc|expir|card.?holder|search|coupon|promo|voucher|captcha|otp|2fa)/i.test(about(el))
  const used = new Set()
  const take = (fn) => {
    const el = open.find(node => !used.has(node) && notCard(node) && fn(node))
    if (el) used.add(el)
    return el
  }

  const firstName = take(el => /\bgiven-name\b/.test(ac(el))) ?? take(el => el.localName === 'input' && /(?:first.?name|given.?name|fname|\b名字\b)/i.test(about(el)))
  const lastName = take(el => /\bfamily-name\b/.test(ac(el))) ?? take(el => el.localName === 'input' && /(?:last.?name|family.?name|surname|lname|\b姓氏?\b)/i.test(about(el)))
  const fullName = (firstName && lastName) ? undefined
    : (take(el => /\bname\b/.test(ac(el)) && !/given|family|user|org/.test(ac(el)))
      ?? take(el => el.localName === 'input' && /(?:full.?name|your.?name|contact.?name|recipient|收件人|姓名)/i.test(about(el)) && !/user|company|org|card|first|last/i.test(about(el))))
  const email = take(el => el.type === 'email' || /\bemail\b/.test(ac(el))) ?? take(el => el.localName === 'input' && /(?:e-?mail|邮箱|电子邮件)/i.test(about(el)))
  const phone = take(el => el.type === 'tel' || /\btel\b/.test(ac(el))) ?? take(el => el.localName === 'input' && /(?:phone|mobile|tel(?:ephone)?|cell|手机|电话)/i.test(about(el)))
  const company = take(el => /\borganization\b/.test(ac(el))) ?? take(el => el.localName === 'input' && /(?:company|organization|org.?name|business.?name|公司|单位)/i.test(about(el)))
  const jobTitle = take(el => /\borganization-title\b/.test(ac(el))) ?? take(el => el.localName === 'input' && /(?:job.?title|position|role|职位|头衔)/i.test(about(el)))
  const address1 = take(el => /\b(?:address-line1|street-address)\b/.test(ac(el))) ?? take(el => /(?:address.?1|street|addr.?line.?1|shipping.?addr|billing.?addr|详细地址|街道地址|收货地址)/i.test(about(el)) && !/line.?2|apt|suite|email/i.test(about(el)))
  const address2 = take(el => /\baddress-line2\b/.test(ac(el))) ?? take(el => /(?:address.?2|addr.?line.?2|apt|apartment|suite|unit|floor|楼层|门牌|单元)/i.test(about(el)))
  const city = take(el => /\baddress-level2\b/.test(ac(el))) ?? take(el => /(?:city|town|locality|城市|\b市\b)/i.test(about(el)))
  const state = take(el => /\baddress-level1\b/.test(ac(el))) ?? take(el => /(?:state|province|region|prefecture|省份?|州)/i.test(about(el)))
  const postalCode = take(el => /\bpostal-code\b/.test(ac(el))) ?? take(el => /(?:postal|zip.?code|\bzip\b|post.?code|邮编|邮政编码)/i.test(about(el)))
  const country = take(el => /\bcountry(?:-name)?\b/.test(ac(el))) ?? take(el => /(?:country|nation|国家|地区)/i.test(about(el)))
  const dateOfBirth = take(el => /\bbday\b/.test(ac(el))) ?? take(el => /(?:birth.?date|date.?of.?birth|\bdob\b|出生日期|生日)/i.test(about(el)))
  const taxId = take(el => /(?:tax.?id|vat.?num|\bein\b|\bssn\b|tin\b|税号|纳税人识别号)/i.test(about(el)))

  const map = {}
  for (const [k, el] of Object.entries({ firstName, lastName, fullName, email, phone, company, jobTitle, address1, address2, city, state, postalCode, country, dateOfBirth, taxId })) {
    if (el) map[k] = el
  }
  globalThis.__nyxProfile = map
  return { page: location.href, keys: Object.keys(map) }
})`

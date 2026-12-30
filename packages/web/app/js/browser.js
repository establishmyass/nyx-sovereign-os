/** Her browser on the owner's screen, or the desktop on her server: what it shows, the owner's hand on it, and what she needs them to do there. */

import { OfflineError, call } from './api.js'
import { computerStrip } from './computers.js'
import { botUrl, helperOf } from './chats.js'
import { ask, buzz, chooseFrom, go, h, icon, iconButton, say, siteOf, toast } from './dom.js'
import { t } from './i18n.js'
import * as live from './live.js'
import { bar, secretField } from './parts.js'
import { decide, endingOf, isHandOver } from './questions.js'

/** Two pictures a second, when the answers come that fast. */
const PICTURE_EVERY = 500
/** How far a finger may slip, in pixels, before a tap becomes a move. */
const SLIP = 8
const pause = (/** @type {number} */ ms) => new Promise((done) => { setTimeout(done, ms) })

export const browserScreen = () => liveScreen(false)
export const desktopScreen = () => liveScreen(true)

/** @param {boolean} isDesktop */
function liveScreen(isDesktop) {
  const params = new URLSearchParams(location.search)
  const requested = params.get('bot')
  const handoff = isDesktop ? null : params.get('handoff')
  let bot = requested ?? ''
  const target = () => `&bot=${encodeURIComponent(bot)}`
  let closed = false
  const requests = new Set()
  /** @type {AbortController | undefined} */
  let frame
  // Stop the fetch itself. Leaving a viewer must not accumulate frames,
  // expired timeouts, or input waiting to be sent after the next login.
  /** @param {string} path @param {object} [body] @param {boolean} [picture] */
  async function request(path, body, picture = false) {
    const controller = new AbortController()
    if (picture) frame = controller
    requests.add(controller)
    const timeout = setTimeout(() => controller.abort(new OfflineError()), body && 'kind' in body && body.kind === 'navigate' ? 50_000 : 20_000)
    try {
      return await call(path, body, controller.signal)
    } catch (error) {
      throw controller.signal.reason ?? error
    } finally {
      clearTimeout(timeout)
      requests.delete(controller)
      if (frame === controller) frame = undefined
    }
  }
  let isThere = false
  /** Whether a finger holds what it touches, instead of moving the page. */
  let isDragging = false
  /** The size of her page, in which places on it are counted. */
  let size = { width: 1280, height: 800 }
  /** The page that the picture shows. What the owner does goes to that one. */
  let tab = ''
  let page = ''
  /** Which picture of the desktop this is. The server sends only another one. */
  let mark = ''

  const where = h('bdi', { dir: 'auto' })
  const need = h('div.need', { role: 'region', 'aria-label': 'Action required', hidden: true })
  const picture = h('img', { alt: isDesktop ? 'Server desktop' : 'Browser', draggable: 'false', hidden: true })
  const words = h('p', { role: 'status' }, 'Connecting…')
  const retry = h('button', { type: 'button', hidden: true, onclick: () => { clearTimeout(timer); void look() } }, 'Try again')
  const start = h('button.primary', { type: 'button', hidden: true, onclick: goTo }, icon('globe'), 'Open a website')
  const message = h('div.none.stack', {}, words, retry, start)
  const question = h('form.card.asks', { hidden: true })
  const place = h('div.window', {}, picture, question, message)
  const { el: lineField, input: line } = secretField({ placeholder: 'Write into the field', 'aria-label': 'Write into the field', enterkeyhint: 'send' }, false)
  const drag = h('button', { type: 'button', 'aria-pressed': 'false', onclick: () => {
    isDragging = !isDragging
    drag.setAttribute('aria-pressed', String(isDragging))
    if (isDragging) toast('Your finger now holds what it touches, for sliders and puzzles.')
  } }, 'Drag')
  const key = (/** @type {string} */ name) => h('button', { type: 'button', onclick: () => send({ kind: 'key', key: name === 'Delete' ? 'Backspace' : name }) }, name)
  const hands = h('div.hands', {},
    h('form.inline', { autocomplete: 'off', onsubmit: write }, lineField, h('button.icon.round.strong', { type: 'submit', 'aria-label': 'Send', title: 'Send' }, icon('send'))),
    h('div.keys', {}, ...(isDesktop ? [key('Escape')] : [iconButton('back', 'Back to the page before', () => send({ kind: 'navigate', navAction: 'back' })), iconButton('forward', 'Go forward', () => send({ kind: 'navigate', navAction: 'forward' })), iconButton('again', 'Reload', () => send({ kind: 'navigate', navAction: 'reload' })), key('Escape')]), key('Enter'), key('Delete'), key('Tab'), drag))
  const strip = isDesktop ? computerStrip() : undefined
  const address = iconButton('globe', 'Go to an address', goTo, '.round')
  address.disabled = true
  const caption = h('b', {}, isDesktop ? 'Server desktop' : bot ? helperOf(bot)?.name ?? bot : 'Browser')
  const options = iconButton('gear', 'Browser settings', () => chooseFrom({
    title: bot ? helperOf(bot)?.name ?? bot : 'Nyx',
    options: [
      ['globe', 'Browser proxy', () => go('/settings?page=way-out' + target())],
      ['gear', 'Website sign-ins', () => go('/settings?page=logins' + target())],
    ],
  }), '.round')
  const el = h('div.her-browser', {},
    bar({ title: h('span.main', {}, caption, isDesktop ? '' : h('small', {}, where)), back: isDesktop ? '/settings?page=computers' : requested !== null ? botUrl(requested) : '/settings', right: isDesktop ? '' : [address, options] }),
    strip?.el ?? need, place, hands)
  // The phone's keyboard stays open while the owner taps from field to field.
  for (const part of [place, hands]) part.addEventListener('mousedown', (/** @type {MouseEvent} */ event) => { if (event.target !== line) event.preventDefault() })

  // ── What she needs ──

  /** @type {any} */
  let waiting
  let finished = false
  /** @param {any} next */
  function showNeed(next) {
    if (bot !== (next.bot ?? '')) {
      bot = next.bot ?? ''
      caption.textContent = bot ? helperOf(bot)?.name ?? bot : t('Browser')
      tab = ''
      page = ''
      picture.removeAttribute('src')
      address.disabled = true
    }
    clearInput()
    waiting = next
    const answer = async (/** @type {'approve' | 'deny'} */ decision) => {
      for (const button of need.querySelectorAll('button')) button.disabled = true
      try {
        const status = await decide(next, decision)
        if (!closed && waiting?.code === next.code) showEnd(status)
      } catch (error) {
        for (const button of need.querySelectorAll('button')) button.disabled = false
        say(error)
      }
    }
    need.className = 'need'
    need.hidden = false
    need.replaceChildren(
      h('p', {}, icon('alert'), h('span', { dir: 'auto' }, t(next.reason))),
      h('div.buttons', {},
        h('button.primary', { type: 'button', onclick: () => answer('approve') }, 'Done, go on'),
        h('button', { type: 'button', onclick: () => answer('deny') }, 'I won\'t do this')))
  }
  /** @param {string} status */
  function showEnd(status) {
    if (waiting === undefined) return
    need.className = 'need over'
    need.replaceChildren(h('p', { role: 'status' }, endingOf(waiting, status)),
      h('a.button.small', { href: `/?chat=${encodeURIComponent(waiting.sessionId)}`, data: { nav: '1' } }, 'To the chat'))
    clearInput()
    waiting = undefined
    if (handoff !== null) {
      finished = true
      tab = ''
      picture.removeAttribute('src')
      setThere(false)
      message.hidden = true
    }
  }
  let checking = 0
  async function findNeed() {
    if (isDesktop) return
    const revision = ++checking
    const { pending, recent } = await request('/api/approvals').catch(() => ({}))
    if (revision !== checking || closed || finished || pending === undefined) return
    const next = pending.find((/** @type {any} */ item) => isHandOver(item) && typeof item.bot === 'string' &&
      (handoff === null ? item.bot === bot : handoff === item.sessionId && (requested === null || requested === item.bot)))
    if (next === undefined) {
      if (handoff !== null && !waiting) {
        need.hidden = false
        need.replaceChildren(h('p', { role: 'status' }, 'This browser handoff has ended.'))
        message.hidden = true
      }
      showEnd(recent.find((/** @type {any} */ item) => item.code === waiting?.code)?.status ?? 'cancelled')
    } else if (next.code !== waiting?.code) showNeed(next)
  }

  // ── What her browser shows ──

  let isAsking = false
  let isWanted = false
  let misses = 0
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  /** The room for the picture. The phone's keyboard takes half of it for a while, and her page shouldn't jump for that. */
  let room = { width: 0, height: 0 }

  /** Get the next picture. There is never more than one request on its way. */
  async function look() {
    if (isAsking) { isWanted = true; return }
    clearTimeout(timer)
    if (closed || document.visibilityState !== 'visible' || (handoff !== null && !waiting)) return
    isAsking = true
    isWanted = false
    const scope = generation
    const began = Date.now()
    if (document.activeElement !== line || place.clientWidth !== room.width) room = { width: place.clientWidth, height: place.clientHeight }
    try {
      const shot = await request(isDesktop ? `/api/computers/screen?mark=${encodeURIComponent(mark)}` : `/api/browser/frame?width=${room.width}&height=${room.height}${target()}${waiting === undefined ? '' : `&chat=${encodeURIComponent(waiting.sessionId)}`}`, undefined, true)
      if (scope === generation && !closed && document.visibilityState === 'visible' && (handoff === null || waiting)) show(shot)
      misses = 0
    } catch (error) {
      if (!closed && scope === generation && !(error instanceof DOMException && error.name === 'AbortError')) {
        misses += 1
        if (!isThere || misses > 2) showNone(error)
      }
    }
    isAsking = false
    if (!closed) timer = setTimeout(look, isWanted ? 0 : misses > 0 ? Math.min(30_000, misses * 2000) : Math.max(0, PICTURE_EVERY - (Date.now() - began)))
  }
  /** A page can ask something in a small window of its own, and shows nothing more until it is answered. @param {{ type: string, message: string }} dialog @param {string} site */
  function showQuestion({ type, message }, site) {
    if (!question.hidden && question.dataset.tab === tab) return
    const on = { tab, page }
    question.dataset.tab = tab
    const field = type === 'prompt' ? h('input', { type: 'text', 'aria-label': 'Your answer', autocomplete: 'off' }) : undefined
    const answer = (/** @type {boolean} */ isYes) => { question.hidden = true; void send({ kind: 'answer', isYes, ...(field === undefined ? {} : { text: field.value }) }, on) }
    question.onsubmit = (/** @type {SubmitEvent} */ event) => { event.preventDefault(); answer(true) }
    question.replaceChildren(h('small', {}, `${site} asks:`), h('p', { dir: 'auto' }, message), field ?? '', h('div.buttons', {}, h('button.primary', { type: 'submit' }, 'OK'), h('button', { type: 'button', onclick: () => answer(false) }, 'Cancel')))
    question.hidden = false
  }
  /** @param {any} shot */
  function show(shot) {
    if (isDesktop) { mark = shot.mark; if (shot.dataBase64 !== undefined) showPicture(shot); setThere(true); return }
    if (tab !== shot.tab || page !== shot.url) clearInput()
    tab = shot.tab
    page = shot.url
    if (shot.dialog !== undefined) { showQuestion(shot.dialog, siteOf(shot.url)); setThere(true); return }
    question.hidden = true
    const blank = !shot.url || /^(?:about:blank|chrome:\/\/new-?tab)/.test(shot.url)
    where.textContent = blank ? '' : siteOf(shot.url)
    setThere(true)
    if (blank) {
      words.textContent = t('No page is open yet')
      picture.hidden = hands.hidden = retry.hidden = true
      message.hidden = start.hidden = false
      return
    }
    showPicture(shot)
  }
  /** @param {{ width: number, height: number, mimeType: string, dataBase64: string }} shot */
  function showPicture({ width, height, mimeType, dataBase64 }) {
    size = { width, height }
    picture.src = `data:${mimeType};base64,${dataBase64}`
    fit()
  }
  /** @param {unknown} error */
  function showNone(error) {
    words.textContent = t(error instanceof Error && ['This Bot is no longer available.', 'This handoff is no longer active for this Bot.'].includes(error.message) ? error.message
      : error instanceof OfflineError ? 'This needs a connection.'
      : isDesktop ? 'Server desktop unavailable. Run nyx desktop on in the server terminal.'
      : error instanceof Error && error.message.includes("browser isn't there") ? error.message.includes('--remote-debugging-port')
        ? 'Start a dedicated local Chrome profile with --remote-debugging-port=9222 and a separate --user-data-dir.'
        : 'Browser unavailable. Run nyx browser on in the server terminal. If startup fails, check nyx logs browser-vault.'
      : 'The browser did not respond. Try again.')
    retry.hidden = false
    start.hidden = question.hidden = true
    where.textContent = ''
    setThere(false)
  }
  /** @param {boolean} is */
  function setThere(is) {
    isThere = is
    picture.hidden = !is
    message.hidden = is
    address.disabled = !is || tab === ''
    hands.hidden = !is
  }
  /** Show the whole picture where it can still be read. Otherwise it takes the full width, and moves under the finger. */
  function fit() {
    const full = place.clientWidth
    const whole = place.clientHeight * size.width / size.height
    picture.style.width = `${Math.round(whole >= Math.min(full * 0.85, 640) ? Math.min(whole, full) : full)}px`
  }
  const resized = new ResizeObserver(() => {
    fit()
    // Above the open keyboard, the field that was tapped stays in view.
    if (document.activeElement === line) place.scrollTop = lastTap * picture.clientHeight - place.clientHeight / 2
  })
  resized.observe(place)

  // ── The owner's hand ──

  /** Everything that was sent, one after the other, so that nothing overtakes. @type {Promise<boolean>} */
  let sent = Promise.resolve(true)
  /** A move that hasn't left yet takes the next one along. @type {any} */
  let unsent
  let generation = 0
  function clearInput() {
    generation++
    unsent = undefined
    line.value = ''
    hand = undefined
    question.hidden = true
  }
  /** For the page that the owner sees now, also when another one comes up before it leaves. @param {any} input @returns {Promise<boolean>} whether it arrived */
  function send(input, on = { tab, page }) {
    const scope = generation
    if (unsent !== undefined && unsent.kind === input.kind) {
      if (input.kind === 'wheel') { input.deltaX += unsent.deltaX; input.deltaY += unsent.deltaY }
      Object.assign(unsent, input)
      return sent
    }
    const isMove = input.kind === 'move' || input.kind === 'wheel'
    unsent = isMove ? input : undefined
    const owner = { bot, ...(waiting ? { chat: waiting.sessionId } : {}) }
    sent = sent.then(async () => {
      if (unsent === input) unsent = undefined
      try {
        if (closed || scope !== generation || on.tab !== tab || on.page !== page || !isThere) return false
        if (isDesktop) await request('/api/computers/hand', input)
        else await request('/api/browser/input', { ...input, ...on, ...owner })
      } catch (error) {
        if (!closed && scope === generation && !isMove) say(error)
        return false
      }
      void look()
      if (isMove) await pause(80)
      return true
    })
    return sent
  }

  /** Where on her page a point of the screen is. @param {MouseEvent} event */
  function spot({ clientX, clientY }) {
    const box = picture.getBoundingClientRect()
    const on = (/** @type {number} */ part, /** @type {number} */ whole) => Math.round(Math.max(0, Math.min(1, part)) * (whole - 1))
    return { x: on((clientX - box.left) / box.width, size.width), y: on((clientY - box.top) / box.height, size.height) }
  }
  /** Move the page. A picture that is higher than its place moves there first. @param {{ x: number, y: number }} at @param {number} byX @param {number} byY */
  function scroll(at, byX, byY) {
    const before = place.scrollTop
    place.scrollTop += byY
    const scale = size.width / picture.clientWidth
    const [deltaX, deltaY] = [Math.round(byX * scale), Math.round((byY - (place.scrollTop - before)) * scale)]
    if (deltaX !== 0 || deltaY !== 0) void send({ kind: 'wheel', ...at, deltaX, deltaY })
  }
  /** Where the last tap was, as a part of the picture's height. */
  let lastTap = 0
  /** @param {PointerEvent} event */
  function tap(event) {
    const at = spot(event)
    const box = place.getBoundingClientRect()
    const mark = h('i.tap')
    mark.style.left = `${event.clientX - box.left}px`
    mark.style.top = `${event.clientY - box.top + place.scrollTop}px`
    place.append(mark)
    setTimeout(() => mark.remove(), 500)
    lastTap = at.y / size.height
    buzz()
    void send({ kind: 'click', ...at })
  }

  /** The finger on the picture, or the mouse with its button held. @type {{ id: number, x: number, y: number, start: { x: number, y: number }, isHeld: boolean, hasMoved: boolean } | undefined} */
  let hand
  /** @param {NonNullable<typeof hand>} held */
  const hold = (held) => { held.isHeld = true; void send({ kind: 'down', ...held.start }) }
  picture.addEventListener('pointerdown', (/** @type {PointerEvent} */ event) => {
    if (hand !== undefined || event.button !== 0) return
    hand = { id: event.pointerId, x: event.clientX, y: event.clientY, start: spot(event), isHeld: false, hasMoved: false }
    picture.setPointerCapture(event.pointerId)
    if (isDragging) hold(hand)
  })
  picture.addEventListener('pointermove', (/** @type {PointerEvent} */ event) => {
    if (hand === undefined || event.pointerId !== hand.id) return
    const [byX, byY] = [event.clientX - hand.x, event.clientY - hand.y]
    if (!hand.isHeld && !hand.hasMoved && Math.hypot(byX, byY) < SLIP) return
    hand.hasMoved = true
    if (event.pointerType === 'mouse' && !hand.isHeld) hold(hand)
    if (hand.isHeld) void send({ kind: 'move', ...spot(event) })
    else scroll(hand.start, -byX, -byY)
    hand.x = event.clientX
    hand.y = event.clientY
  })
  const letGo = (/** @type {PointerEvent} */ event) => {
    if (hand === undefined || event.pointerId !== hand.id) return
    const { isHeld, hasMoved } = hand
    hand = undefined
    if (isHeld) void send({ kind: 'up', ...spot(event) })
    else if (!hasMoved && event.type === 'pointerup') tap(event)
  }
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) picture.addEventListener(name, letGo)
  // The right button of a mouse, and a long press on a phone.
  picture.addEventListener('contextmenu', (/** @type {MouseEvent} */ event) => {
    event.preventDefault()
    if (hand?.isHeld || isDragging) return
    hand = undefined
    void send({ kind: 'click', button: 'right', ...spot(event) })
  })
  picture.addEventListener('wheel', (/** @type {WheelEvent} */ event) => {
    event.preventDefault()
    // Some browsers count in lines instead of pixels.
    const unit = event.deltaMode === 0 ? 1 : 30
    scroll(spot(event), event.deltaX * unit, event.deltaY * unit)
  }, { passive: false })

  /** @param {Event} event */
  async function write(event) {
    event.preventDefault()
    const text = line.value
    if (text === '') return
    line.value = ''
    const scope = generation
    if (!(await send({ kind: 'text', text })) && scope === generation && line.value === '' && !closed) line.value = text
  }
  function goTo() {
    if (!tab || !isThere) return
    const scope = generation
    void ask({
      title: 'Go to an address',
      fields: [h('input', { type: 'text', name: 'url', inputmode: 'url', placeholder: 'example.com', 'aria-label': 'Address', required: true, autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false' })],
      action: 'Open',
      submit: async (form) => {
        const value = String(form.get('url')).trim()
        let url
        try { url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`) } catch { /* invalid */ }
        if (!url || /\s/.test(value) || url.username || url.password || /^(?!https?:)[a-z][a-z\d+.-]*:\/\//i.test(value)) throw new Error('Enter a valid web address without credentials.')
        if (closed || scope !== generation || !isThere) throw new Error('Another page came up. Look again.')
        await request('/api/browser/input', { tab, page, bot, ...(waiting ? { chat: waiting.sessionId } : {}), kind: 'navigate', url: url.href })
        void look()
      },
    })
  }

  const seen = () => {
    clearTimeout(timer)
    if (document.visibilityState === 'visible') void findNeed().then(look)
    else frame?.abort()
  }
  const offs = ['sentinel:approval-requested', 'sentinel:approval-resolved', 'online'].map(name => live.on(name, seen))
  document.addEventListener('visibilitychange', seen)
  // Her page takes the size of the room that is left, so what she needs has to stand there first.
  void findNeed().then(look)
  return { el, close() {
    closed = true
    clearInput()
    for (const controller of requests) controller.abort()
    clearTimeout(timer)
    strip?.close()
    resized.disconnect()
    document.removeEventListener('visibilitychange', seen)
    for (const off of offs) off()
  } }
}

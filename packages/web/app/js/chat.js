/** The Chat screen. */

import { OfflineError, SignedOutError, call, db, load, newKey, timeZone } from './api.js'
import { helperOf, home, loadHome, manageChat, onHome, placeOf } from './chats.js'
import { computerStrip } from './computers.js'
import { buzz, h, icon, iconButton, say, toast } from './dom.js'
import { face, herName, setMood } from './face.js'
import { currentLang, t } from './i18n.js'
import { jobLine } from './jobs.js'
import { correct } from './learned.js'
import * as live from './live.js'
import { BLOCK_MS, browserSpeechCtor, openMic, toWav } from './mic.js'
import { bar } from './parts.js'
import { plainAnswer } from './plain-answer.js'
import { questionCard } from './questions.js'
import { createTurn, ownerBubble, renderMessages } from './turn.js'
import { startCall } from './voice-call.js'

const MAX_FILE = 6_000_000
const STARTERS = [
  'What can you do for me?',
  'Remember that I like short answers',
  'Every weekday at 8, tell me what I planned for the day',
]

export function chatScreen() {
  const params = new URLSearchParams(location.search)
  const sessionId = params.get('chat') || `app-${newKey().slice(0, 12)}`
  // The address names the chat from the start, so that a reload and "back" find it.
  if (!params.has('chat')) history.replaceState(history.state, '', `/?chat=${sessionId}`)
  const withHelper = /^app-with-(.+?)--/.exec(sessionId)?.[1] ?? ''
  /** @type {any[]} */
  let messages = []
  /** What she learned in this chat. @type {any[]} */
  let learned = []
  let hasMore = false
  let isAnswering = false
  /** @type {{ runId: string, turn: any, bubble: any, stream: EventSource } | undefined} */
  let running
  /** @type {any[]} */
  let queued = []
  /** @type {any[]} */
  let files = []
  /** The id of the message that the next one replaces. */
  let replaces = 0
  let isKeyMissing = false
  /** The helper that this chat is with, if it isn't her. */
  let helper = helperOf(withHelper)?.name ?? ''
  let closed = false
  let loadCount = 0
  const offs = /** @type {(() => void)[]} */ ([])

  // ── Parts of the screen ──────────────────────────────────────────────────
  const title = h('b', { dir: 'auto' }, helper || herName())
  const status = h('small', { role: 'status' }, '')
  let herFace = face(38, helperOf(withHelper)?.look)
  const who = h('a.who', { href: withHelper === '' ? '/nyx' : `/helpers?id=${encodeURIComponent(withHelper)}`, data: { nav: '1' } }, herFace, h('span.main', {}, title, status))
  const saved = h('div.thread.saved')
  const now = h('div.thread.now')
  /** What a goal that began here has to ask before a step. */
  const asks = h('div.thread.now')
  const scroller = h('div.messages', { tabindex: -1, 'aria-label': 'Messages' }, saved, now, asks)
  const input = h('textarea', {
    rows: 1,
    placeholder: `Message ${helper || herName()}`,
    'aria-label': `Message ${helper || herName()}`,
    oninput: () => { resize(); offerNames() },
    onkeydown: (/** @type {KeyboardEvent} */ event) => {
      // On a phone, Enter makes a new line and the button sends.
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing || !matchMedia('(pointer: fine)').matches) return
      event.preventDefault()
      void send()
    },
    onpaste: (/** @type {ClipboardEvent} */ event) => {
      const pasted = [...event.clipboardData?.files ?? []]
      if (pasted.length === 0) return
      event.preventDefault()
      void addFiles(pasted)
    },
  })
  const picker = h('input', { type: 'file', multiple: true, hidden: true, accept: 'image/*,.pdf,.docx,.xlsx,.pptx,.txt,.md,.csv,.json', onchange: () => { void addFiles([...picker.files]); picker.value = '' } })
  const editRow = h('div.editing', { hidden: true }, icon('edit'), h('span', {}, 'Changing your last message'), h('button.icon', { type: 'button', 'aria-label': 'Leave it as it was', onclick: () => { leaveEdit(); input.value = ''; resize() } }, icon('close')))
  const fileRow = h('div.files', { hidden: true })
  const nameRow = h('div.names', { hidden: true, role: 'group', 'aria-label': 'Your helpers' })
  const mic = iconButton('mic', 'Dictate', () => { void dictate() })
  const sendButton = h('button.icon.send', { type: 'button', 'aria-label': 'Send', title: 'Send', onclick: () => { if (sendButton.classList.contains('stop')) void stop(); else void send() } }, icon('send'))
  const moreButton = iconButton('more', 'More about this chat', () => { void manageChat(home.chats.find(chat => chat.id === sessionId) ?? { id: sessionId, title: helper || herName() }) })
  moreButton.hidden = true
  const down = iconButton('back', 'To the newest message', () => { stick = true; scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }) }, '.round.down')
  down.hidden = true
  const top = bar({ title: who, back: '/', right: [iconButton('phone', 'Voice call', () => { startCall(sessionId).catch(say) }), moreButton] })
  const box = h('div.box', {}, editRow, fileRow, nameRow, h('div.line', {}, iconButton('plus', 'Add a file', () => picker.click()), input, mic, sendButton))
  /** In place of the field in a chat where she works alone. */
  const alone = h('p.note.center', {}, h('a', { href: '/activity', data: { nav: '1' } }, 'This is work of her own. What she needs from you stands under Activity.'))
  const computer = computerStrip(sessionId)
  const el = h('div.talk', {
    ondragover: (/** @type {DragEvent} */ event) => event.preventDefault(),
    ondrop: (/** @type {DragEvent} */ event) => { event.preventDefault(); void addFiles([...event.dataTransfer?.files ?? []]) },
  },
  top, scroller,
  computer.el,
  h('div.composer', {}, down, box, picker))

  // ── Following the conversation ───────────────────────────────────────────
  const isAtEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80
  let stick = true
  scroller.addEventListener('scroll', () => {
    stick = isAtEnd()
    down.hidden = stick || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 400
    top.classList.toggle('scrolled', scroller.scrollTop > 8)
  }, { passive: true })
  const sizes = new ResizeObserver(() => { if (stick) scroller.scrollTop = scroller.scrollHeight })
  sizes.observe(now)
  sizes.observe(saved)

  function showState() {
    const waiting = scroller.querySelector('.question:not(.answered)') !== null
    const isBusy = running !== undefined
    setMood(herFace, waiting ? 'attention' : !isBusy ? 'idle' : now.querySelector('.step[data-state=running]') === null ? 'thinking' : 'working', withHelper === '' ? undefined : { id: withHelper, name: helper })
    status.textContent = t(!live.isOnline ? 'Offline' : placeOf(sessionId) ? `From ${placeOf(sessionId)}` : home.chats.find(chat => chat.id === sessionId)?.title ?? (withHelper !== '' ? 'Your helper' : 'New chat'))
    const canSend = input.value.trim() !== '' || files.length > 0
    const showStop = isBusy && !canSend
    sendButton.classList.toggle('stop', showStop)
    sendButton.replaceChildren(icon(showStop ? 'stop' : 'send'))
    sendButton.setAttribute('aria-label', t(showStop ? 'Stop' : 'Send'))
    sendButton.title = t(showStop ? 'Stop' : 'Send')
    // An empty field needs no button for sending, so the microphone stands alone there.
    sendButton.hidden = !isBusy && !canSend
  }

  function resize() {
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, innerHeight * 0.38)}px`
    sessionStorage.setItem(`nyx.draft.${sessionId}`, input.value)
    showState()
  }

  function showMessages() {
    saved.replaceChildren(
      ...(hasMore ? [h('button.small.older', { type: 'button', onclick: loadOlder }, 'Show earlier messages')] : []),
      ...renderMessages(messages, isAnswering || placeOf(sessionId) ? { helper: withHelper } : {
        helper: withHelper,
        onEdit: (message, words) => {
          replaces = message.id
          editRow.hidden = false
          input.value = words
          resize()
          input.focus()
        },
        onAgain: (message, words) => { replaces = message.id; void send(words || 'Please look at this.') },
        ...(withHelper !== '' ? {} : { learned, onCorrect: messageId => { void correct(sessionId, messageId, refresh) } }),
      }),
    )
  }

  async function showWaiting() {
    const mine = (await db.outbox()).filter((/** @type {any} */ message) => message.sessionId === sessionId)
    if (closed) return
    for (const old of now.querySelectorAll('.waiting')) old.remove()
    for (const run of queued) now.append(Object.assign(ownerBubble(run.message, [], h('div.state', {}, 'She reads this next')), { className: 'mine waiting' }))
    for (const message of mine) {
      const label = message.problem ?? (live.isOnline ? 'Sending' : 'Will send when you\'re back online')
      now.append(Object.assign(ownerBubble(message.text, message.attachments.map((/** @type {any} */ file) => file.filename), h('div.state', {}, label,
        message.problem === undefined ? '' : h('button.small', { type: 'button', onclick: () => { void retry(message) } }, 'Try again'),
        h('button.small.plain', { type: 'button', onclick: async () => { await db.dropFromOutbox(message.clientKey); await showWaiting() } }, 'Remove'))), { className: 'mine waiting' }))
    }
    if (messages.length === 0 && now.childElementCount === 0) now.append(welcome())
    else now.querySelector('.empty')?.remove()
  }

  function welcome() {
    const look = helperOf(withHelper)
    const job = jobLine(look?.job ?? '')
    return h('div.empty.waiting', {}, face(120, look?.look), h('h2', {}, `Hi, I'm ${helper || herName()}`),
      isKeyMissing ? h('p', {}, 'Before I can answer, I need a key for an AI model.') : h('p', { dir: 'auto' }, job === '' ? t('Ask me something, or give me something to do.') : job.length > 160 ? `${job.slice(0, 150).replace(/\s+\S*$/, '')}…` : job),
      isKeyMissing ? h('a.button.primary', { href: '/settings?page=model', data: { nav: '1' } }, 'Add a key')
        : look !== undefined ? '' : h('div.starters', {}, STARTERS.map(text => h('button', { type: 'button', onclick: () => { input.value = t(text); resize(); input.focus() } }, text))))
  }

  function leaveEdit() {
    replaces = 0
    editRow.hidden = true
  }

  /** Read the conversation again and join the answer that is being written. */
  async function refresh() {
    const count = loadCount += 1
    const id = sessionId
    try {
      await load(`/api/conversation?sessionId=${encodeURIComponent(id)}`, (data, fresh) => {
        if (closed || count !== loadCount || id !== sessionId) return
        messages = data.messages
        hasMore = data.hasMore
        learned = data.learned ?? []
        isAnswering = data.openRuns.length > 0
        isKeyMissing = data.isKeyMissing === true
        helper = data.helper ?? ''
        if (data.isHersAlone === true) box.replaceWith(alone)
        showName()
        if (!fresh) { showMessages(); return }
        showAsks(data.questions ?? [])
        const [first, ...others] = data.openRuns
        queued = others.filter((/** @type {any} */ run) => run.status === 'queued')
        if (running !== undefined && running.runId === first?.runId) {
          // The stream shows this turn already. Its message is the last saved one.
          showMessages()
          return
        }
        leaveRun()
        now.replaceChildren()
        showMessages()
        if (first !== undefined) join(first)
        else if (data.problem) {
          const turn = createTurn({ onRetry: () => { void send('Please try again.') } })
          turn.fail(describeProblem(data.problem))
          now.append(turn.el)
        }
      })
    } catch (error) {
      if (!(error instanceof OfflineError)) say(error)
    }
    if (count !== loadCount) return
    await showWaiting()
    showState()
  }

  /** @param {any[]} questions */
  function showAsks(questions) {
    const known = new Set()
    for (const card of asks.querySelectorAll('.question:not(.answered)')) {
      if (questions.some(({ code }) => card.id === `question-${code}`)) known.add(card.id)
      else card.remove()
    }
    asks.append(...questions.filter(({ code }) => !known.has(`question-${code}`)).map(questionCard))
  }

  // After an @: the helpers whose name begins like that. They answer in this chat.
  function offerNames() {
    const [, begun] = withHelper !== '' ? [] : /(?:^|\s)@(\S*)$/u.exec(input.value.slice(0, input.selectionStart)) ?? []
    const fitting = begun === undefined ? [] : home.helpers.filter(({ name }) => name.toLowerCase().startsWith(begun.toLowerCase())).slice(0, 6)
    nameRow.hidden = fitting.length === 0
    nameRow.replaceChildren(...fitting.map(({ name, look }) => h('button.small', { type: 'button', onclick: () => {
      const end = input.selectionStart - (begun ?? '').length
      input.value = `${input.value.slice(0, end)}${name} ${input.value.slice(input.selectionStart).trimStart()}`
      nameRow.hidden = true
      resize()
      input.focus()
    } }, face(22, look), h('span', { dir: 'auto' }, name))))
  }

  function showName() {
    title.textContent = helper || herName()
    input.placeholder = t(`Message ${helper || herName()}`)
    input.setAttribute('aria-label', input.placeholder)
    const look = helperOf(withHelper)?.look
    if (look !== undefined && herFace.dataset.hers !== undefined) {
      const next = face(38, look)
      herFace.replaceWith(next)
      herFace = next
    }
    moreButton.hidden = messages.length === 0
    showState()
  }

  function leaveRun() {
    running?.stream.close()
    running = undefined
  }

  /** @param {any} run */
  function join(run) {
    const again = { onRetry: () => { void send('Please try again.') } }
    let turn = createTurn(again)
    const turns = [turn]
    const bubble = run.baseMessageId === undefined ? ownerBubble(run.message) : undefined
    const pulse = h('span.writing', { 'aria-label': 'Working on it' })
    const quiet = h('p.note', { role: 'status', hidden: true }, 'The AI model has been quiet for a while. It may be busy. You can stop and try again.')
    if (bubble !== undefined) now.append(bubble)
    now.append(turn.el, pulse, quiet)
    /** Something else stands between what she said and what she says next. @param {HTMLElement[]} between */
    const goOnBelow = (...between) => {
      turn.finish()
      if (turn.isEmpty) turn.el.remove()
      turn = createTurn(again)
      turns.push(turn)
      pulse.before(...between, turn.el)
    }
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let quietTimer
    /** A step of hers may take long. Only silence between the steps means that the model says nothing. @param {boolean} isWaiting */
    const listenForSilence = (isWaiting) => {
      clearTimeout(quietTimer)
      quiet.hidden = true
      if (isWaiting) quietTimer = setTimeout(() => { quiet.hidden = false }, 40_000)
    }
    let steps = 0
    listenForSilence(true)
    const stream = new EventSource(`/api/runs/stream?id=${encodeURIComponent(run.runId)}`)
    const mine = running = { runId: run.runId, turn, bubble, stream }
    const listen = (/** @type {string} */ name, /** @type {(data: any) => void} */ handle) => {
      stream.addEventListener(name, (/** @type {any} */ event) => {
        if (running !== mine) return
        if (name === 'tool-start') steps += 1
        if (name === 'tool-end') steps -= 1
        listenForSilence(steps <= 0 && !['approval', 'answered', 'news', 'end'].includes(name))
        if (name !== 'news' && name !== 'approval-resolved') pulse.hidden = name === 'answered'
        handle(JSON.parse(event.data))
        showState()
      })
    }
    listen('session', (event) => { if (event.teammateId !== withHelper) turn.by(event.teammateId) })
    // What the owner wrote while she worked, at the place where she read it.
    listen('owner-wrote', (event) => {
      queued = queued.filter(other => other.runId !== event.runId)
      for (const old of now.querySelectorAll('.waiting')) old.remove()
      goOnBelow(ownerBubble(event.message, event.files, h('div.state', {}, 'She has read this')))
      void showWaiting()
    })
    // An answer stands, though a step still goes on or waits for a yes.
    listen('answered', () => goOnBelow())
    listen('news', (event) => {
      const news = createTurn()
      news.by(event.helperId)
      news.addText(event.text)
      news.finish()
      goOnBelow(news.el)
    })
    listen('text-delta', event => turn.addText(event.delta))
    listen('thinking-delta', event => turn.addThought(event.delta))
    listen('tool-start', event => turn.startStep(event.call))
    // News may have come below a step that waits for a yes.
    listen('tool-end', (event) => { for (const each of turns) each.endStep(event.call.id, event.output, event.ok, event.blocked) })
    listen('approval', event => { turn.ask(event.approval); stick = true })
    listen('approval-resolved', (event) => { for (const each of turns) each.answered(event.code, event.status) })
    // She was started again in the middle of the answer. What came before is saved, or will be written again.
    listen('resumed', () => { if (turns.length > 1 || !turn.isEmpty) { leaveRun(); void refresh() } })
    let problem = ''
    listen('failed', event => {
      if (event.status === 'interrupted') return
      problem = event.status === 'stopped' ? '' : describeProblem(event.error)
    })
    listen('end', () => {
      stream.close()
      running = undefined
      pulse.remove()
      quiet.remove()
      turn.finish()
      if (turn.isEmpty && problem === '') turn.el.remove()
      if (problem !== '') turn.fail(problem)
      if (problem === '') void refresh()
      else { void showWaiting(); showState() }
      void loadHome()
    })
    stream.onerror = () => {
      // The browser connects again by itself and goes on from the last event. Only a refusal ends the stream.
      if (stream.readyState === EventSource.CLOSED && running === mine) { leaveRun(); setTimeout(() => { if (!closed) void refresh() }, 1500) }
    }
    showState()
  }

  async function loadOlder() {
    const top = scroller.scrollHeight - scroller.scrollTop
    try {
      const older = await call(`/api/conversation?sessionId=${encodeURIComponent(sessionId)}&before=${messages[0].id}`)
      messages = [...older.messages, ...messages]
      hasMore = older.hasMore
      stick = false
      showMessages()
      scroller.scrollTop = scroller.scrollHeight - top
    } catch (error) {
      say(error)
    }
  }

  // ── Sending ──────────────────────────────────────────────────────────────
  /** @param {string} [text] */
  async function send(text) {
    const words = text ?? input.value.trim()
    if (words === '' && files.length === 0) return
    if (text === undefined && files.length === 0 && await answered(words)) return
    buzz()
    const message = { clientKey: newKey(), sessionId, text: words, attachments: text === undefined ? files : [], createdAt: Date.now(), timeZone: timeZone(), ...(replaces === 0 ? {} : { replaces }) }
    if (replaces !== 0) {
      // The old message and its answer go now, so that nothing stands there twice.
      messages = messages.slice(0, messages.findIndex(item => item.id === replaces))
      leaveEdit()
      showMessages()
    }
    if (text === undefined) {
      input.value = ''
      files = []
      showFiles()
    }
    stick = true
    try {
      await db.addToOutbox(message)
    } catch {
      toast('This device has no room left, so the message was not kept.')
      return
    }
    resize()
    await showWaiting()
    void flush()
  }

  /**
   * A plain "yes" or "no" answers the question on the screen. It has to be the only one, and has stood there long
   * enough to be read, so that a "yes" to something else never approves a step.
   * @param {string} words
   */
  async function answered(words) {
    const decision = plainAnswer(words)
    const open = [...scroller.querySelectorAll('.question:not(.answered)')]
    if (decision === undefined || open.length === 0) return false
    const [card] = open
    // She may ask something else below an older card, or ask in words while a mail waits. Then the "yes" is for her words.
    const last = [...scroller.querySelectorAll('.hers')].at(-1)
    const asksInWords = card.classList.contains('draft') && [...last?.querySelectorAll('.md') ?? []].at(-1)?.textContent?.trim().endsWith('?') === true
    if (last === undefined || !last.contains(card) || asksInWords) return false
    const place = card.getBoundingClientRect()
    const view = scroller.getBoundingClientRect()
    const isSeen = place.bottom > view.top + 40 && place.top < view.bottom - 40 && Date.now() - card.shownAt > 1500
    if (open.length > 1 || !isSeen) {
      card.scrollIntoView({ block: 'center' })
      toast(open.length > 1 ? 'She asks more than one thing. Please press a button for each.' : 'Please look at her question first.')
      return true
    }
    input.value = ''
    resize()
    await card.answer(decision)
    showState()
    return true
  }

  /** @param {any} message */
  async function retry(message) {
    const { problem: _problem, ...clean } = message
    await db.addToOutbox(clean)
    await flush()
  }

  const nextOut = async () => (await db.outbox()).filter((/** @type {any} */ message) => message.problem === undefined)

  let flushing = false
  let flushAgain = false
  /** Send what waits, in the order in which it was written. */
  async function flush() {
    // A message can come while the last ones are on their way. The list is read again for it.
    if (flushing) { flushAgain = true; return }
    flushing = true
    try {
      for (let [message] = await nextOut(); message !== undefined; [message] = await nextOut()) {
        try {
          await call('/api/messages', message)
          await db.dropFromOutbox(message.clientKey)
        } catch (error) {
          if (error instanceof SignedOutError) return
          if (error instanceof OfflineError) {
            const worker = /** @type {any} */ (await navigator.serviceWorker?.getRegistration())
            await worker?.sync?.register('nyx-outbox').catch(() => undefined)
            if (!closed && live.isOnline) setTimeout(() => { if (!closed) void flush() }, 3000)
            break
          }
          await db.addToOutbox({ ...message, problem: error instanceof Error ? error.message : String(error) })
        }
      }
    } finally {
      flushing = false
    }
    if (flushAgain) {
      flushAgain = false
      await flush()
    } else if (!closed) await refresh()
  }

  async function stop() {
    if (running === undefined) return
    try {
      await call('/api/runs/stop', { runId: running.runId })
    } catch (error) {
      say(error)
    }
  }

  /** @param {File[]} added */
  async function addFiles(added) {
    for (const file of added.slice(0, 10 - files.length)) {
      try {
        files.push(await readFile(file))
      } catch (error) {
        say(error)
      }
    }
    showFiles()
    showState()
  }

  function showFiles() {
    fileRow.hidden = files.length === 0
    fileRow.replaceChildren(...files.map(file => h('span.file', {}, icon('file'), h('span', {}, file.filename),
      h('button.icon', { type: 'button', 'aria-label': `Remove ${file.filename}`, onclick: () => { files = files.filter(item => item !== file); showFiles(); showState() } }, icon('close')))))
  }

  // ── Dictation ────────────────────────────────────────────────────────────
  /** @type {(() => void) | undefined} */
  let stopDictation
  async function dictate() {
    if (stopDictation !== undefined) { stopDictation(); return }
    const SpeechCtor = browserSpeechCtor()
    const voiceState = await call('/api/nyx').then(data => data.voice).catch(() => ({ canListen: true }))
    if (!voiceState?.canListen) {
      if (SpeechCtor === undefined) {
        toast('Dictation needs an OpenAI or Gemini key, your own speech server, or a browser with built-in speech recognition.')
        return
      }
      const rec = new SpeechCtor()
      rec.continuous = true
      rec.interimResults = true
      rec.lang = currentLang() === 'zh' ? 'zh-CN' : (navigator.language || 'en-US')
      const base = input.value.trim()
      let committed = ''
      mic.classList.add('recording')
      mic.setAttribute('aria-label', t('Stop dictating'))
      const finish = () => {
        if (stopDictation === undefined) return
        stopDictation = undefined
        try { rec.stop() } catch { /* ignore */ }
        mic.classList.remove('recording')
        mic.setAttribute('aria-label', t('Dictate'))
        resize()
        input.focus()
      }
      stopDictation = finish
      rec.onresult = (/** @type {any} */ event) => {
        let interim = ''
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const item = event.results[i]
          const part = item?.[0]?.transcript ?? ''
          if (item?.isFinal) committed += part
          else interim += part
        }
        input.value = [base, (committed + interim).trim()].filter(Boolean).join(' ')
        resize()
      }
      rec.onerror = () => finish()
      rec.onend = () => finish()
      try {
        rec.start()
      } catch (error) {
        stopDictation = undefined
        mic.classList.remove('recording')
        mic.setAttribute('aria-label', t('Dictate'))
        say(error)
      }
      if (closed) finish()
      return
    }
    /** @type {Float32Array[]} */
    const blocks = []
    let closeMic
    stopDictation = () => undefined
    try {
      closeMic = await openMic((block) => {
        blocks.push(block)
        // Longer recordings are too large to send.
        if (blocks.length * BLOCK_MS > 170_000) stopDictation?.()
      })
    } catch (error) {
      stopDictation = undefined
      say(error)
      return
    }
    mic.classList.add('recording')
    mic.setAttribute('aria-label', t('Stop dictating'))
    stopDictation = async () => {
      stopDictation = undefined
      closeMic()
      mic.classList.remove('recording')
      mic.setAttribute('aria-label', t('Dictate'))
      if (closed || blocks.length * BLOCK_MS < 300) return
      mic.disabled = true
      try {
        const { text } = await call('/api/voice/transcribe', { audio: toWav(blocks), mimeType: 'audio/wav' })
        input.value = [input.value.trim(), text].filter(Boolean).join(' ')
        resize()
        input.focus()
      } catch (error) {
        say(error)
      }
      mic.disabled = false
    }
    if (closed) stopDictation()
  }

  // ── Start ────────────────────────────────────────────────────────────────
  if (window.nyxDesktop !== undefined) {
    // The shortcut opened her, so the owner wants to write.
    const write = () => { if (document.querySelector('dialog[open]') === null) input.focus() }
    addEventListener('nyx:shown', write)
    offs.push(() => removeEventListener('nyx:shown', write))
  }
  offs.push(
    live.on('agent:run', (run) => {
      // Another device wrote something, or the next message has its turn.
      if (run.sessionId === sessionId && run.parentId === '' && run.id !== running?.runId && run.status !== 'queued') void refresh()
    }),
    live.on('agent:news', (news) => { if (news.sessionId === sessionId && running === undefined) void refresh() }),
    live.on('sentinel:approval-requested', (question) => { if (question.sessionId.startsWith('goal:')) void refresh() }),
    live.on('sentinel:approval-resolved', ({ code, status: how }) => { /** @type {any} */ (asks.querySelector(`#question-${CSS.escape(code)}`))?.close?.(how); showState() }),
    live.on('online', (online) => {
      if (online) {
        // What was written while the line was down, or before it stood.
        void refresh()
        void flush()
      }
      void showWaiting()
      showState()
    }),
  )
  input.value = sessionStorage.getItem(`nyx.draft.${sessionId}`) ?? ''
  offs.push(onHome(showName), () => computer.close())
  void refresh()
  requestAnimationFrame(resize)
  if (sessionStorage.getItem('nyx.send') === sessionId) {
    // Written on the home screen and sent there.
    sessionStorage.removeItem('nyx.send')
    void send()
  } else if (matchMedia('(pointer: fine)').matches) queueMicrotask(() => input.focus())
  if (params.get('shared')) {
    void db.takeShared().then(async (/** @type {any[]} */ items) => {
      input.value = items.map(item => item.text).filter(Boolean).join('\n')
      await addFiles(items.flatMap(item => item.files))
      resize()
    })
  }
  if (!params.has('chat') && params.has('call')) {
    // "Talk" on the icon of the phone's app. The app ends all listening when a page has loaded, so the call begins after that.
    const ring = () => { if (!closed) startCall(sessionId).catch(say) }
    if (document.readyState === 'complete') ring()
    else addEventListener('load', ring, { once: true })
  }
  showState()

  return {
    el,
    close() {
      closed = true
      leaveRun()
      stopDictation?.()
      sizes.disconnect()
      for (const off of offs) off()
    },
  }
}

/** What went wrong with the AI model comes from the server in plain words already. @param {string} error */
function describeProblem(error) {
  if (/budget|spending limit/i.test(error)) return 'Today\'s spending limit is reached.'
  return /^[A-Z].*[.!?]$/s.test(error) && !/HTTP \d|Error:|[{}]/.test(error) ? error : `That didn't work. ${error.slice(0, 200)}`
}

/** @param {Blob} blob @returns {Promise<string>} */
const toBase64 = blob => new Promise((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
  reader.onerror = () => reject(reader.error)
  reader.readAsDataURL(blob)
})

/** @param {File} file */
async function readFile(file) {
  if (file.type.startsWith('image/')) {
    // Photos from a phone are far larger than a model needs. This also drops the place where they were taken.
    const picture = await createImageBitmap(file).catch(() => undefined)
    if (picture === undefined) throw new Error(`"${file.name}" can't be read as a picture.`)
    const scale = Math.min(1, 1600 / Math.max(picture.width, picture.height))
    const canvas = Object.assign(document.createElement('canvas'), { width: Math.round(picture.width * scale), height: Math.round(picture.height * scale) })
    canvas.getContext('2d')?.drawImage(picture, 0, 0, canvas.width, canvas.height)
    const kind = file.type === 'image/png' ? 'image/png' : 'image/jpeg'
    const small = await new Promise((/** @type {(value: Blob | null) => void} */ resolve) => { canvas.toBlob(resolve, kind, 0.85) })
    if (small === null) throw new Error(`"${file.name}" can't be read as a picture.`)
    return { kind: 'image', mimeType: kind, dataBase64: await toBase64(small), filename: file.name || 'Picture' }
  }
  if (file.size > MAX_FILE) throw new Error(`"${file.name}" is too large. Files can have up to 6 MB.`)
  return { kind: 'document', mimeType: file.type || 'application/octet-stream', dataBase64: await toBase64(file), filename: file.name }
}

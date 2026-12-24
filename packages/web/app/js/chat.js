/** The Chat screen. */

import { OfflineError, SignedOutError, call, db, load, newKey, timeZone } from './api.js'
import { ask, h, icon, iconButton, toast, when } from './dom.js'
import { face, herName, setMood } from './face.js'
import { currentLang, t } from './i18n.js'
import * as live from './live.js'
import { BLOCK_MS, browserSpeechCtor, openMic, toWav } from './mic.js'
import { plainAnswer } from './plain-answer.js'
import { createTurn, ownerBubble, renderMessages } from './turn.js'
import { startCall } from './voice-call.js'

const MAX_FILE = 6_000_000
const STARTERS = [
  'What can you do for me?',
  'Remember that I like short answers',
  'Every weekday at 8, tell me what I planned for the day',
]

/** Conversations that belong to her own jobs. They show on the Activity screen. */
const isOwnTalk = (/** @type {any} */ session) => session.audience === 'private' && !/^(mission|event|a2a|tm|grp|job):|:sub:/.test(session.id)

/** @param {string} id */
export function placeOf(id) {
  if (id.startsWith('tg:') || id.startsWith('room:tg:')) return 'Telegram'
  const app = /^(?:room:)?(slack|discord|feishu|wa):/.exec(id)?.[1]
  return app === 'wa' ? 'WhatsApp' : app === undefined ? '' : app.charAt(0).toUpperCase() + app.slice(1)
}

export function chatScreen() {
  const params = new URLSearchParams(location.search)
  let sessionId = params.get('new') ? `app-${newKey().slice(0, 12)}` : params.get('chat') ?? sessionStorage.getItem('nyx.chat') ?? ''
  /** @type {any[]} */
  let sessions = []
  /** @type {any[]} */
  let messages = []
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
  let helper = ''
  let closed = false
  let loadCount = 0
  const offs = /** @type {(() => void)[]} */ ([])

  // ── Parts of the screen ──────────────────────────────────────────────────
  const title = h('h1', {}, herName())
  const status = h('p', { role: 'status' }, '')
  const herFace = face(38)
  const saved = h('div.thread.saved')
  const now = h('div.thread.now')
  const scroller = h('div.messages', { tabindex: -1 }, saved, now)
  const list = h('nav.list', { 'aria-label': 'Chats' })
  const drawer = h('div.chats', {},
    h('button.shade', { type: 'button', 'aria-label': 'Close the list', onclick: () => drawer.classList.remove('open') }),
    h('div.drawer', {},
      h('div.top', {},
        h('button', { type: 'button', onclick: startNew }, 'New chat'),
        h('input', { type: 'search', placeholder: 'Search your chats', 'aria-label': 'Search your chats', oninput: search })),
      list))
  const input = h('textarea', {
    rows: 1,
    placeholder: `Message ${herName()}`,
    'aria-label': `Message ${herName()}`,
    oninput: resize,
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
  const mic = iconButton('mic', 'Dictate', () => { void dictate() })
  const sendButton = h('button.icon.send', { type: 'button', 'aria-label': 'Send', title: 'Send', onclick: () => { if (sendButton.classList.contains('stop')) void stop(); else void send() } }, icon('send'))
  const talk = h('div.talk', {
    ondragover: (/** @type {DragEvent} */ event) => event.preventDefault(),
    ondrop: (/** @type {DragEvent} */ event) => { event.preventDefault(); void addFiles([...event.dataTransfer?.files ?? []]) },
  },
  h('header', {}, herFace, h('div.who', {}, title, status), iconButton('phone', 'Voice call', talkToHer), iconButton('plus', 'New chat', startNew), iconButton('menu', 'Your chats', () => { drawer.classList.add('open') }, '.menu-button')),
  scroller,
  h('div.composer', {}, h('div.box', {}, editRow, fileRow, input, h('div.row', {}, iconButton('clip', 'Add a file', () => picker.click()), mic, h('span.grow'), sendButton)), picker))
  const el = h('div.chat', {}, drawer, talk)

  // ── Following the conversation ───────────────────────────────────────────
  const isAtEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80
  let stick = true
  scroller.addEventListener('scroll', () => { stick = isAtEnd() })
  const sizes = new ResizeObserver(() => { if (stick) scroller.scrollTop = scroller.scrollHeight })
  sizes.observe(now)
  sizes.observe(saved)

  function showState() {
    const waiting = scroller.querySelector('.question:not(.answered)') !== null
    const isBusy = running !== undefined
    setMood(herFace, waiting ? 'attention' : isBusy ? 'thinking' : 'idle')
    status.textContent = t(!live.isOnline ? 'Offline. You can read, and write for later.' : waiting ? 'Waiting for your answer' : isBusy ? 'Working on it' : placeOf(sessionId) ? `From ${placeOf(sessionId)}` : helper !== '' ? `${helper}, a helper` : 'Here for you')
    const canSend = input.value.trim() !== '' || files.length > 0
    const showStop = isBusy && !canSend
    sendButton.classList.toggle('stop', showStop)
    sendButton.replaceChildren(icon(showStop ? 'stop' : 'send'))
    sendButton.setAttribute('aria-label', t(showStop ? 'Stop' : 'Send'))
    sendButton.title = t(showStop ? 'Stop' : 'Send')
    sendButton.disabled = !isBusy && !canSend
  }

  function resize() {
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, innerHeight * 0.38)}px`
    if (sessionId !== '') sessionStorage.setItem(`nyx.draft.${sessionId}`, input.value)
    showState()
  }

  function showMessages() {
    saved.replaceChildren(
      ...(hasMore ? [h('button.small.older', { type: 'button', onclick: loadOlder }, 'Show earlier messages')] : []),
      ...renderMessages(messages, isAnswering || placeOf(sessionId) ? {} : {
        onEdit: (message, words) => {
          replaces = message.id
          editRow.hidden = false
          input.value = words
          resize()
          input.focus()
        },
        onAgain: (message, words) => { replaces = message.id; void send(words || 'Please look at this.') },
      }),
    )
  }

  async function showWaiting() {
    const mine = (await db.outbox()).filter((/** @type {any} */ message) => message.sessionId === sessionId)
    if (closed) return
    for (const old of now.querySelectorAll('.waiting')) old.remove()
    for (const run of queued) now.append(Object.assign(ownerBubble(run.message, [], h('div.state', {}, 'Next')), { className: 'mine waiting' }))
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
    return h('div.empty.waiting', {}, face(92), h('h2', {}, `Hi, I'm ${helper || herName()}`), !isKeyMissing ? h('p', {}, 'Ask me something, or give me something to do.') : h('p', {}, 'Before I can answer, I need a key for an AI model. ', h('a', { href: '/nyx?go=ai-model', data: { nav: '1' } }, 'Add it here')),
      h('div.starters', {}, STARTERS.map(text => h('button', { type: 'button', onclick: () => { input.value = text; resize(); input.focus() } }, text))))
  }

  function leaveEdit() {
    replaces = 0
    editRow.hidden = true
  }

  /** Read the conversation again and join the answer that is being written. */
  async function refresh() {
    const count = loadCount += 1
    const id = sessionId
    if (id === '') { messages = []; hasMore = false; showMessages(); await showWaiting(); showState(); return }
    try {
      await load(`/api/conversation?sessionId=${encodeURIComponent(id)}`, (data, fresh) => {
        if (closed || count !== loadCount || id !== sessionId) return
        messages = data.messages
        hasMore = data.hasMore
        isAnswering = data.openRuns.length > 0
        isKeyMissing = data.isKeyMissing === true
        helper = data.helper ?? ''
        input.placeholder = `Message ${helper || herName()}`
        input.setAttribute('aria-label', input.placeholder)
        if (!fresh) { showMessages(); return }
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
      if (!(error instanceof OfflineError)) toast(error instanceof Error ? error.message : String(error))
    }
    if (count !== loadCount) return
    await showWaiting()
    showState()
  }

  function leaveRun() {
    running?.stream.close()
    running = undefined
  }

  /** @param {any} run */
  function join(run) {
    const turn = createTurn({ onRetry: () => { void send('Please try again.') } })
    const bubble = run.baseMessageId === undefined ? ownerBubble(run.message) : undefined
    const pulse = h('span.writing', { 'aria-label': 'Nyx is working' })
    if (bubble !== undefined) now.append(bubble)
    now.append(turn.el, pulse)
    const stream = new EventSource(`/api/runs/stream?id=${encodeURIComponent(run.runId)}`)
    const mine = running = { runId: run.runId, turn, bubble, stream }
    const listen = (/** @type {string} */ name, /** @type {(data: any) => void} */ handle) => {
      stream.addEventListener(name, (/** @type {any} */ event) => {
        if (running !== mine) return
        handle(JSON.parse(event.data))
        showState()
      })
    }
    listen('text-delta', event => turn.addText(event.delta))
    listen('thinking-delta', event => turn.addThought(event.delta))
    listen('tool-start', event => turn.startStep(event.call))
    listen('tool-end', event => turn.endStep(event.call.id, event.output, event.ok, event.blocked))
    listen('approval', event => { turn.ask(event.approval); stick = true })
    listen('approval-resolved', event => turn.answered(event.code, event.status))
    // She was started again in the middle of the answer. What came before is saved, or will be written again.
    listen('resumed', () => { if (!turn.isEmpty) { leaveRun(); void refresh() } })
    let problem = ''
    listen('failed', event => {
      if (event.status === 'interrupted') return
      problem = event.status === 'stopped' ? '' : describeProblem(event.error)
    })
    listen('end', () => {
      stream.close()
      running = undefined
      pulse.remove()
      turn.finish()
      if (problem !== '') turn.fail(problem)
      if (problem === '') void refresh()
      else { void showWaiting(); showState() }
      void loadSessions()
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
      toast(error instanceof Error ? error.message : String(error))
    }
  }

  // ── Sending ──────────────────────────────────────────────────────────────
  /** @param {string} [text] */
  async function send(text) {
    const words = text ?? input.value.trim()
    if (words === '' && files.length === 0) return
    if (text === undefined && files.length === 0 && await answered(words)) return
    if (sessionId === '') open(`app-${newKey().slice(0, 12)}`, false)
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
      toast(error instanceof Error ? error.message : String(error))
    }
  }

  /** @param {File[]} added */
  async function addFiles(added) {
    for (const file of added.slice(0, 10 - files.length)) {
      try {
        files.push(await readFile(file))
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error))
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
        toast(error instanceof Error ? error.message : String(error))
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
      toast(error instanceof Error ? error.message : String(error))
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
        toast(error instanceof Error ? error.message : String(error))
      }
      mic.disabled = false
    }
    if (closed) stopDictation()
  }

  function talkToHer() {
    if (sessionId === '') open(`app-${newKey().slice(0, 12)}`)
    startCall(sessionId).catch(error => toast(error instanceof Error ? error.message : String(error)))
  }

  // ── The list of chats ────────────────────────────────────────────────────
  async function loadSessions() {
    try {
      await load('/api/sessions', (data) => {
        if (closed) return
        sessions = data.sessions.filter(isOwnTalk)
        if (sessionId === '' && sessions[0] !== undefined) open(sessions[0].id)
        showSessions(sessions)
      })
    } catch {
      // The list stays as it is.
    }
  }

  /** @param {any[]} items */
  function showSessions(items) {
    const current = sessions.find(item => item.id === sessionId)
    title.textContent = current?.title && messages.length > 0 ? current.title : helper || herName()
    list.replaceChildren(...items.map(item => h(`div.chat-row${item.id === sessionId ? '.current' : ''}`, {},
      h('button.open', { type: 'button', 'aria-current': item.id === sessionId ? 'true' : undefined, onclick: () => { drawer.classList.remove('open'); open(item.id) } },
        h('b', {}, item.title), h('small', {}, [placeOf(item.id), when(item.updatedAt)].filter(Boolean).join(' · '))),
      iconButton('more', `More about "${item.title}"`, () => { void manage(item) }))))
    if (items.length === 0) list.append(h('p.none', {}, 'Nothing here yet.'))
  }

  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let searching
  function search(/** @type {any} */ event) {
    const query = event.target.value.trim()
    clearTimeout(searching)
    if (query === '') { showSessions(sessions); return }
    searching = setTimeout(async () => {
      const inTitle = sessions.filter(item => item.title.toLowerCase().includes(query.toLowerCase()))
      const { hits } = await call(`/api/sessions/search?q=${encodeURIComponent(query)}`).catch(() => ({ hits: [] }))
      const ids = new Set(hits.map((/** @type {any} */ hit) => hit.sessionId))
      showSessions([...inTitle, ...sessions.filter(item => ids.has(item.id) && !inTitle.includes(item))])
    }, 200)
  }

  /** @param {any} item */
  async function manage(item) {
    let next = ''
    const choose = (/** @type {string} */ what) => (/** @type {any} */ event) => { next = what; event.target.closest('dialog').close() }
    const done = await ask({
      title: 'This chat',
      fields: [
        h('label', { for: 'chat-name' }, 'Name'), h('input', { id: 'chat-name', type: 'text', name: 'title', maxlength: 100, value: item.title, required: true }),
        h('div.choices', {}, h('button', { type: 'button', onclick: choose('keep') }, 'Save as a file'), h('button.warn', { type: 'button', onclick: choose('delete') }, 'Delete')),
      ],
      action: 'Save the name',
      submit: async (form) => { item.title = (await call('/api/sessions/rename', { id: item.id, title: form.get('title') })).title },
    })
    if (done) showSessions(sessions)
    else if (next === 'delete') await remove(item)
    else if (next === 'keep') await saveAsFile(item).catch(error => toast(error instanceof Error ? error.message : String(error)))
  }

  /** The whole chat as a text file, made on this device. @param {any} item */
  async function saveAsFile(item) {
    /** @type {any[]} */
    let all = []
    for (let hasOlder = true; hasOlder;) {
      const part = await call(`/api/conversation?sessionId=${encodeURIComponent(item.id)}${all[0] === undefined ? '' : `&before=${all[0].id}`}`)
      all = [...part.messages, ...all]
      hasOlder = part.hasMore && part.messages.length > 0
    }
    const words = all.filter(message => message.role !== 'tool' && message.content.trim() !== '')
      .map(message => `**${message.role === 'user' ? 'You' : herName()}**, ${new Date(message.createdAt).toLocaleString()}\n\n${message.content.trim()}\n`)
    const address = URL.createObjectURL(new Blob([`# ${item.title}\n\n${words.join('\n')}`], { type: 'text/markdown' }))
    h('a', { href: address, download: `${item.title.replace(/[^\p{L}\p{N} _-]+/gu, '').trim().slice(0, 60) || 'Chat'}.md` }).click()
    setTimeout(() => URL.revokeObjectURL(address), 10_000)
  }

  /** @param {any} item */
  async function remove(item) {
    const done = await ask({
      title: 'Delete this chat?',
      about: `"${item.title}" will be gone from all your devices. What she remembered from it stays in her memory.`,
      action: 'Delete',
      danger: true,
      submit: async () => {
        const response = await fetch(`/api/sessions?id=${encodeURIComponent(item.id)}`, { method: 'DELETE' })
        if (!response.ok) throw new Error('That didn\'t work. Please try again.')
        await db.dropCache(`/api/conversation?sessionId=${encodeURIComponent(item.id)}`)
      },
    })
    if (!done) return
    sessions = sessions.filter(other => other.id !== item.id)
    if (item.id === sessionId) open(sessions[0]?.id ?? '')
    showSessions(sessions)
  }

  /** @param {string} id @param {boolean} [read] */
  function open(id, read = true) {
    sessionId = id
    if (id === '') sessionStorage.removeItem('nyx.chat')
    else sessionStorage.setItem('nyx.chat', id)
    history.replaceState(null, '', '/')
    input.value = sessionStorage.getItem(`nyx.draft.${id}`) ?? input.value
    if (!read) return
    leaveRun()
    leaveEdit()
    queued = []
    messages = []
    now.replaceChildren()
    saved.replaceChildren()
    stick = true
    void refresh().then(() => showSessions(sessions))
    resize()
  }

  function startNew() {
    drawer.classList.remove('open')
    input.value = ''
    open(`app-${newKey().slice(0, 12)}`)
    showSessions(sessions)
    if (matchMedia('(pointer: fine)').matches) input.focus()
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
      if (run.status === 'done') void loadSessions()
    }),
    live.on('online', (online) => {
      if (online) {
        // What was written while the line was down, or before it stood.
        if (sessionId !== '') void refresh()
        void flush()
      }
      void showWaiting()
      showState()
    }),
  )
  if (sessionId !== '') open(sessionId)
  void loadSessions().then(() => { if (sessionId === '') void refresh() })
  if (params.get('shared')) {
    void db.takeShared().then(async (/** @type {any[]} */ items) => {
      input.value = items.map(item => item.text).filter(Boolean).join('\n')
      await addFiles(items.flatMap(item => item.files))
      resize()
    })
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

/** @param {string} error */
function describeProblem(error) {
  if (/No (?:credential|api key|configured)|not configured|missing.*key/i.test(error)) return 'Nyx has no AI model yet. Add a key under Nyx, AI model.'
  if (/\b401\b|api key|apikey|unauthorized/i.test(error)) return 'The AI model refused the key. Check it under Nyx, AI model.'
  if (/\b402\b|insufficient balance/i.test(error)) return 'The AI account has no money left. Top it up with the provider, then try again.'
  if (/\b429\b/.test(error)) return 'The AI model is getting too many requests. Please try again in a minute.'
  if (/budget/i.test(error)) return 'Today\'s spending limit is reached.'
  return `She couldn't finish this. ${error.slice(0, 200)}`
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

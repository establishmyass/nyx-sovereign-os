/** The Chat screen. */

import { watchStream } from './stream-health.js'
import { takeTransfer } from './transfer.js'
import { OfflineError, call, db, load, newKey, timeZone } from './api.js'
import { developerPanel } from './developer.js'
import { botPanel } from './bot-panel.js'
import { chatDetails } from './chat-details.js'
import { botOf, botSession, botUrl, helperOf, herState, home, isLoaded, loadHome, manageChat, onHome, placeOf } from './chats.js'
import { computerStrip } from './computers.js'
import { buzz, h, icon, iconButton, isBackdropClick, say, toast } from './dom.js'
import { face, herName, setMood } from './face.js'
import { primaryInfo } from './home.js'
import { goalCards } from './goals.js'
import { currentLang, t } from './i18n.js'
import { jobLine } from './jobs.js'
import { correct } from './learned.js'
import * as live from './live.js'
import { BLOCK_MS, browserSpeechCtor, openMic, toWav } from './mic.js'
import { sendOutbox } from './outbox.js'
import { bar, starters } from './parts.js'
import { plainAnswer } from './plain-answer.js'
import { questionCard } from './questions.js'
import { createTurn, ownerBubble, renderMessages, showCreatedBots } from './turn.js'
import { startCall } from './voice-call.js'

const MAX_FILE = 6_000_000

export function chatScreen() {
  const params = new URLSearchParams(location.search)
  const sessionId = params.get('chat') || botSession(params.get('bot') ?? '')
  const withHelper = botOf(sessionId)
  const active = sessionId === botSession(withHelper)
  // Never replay a voice or share shortcut on reload. Explicit old notification links remain valid.
  if (!params.has('chat') && (params.has('call') || params.has('new') || params.has('shared'))) {
    history.replaceState(history.state, '', botUrl(withHelper))
  }
  const primary = active && !withHelper
  const info = primary ? primaryInfo() : undefined
  const archived = params.has('archive') || !active && /^app-(?:with-.+--)?[a-f0-9]{12}$/.test(sessionId)
  /** @type {any[]} */
  let messages = []
  /** What she learned in this chat. @type {any[]} */
  let learned = []
  let hasMore = false
  let isAnswering = false
  /** @type {{ runId: string, turn: any, bubble: any, stream: EventSource, unwatch: () => void } | undefined} */
  let running
  /** @type {any[]} */
  let queued = []
  /** @type {any[]} */
  let files = []
  /** The id of the message that the next one replaces. */
  let replaces = 0
  let isKeyMissing = false
  /** Name of the selected bot, empty for Nyx. */
  let helper = helperOf(withHelper)?.name ?? ''
  let closed = false
  let loadCount = 0
  const offs = /** @type {(() => void)[]} */ ([])

  // ── Parts of the screen ──────────────────────────────────────────────────
  const title = h('b', { dir: 'auto' }, helper || herName())
  const status = h('small', { role: 'status' }, '')
  let herFace = face(38, helperOf(withHelper)?.look)
  const who = h('a.who', { href: withHelper === '' ? '/nyx' : `/bots?id=${encodeURIComponent(withHelper)}`, data: { nav: '1' } }, herFace, h('span.main', {}, title, status))
  const saved = h('div.thread.saved')
  const now = h('div.thread.now')
  /** What a goal that began here has to ask before a step. */
  const asks = h('div.thread.now')
  const goals = goalCards(sessionId, () => { void showWaiting() })
  offs.push(() => goals.close())
  const scroller = h('div.messages', { tabindex: -1, 'aria-label': 'Messages' }, saved, now, asks, goals.el)
  const input = h('textarea', {
    rows: 1,
    placeholder: `Message ${helper || herName()}`,
    'aria-label': `Message ${helper || herName()}`,
    oninput: (/** @type {InputEvent} */ event) => {
      // Undo can restore a transcript even after the field was cleared.
      if (hadDictation && (event.inputType === 'historyUndo' || event.inputType === 'historyRedo')) dictated = true
      resize()
      offerNames()
    },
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
  // Keep the native picker inside the click gesture, including on WebView and Safari.
  const filePicker = (/** @type {string} */ accept) => {
    const picker = h('input', { type: 'file', multiple: true, hidden: true, accept, onchange: () => {
      void addFiles([...picker.files])
      picker.value = ''
    } })
    return picker
  }
  const documents = filePicker('*/*')
  const photos = filePicker('image/*')
  const attachments = h('dialog.attachments', { 'aria-label': 'Add a file', onclick: (/** @type {MouseEvent} */ event) => { if (isBackdropClick(attachments, event)) attachments.close() } },
    h('header', {}, h('h2', {}, 'Add a file'), iconButton('close', 'Close', () => attachments.close())),
    h('div.card.options', {},
      h('button.row', { type: 'button', 'aria-label': 'File manager', onclick: () => { attachments.close(); documents.click() } }, icon('file'), h('span.main', {}, 'File manager')),
      h('button.row', { type: 'button', 'aria-label': 'Photos or camera', onclick: () => { attachments.close(); photos.click() } }, icon('eye'), h('span.main', {}, 'Photos or camera'))))
  // A separate job never enters the running turn's inbox. Keep the regular
  // Send action available for corrections, approvals and ordinary follow-ups.
  const zh = currentLang() === 'zh'
  let taskMode = false
  let taskAvailable = false
  let showBudget = false
  const stay = h('button.small', { type: 'button', onclick: () => chooseTask(false) })
  const separate = h('button.small', { type: 'button', onclick: () => chooseTask(true) },
    icon('activity'), zh ? '后台任务' : 'Background task')
  const budget = h('input', { type: 'number', step: '0.01', min: '0.01', inputmode: 'decimal',
    'aria-label': zh ? '任务预算上限（美元）' : 'Task spending limit (USD)' })
  const taskNote = h('label.task-note', { hidden: true }, zh ? 'AI 费用上限 $' : 'AI cost limit $', budget)
  const options = h('button.small', { type: 'button', hidden: true, onclick: () => {
    showBudget = !showBudget
    if (!showBudget) budget.value = ''
    saveMode()
    showState()
    if (showBudget) budget.focus()
    else input.focus()
  } }, icon('more'))
  const modes = h('div.task-mode', { hidden: true }, stay, separate, taskNote, options)
  const saveMode = () => {
    const key = `nyx.task.${temporaryDraft ? prefillId : draftId}`
    if (taskMode && input.value.trim()) sessionStorage.setItem(key, budget.value)
    else sessionStorage.removeItem(key)
  }
  budget.addEventListener('input', saveMode)
  function chooseTask(/** @type {boolean} */ selected) {
    taskMode = selected
    if (!selected) { showBudget = false; budget.value = '' }
    saveMode()
    showState()
    input.focus()
  }
  const editRow = h('div.editing', { hidden: true }, icon('edit'), h('span', {}, 'Changing your last message'), h('button.icon', { type: 'button', 'aria-label': 'Leave it as it was', onclick: () => { leaveEdit(); input.value = ''; resize() } }, icon('close')))
  const fileRow = h('div.files', { hidden: true })
  const nameRow = h('div.names', { hidden: true, role: 'group', 'aria-label': 'Bots' })
  const mic = iconButton('mic', 'Dictate', () => { void dictate() })
  const sendButton = h('button.icon.send', { type: 'button', 'aria-label': 'Send', title: 'Send', onclick: () => { if (sendButton.classList.contains('stop')) void stop(); else void send() } }, icon('send'))
  const moreButton = iconButton('more', active ? 'Conversation options' : 'More about this chat', () => { void manageChat(home.chats.find(chat => chat.id === sessionId) ?? { id: sessionId, title: helper || herName() }) })
  moreButton.hidden = !active
  const down = iconButton('back', 'To the newest message', () => { stick = true; scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }) }, '.round.down')
  down.hidden = true
  const details = chatDetails(sessionId)
  const panel = botPanel(withHelper)
  offs.push(panel.close)
  const phone = iconButton('phone', 'Voice call', () => { startCall(sessionId).catch(say) })
  const top = bar({ title: who, ...(active && !archived ? {} : { back: botUrl(withHelper) }), right: [panel.open, details.button, phone, moreButton] })
  const developer = primary ? developerPanel() : undefined
  if (developer) offs.push(developer.close)
  const box = h('div.box', {}, editRow, fileRow, nameRow, modes, developer?.launch, h('div.line', {}, iconButton('plus', 'Add a file', () => attachments.showModal()), input, mic, sendButton))
  /** In place of the field in a chat where she works alone. */
  const alone = h('p.note.center', {}, h('a', { href: '/activity', data: { nav: '1' } }, 'This automated task is read-only. Open Activity to review requests.'))
  const archivedLink = h('a.button.plain', { href: botUrl(withHelper), data: { nav: '1' } }, 'Return to bot')
  const past = h('div.note.center', {}, h('p', {}, 'Archived messages'), archivedLink)
  const computer = computerStrip(sessionId)
  if (info) {
    scroller.prepend(info.el)
    offs.push(info.close)
  }
  const draftId = `nyx.draft.${sessionId}`
  const prefillId = `nyx.prefill.${sessionId}`
  // Device selection follows this draft only. Keep it even if the user replaces
  // the suggested sentence. A targeted message can never answer an approval.
  /** @type {{ id: string, pairedAt: number, app?: string } | undefined} */
  let computerTask
  const deviceLabel = h('span')
  const deviceRow = h('div.editing', { hidden: true }, icon('devices'), deviceLabel,
    iconButton('close', 'Clear computer selection', () => { computerTask = undefined; resize(); input.focus() }))
  box.prepend(deviceRow)
  // Keep the source with the draft, per bot and per slot. Do not save another
  // copy of the transcript or send the flag to the model.
  let dictated = false
  let hadDictation = false
  function readDraft(/** @type {string} */ key) {
    input.value = sessionStorage.getItem(key) ?? ''
    const amount = sessionStorage.getItem(`nyx.task.${key}`)
    taskMode = !!input.value.trim() && amount !== null
    budget.value = amount ?? ''
    showBudget = !!amount
    const target = sessionStorage.getItem(`nyx.target.${key}`)
    const [id = '', pairedAt, ...parts] = (target ?? '').split('@')
    const app = parts.join('@')
    computerTask = target ? { id, pairedAt: Number(pairedAt), ...(app ? { app } : {}) } : undefined
    dictated = sessionStorage.getItem(`nyx.dictation.${key}`) === '1'
    hadDictation ||= dictated
  }
  function clearPrefill() {
    sessionStorage.removeItem(prefillId)
    sessionStorage.removeItem(`nyx.dictation.${prefillId}`)
    sessionStorage.removeItem(`nyx.target.${prefillId}`)
    sessionStorage.removeItem(`nyx.task.${prefillId}`)
  }
  let temporaryDraft = !!sessionStorage.getItem(prefillId) && !!sessionStorage.getItem(draftId)
  const restoreDraft = () => {
    cancelDictation()
    clearPrefill()
    temporaryDraft = false
    restore.hidden = true
    readDraft(draftId)
    resize()
  }
  const restore = h('button.small.plain', { type: 'button', hidden: !temporaryDraft, onclick: restoreDraft }, 'Restore my draft')
  box.prepend(restore)
  const el = h('div.talk', {
    ondragover: (/** @type {DragEvent} */ event) => event.preventDefault(),
    ondrop: (/** @type {DragEvent} */ event) => { event.preventDefault(); if (archived) return; void addFiles([...event.dataTransfer?.files ?? []]) },
  },
  top, scroller, details.panel, panel.el,
  computer.el,
  h('div.composer', {}, down, box, documents, photos, attachments))

  // ── Following the conversation ───────────────────────────────────────────
  const isAtEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80
  let stick = true
  let touching = false
  let lastTop = 0
  scroller.addEventListener('touchstart', () => { touching = true }, { passive: true })
  const releaseTouch = () => { touching = false; if (isAtEnd()) stick = true }
  scroller.addEventListener('touchend', releaseTouch, { passive: true })
  scroller.addEventListener('touchcancel', releaseTouch, { passive: true })
  scroller.addEventListener('scroll', () => {
    const currentTop = scroller.scrollTop
    if (currentTop < lastTop - 2) stick = false
    else if (isAtEnd()) stick = true
    lastTop = currentTop
    down.hidden = stick || scroller.scrollHeight - currentTop - scroller.clientHeight < 400
    top.classList.toggle('scrolled', currentTop > 8)
  }, { passive: true })
  const sizes = new ResizeObserver(() => {
    if (stick && !touching) {
      scroller.scrollTop = scroller.scrollHeight
      lastTop = scroller.scrollTop
    }
  })
  sizes.observe(now)
  sizes.observe(saved)

  function showState() {
    const waiting = scroller.querySelector('.question:not(.answered)') !== null
    const isBusy = running !== undefined
    setMood(herFace, waiting ? 'attention' : !isBusy ? 'idle' : now.querySelector('.step[data-state=running]') === null ? 'thinking' : 'working', withHelper === '' ? undefined : { id: withHelper, name: helper })
    status.textContent = t(!live.isOnline ? 'Offline' : placeOf(sessionId) ? `From ${placeOf(sessionId)}` : archived ? 'History' : active ? (isBusy ? 'Working on it' : '') : home.chats.find(chat => chat.id === sessionId)?.title ?? '')
    status.hidden = !status.textContent
    if (primary && !isBusy && !waiting) setMood(herFace, herState())
    const canSend = input.value.trim() !== '' || files.length > 0
    modes.hidden = !active || archived || !canSend || (!taskAvailable && !taskMode) || replaces !== 0 || files.length > 0 || computerTask !== undefined
    if (modes.hidden) taskMode = false
    if (!taskMode) { showBudget = false; budget.value = '' }
    separate.disabled = !taskAvailable
    stay.textContent = isBusy ? (zh ? '补充当前工作' : 'Follow up') : (zh ? '对话' : 'Chat')
    stay.setAttribute('aria-pressed', String(!taskMode))
    separate.setAttribute('aria-pressed', String(taskMode))
    options.hidden = !taskMode
    options.title = showBudget ? (zh ? '取消任务预算' : 'Remove task budget') : (zh ? '任务选项' : 'Task options')
    options.setAttribute('aria-label', options.title)
    options.setAttribute('aria-expanded', String(showBudget))
    options.replaceChildren(icon(showBudget ? 'close' : 'more'))
    taskNote.hidden = !taskMode || !showBudget
    const showStop = isBusy && !canSend
    sendButton.classList.toggle('stop', showStop)
    sendButton.replaceChildren(icon(showStop ? 'stop' : 'send'))
    sendButton.title = taskMode ? (zh ? '开始后台任务' : 'Start background task') : t(showStop ? 'Stop' : 'Send')
    sendButton.setAttribute('aria-label', sendButton.title)
    // An empty field needs no button for sending, so the microphone stands alone there.
    sendButton.hidden = !isBusy && !canSend
  }

  function resize() {
    input.style.height = 'auto'
    input.style.height = `${Math.min(input.scrollHeight, innerHeight * 0.38)}px`
    if (!input.value.trim()) dictated = false
    if (!closed) {
      const key = temporaryDraft ? prefillId : draftId
      deviceRow.hidden = computerTask === undefined
      if (computerTask) {
        const label = computerTask.app ? `${computerTask.app} · ${computerTask.id}` : computerTask.id
        deviceLabel.textContent = zh ? `仅限 · ${label}` : `Only · ${label}`
        sessionStorage.setItem(`nyx.target.${key}`, `${computerTask.id}@${computerTask.pairedAt}@${computerTask.app ?? ''}`)
      } else sessionStorage.removeItem(`nyx.target.${key}`)
      if (dictated) sessionStorage.setItem(`nyx.dictation.${key}`, '1')
      sessionStorage.setItem(key, input.value)
      if (!dictated) sessionStorage.removeItem(`nyx.dictation.${key}`)
    }
    showState()
    if (!closed) saveMode()
  }

  /** After a restart she takes up a step that is saved already, and the stream shows it again. It stands there once. */
  const dropDoubles = () => {
    for (const step of saved.querySelectorAll('.step[data-state=running]')) {
      if (now.querySelector(`.step[data-call="${CSS.escape(step.dataset.call)}"]`) === null) continue
      const turn = step.closest('.hers')
      step.remove()
      if (turn?.childElementCount === 0) turn.remove()
    }
  }

  function showMessages() {
    saved.replaceChildren(
      ...(hasMore ? [h('button.small.older', { type: 'button', onclick: loadOlder }, 'Show earlier messages')] : []),
      ...renderMessages(messages, archived || isAnswering || placeOf(sessionId) ? { helper: withHelper } : {
        helper: withHelper,
        onEdit: (message, words) => {
          computerTask = undefined
          taskMode = false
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
    dropDoubles()
  }

  async function showWaiting() {
    let unavailable = false
    const mine = (await db.outbox(() => { unavailable = true })).filter((/** @type {any} */ message) => message.sessionId === sessionId)
    if (closed) return
    for (const old of now.querySelectorAll('.waiting')) old.remove()
    if (unavailable) now.append(h('p.waiting.state', { role: 'status' }, 'Some pending messages could not be unlocked on this device.'))
    for (const run of queued) now.append(Object.assign(ownerBubble(run.message, [], h('div.state', {}, 'Queued')), { className: 'mine waiting' }))
    for (const message of mine) {
      const label = message.problem ?? (live.isOnline ? 'Sending' : 'Will send when you\'re back online')
      now.append(Object.assign(ownerBubble(message.text, message.attachments.map((/** @type {any} */ file) => file.filename), h('div.state', {}, label,
        message.problem === undefined || message.problem === 'Check the earlier message first.' ? '' : h('button.small', { type: 'button', onclick: () => { void retry(message) } }, 'Try again'),
        h('button.small.plain', { type: 'button', onclick: async () => { await db.dropFromOutbox(message.clientKey); await showWaiting(); void flush() } }, 'Remove'))), { className: 'mine waiting' }))
    }
    if (!archived && !goals.el.childElementCount && messages.length === 0 && now.childElementCount === 0) now.append(welcome())
    else now.querySelector('.empty')?.remove()
  }

  function welcome() {
    const look = helperOf(withHelper)
    const job = jobLine(look?.job ?? '')
    const portrait = face(120, look?.look)
    if (primary) setMood(portrait, herState())
    return h('div.empty.waiting', {}, primary ? h('div.hero', {}, portrait, h('b', { dir: 'auto' }, herName())) : [portrait, h('h2', {}, `Hi, I'm ${helper || herName()}`)],
      isKeyMissing ? h('p', {}, 'Before I can answer, I need a key for an AI model.') : h('p', { dir: 'auto' }, job === '' ? t('Ask me something, or give me something to do.') : job.length > 160 ? `${job.slice(0, 150).replace(/\s+\S*$/, '')}…` : job),
      isKeyMissing ? h('a.button.primary', { href: '/what-works?step=model', data: { nav: '1' } }, 'Connect a model')
        : look !== undefined ? '' : starters(text => { input.value = text; resize(); input.focus() }))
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
        if (fresh) taskAvailable = data.backgroundTasksEnabled === true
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
        else if (!archived && data.problem) {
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
    showCreatedBots(scroller)
    const profile = helperOf(withHelper)
    if (profile) helper = profile.name
    title.textContent = helper || (withHelper ? t('Archived messages') : herName())
    if (active && !archived) document.title = withHelper ? `${title.textContent} · ${herName()}` : herName()
    input.placeholder = t(`Message ${helper || herName()}`)
    input.setAttribute('aria-label', input.placeholder)
    const look = profile?.look
    if (look !== undefined && herFace.dataset.hers !== undefined) {
      const next = face(38, look)
      herFace.replaceWith(next)
      herFace = next
    }
    moreButton.hidden = !active && messages.length === 0
    const missing = !!withHelper && isLoaded && !profile
    if (archived || missing) {
      archivedLink.href = botUrl(missing ? '' : withHelper)
      phone.hidden = true
      box.replaceWith(past)
    } else if (past.isConnected) {
      phone.hidden = false
      past.replaceWith(box)
    }
    if (primary) {
      const portrait = now.querySelector('.hero .face')
      if (portrait) setMood(portrait, herState())
      const label = now.querySelector('.hero b')
      if (label) label.textContent = herName()
    }
    showState()
  }

  function leaveRun() {
    running?.unwatch()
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
    const unwatch = watchStream(stream, () => {
      if (running?.stream !== stream || closed) return
      leaveRun()
      void refresh()
    })
    const mine = running = { runId: run.runId, turn, bubble, stream, unwatch: () => { clearTimeout(quietTimer); unwatch() } }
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
      goOnBelow(ownerBubble(event.message, event.files, h('div.state', {}, 'Received')))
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
    listen('tool-start', (event) => { turn.startStep(event.call); dropDoubles() })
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
      leaveRun()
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
    if (saving || archived || closed || (withHelper && isLoaded && !helperOf(withHelper))) return
    saving = true
    try { await enqueue(text) } finally { saving = false }
  }
  let saving = false
  /** @param {string} [text] */
  async function enqueue(text) {
    const words = text ?? input.value.trim()
    if (words === '' && files.length === 0) return
    const separateTask = text === undefined && taskMode
    if (separateTask) {
      if (!taskAvailable) { toast(zh ? '后台任务暂不可用。请检查连接和后台任务设置。' : 'Background tasks need a connection and background work enabled.'); return }
      if (computerTask !== undefined || replaces || files.length) return
      if (words.length > 20_000) { toast(zh ? '后台任务最多 20,000 字符。' : 'Keep a background task under 20,000 characters.'); return }
      if (showBudget && !budget.reportValidity()) { budget.focus(); return }
    } else if (text === undefined && !computerTask && files.length === 0 && await answered(words)) return
    buzz()
    const message = { clientKey: newKey(), sessionId, text: words, ...(text === undefined && computerTask ? { computerTask } : {}), ...(separateTask ? { background: true, ...(budget.value ? { limitUsd: budget.valueAsNumber } : {}) } : {}), attachments: text === undefined ? files : [], createdAt: Date.now(), timeZone: timeZone(), ...(replaces === 0 ? {} : { replaces }) }
    // Durability precedes clearing text, attachments and the edit target.
    try {
      await db.addToOutbox(message)
    } catch {
      toast('Could not save this message. Check your connection and device storage.')
      return
    }
    if (separateTask) {
      taskMode = false
      showBudget = false
      budget.value = ''
    }
    if (replaces !== 0) {
      // The old message and its answer go now, so that nothing stands there twice.
      messages = messages.slice(0, messages.findIndex(item => item.id === replaces))
      leaveEdit()
      showMessages()
    }
    if (text === undefined) {
      if (input.value.trim() === words) {
        if (temporaryDraft) restoreDraft()
        else { input.value = ''; computerTask = undefined }
      }
      files = files.filter(file => !message.attachments.includes(file))
      showFiles()
    }
    stick = true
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
    const hers = [...scroller.querySelectorAll('.hers')]
    const last = hers[hers.length - 1]
    const lastMd = card.classList.contains('draft') ? [...last?.querySelectorAll('.md') ?? []] : []
    const asksInWords = lastMd[lastMd.length - 1]?.textContent?.trim().endsWith('?') === true
    if (last === undefined || !last.contains(card) || asksInWords) return false
    // Recognition (including interim results) can be wrong. Only a written
    // shortcut may decide a request. Focus the group, never an action button.
    if (dictated) {
      cancelDictation()
      card.tabIndex = -1
      card.scrollIntoView({ block: 'center' })
      card.focus({ preventScroll: true })
      toast('Review the pending request first.')
      return true
    }
    const place = card.getBoundingClientRect()
    const view = scroller.getBoundingClientRect()
    const isSeen = place.bottom > view.top + 40 && place.top < view.bottom - 40 && Date.now() - card.shownAt > 1500
    if (open.length > 1 || !isSeen) {
      card.scrollIntoView({ block: 'center' })
      toast(open.length > 1 ? 'Review each request separately.' : 'Review the pending request first.')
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
    try { await db.addToOutbox({ ...clean, confirmedAt: Date.now() }) } catch (error) { say(error); return }
    await flush()
  }

  /** Send what waits, and show what became of it. */
  async function flush() {
    await sendOutbox()
    if (!closed) await refresh()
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
    if (taskMode && added.length) {
      toast(zh ? '后台任务只接受文字。请切换到对话再添加文件。' : 'Background tasks take text only. Switch to Chat to add files.')
      return
    }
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
  /** @type {AbortController | undefined} */
  let dictation
  function putTranscript(/** @type {string} */ base, /** @type {string} */ text) {
    if (!text.trim() && input.value.trim() === base) return
    // An empty interim result can also restore an earlier dictated prefix.
    dictated = hadDictation = true
    input.value = [base, text.trim()].filter(Boolean).join(' ')
    resize()
  }
  const cancelDictation = () => {
    dictation?.abort()
    stopDictation?.()
  }
  const stopWhenHidden = () => { if (document.hidden) cancelDictation() }
  document.addEventListener('visibilitychange', stopWhenHidden)
  offs.push(() => document.removeEventListener('visibilitychange', stopWhenHidden))
  async function dictate() {
    if (stopDictation !== undefined) { stopDictation(); return }
    dictation?.abort()
    const attempt = dictation = new AbortController()
    const cancelled = () => closed || document.hidden || attempt.signal.aborted
    const SpeechCtor = browserSpeechCtor()
    const voiceState = await call('/api/nyx', undefined, attempt.signal).then(data => data.voice).catch(() => ({ canListen: true }))
    if (cancelled()) return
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
        if (stopDictation !== finish) return
        stopDictation = undefined
        try { if (cancelled()) rec.abort(); else rec.stop() } catch { /* ignore */ }
        mic.classList.remove('recording')
        mic.setAttribute('aria-label', t('Dictate'))
        resize()
        if (!cancelled()) input.focus()
      }
      stopDictation = finish
      rec.onresult = (/** @type {any} */ event) => {
        if (cancelled() || stopDictation !== finish) return
        let interim = ''
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const item = event.results[i]
          const part = item?.[0]?.transcript ?? ''
          if (item?.isFinal) committed += part
          else interim += part
        }
        putTranscript(base, committed + interim)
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
    stopDictation = () => { attempt.abort() }
    try {
      closeMic = await openMic((block) => {
        if (cancelled()) return
        blocks.push(block)
        // Longer recordings are too large to send.
        if (blocks.length * BLOCK_MS > 170_000) stopDictation?.()
      }, attempt.signal)
    } catch (error) {
      stopDictation = undefined
      if (!cancelled()) say(error)
      return
    }
    mic.classList.add('recording')
    mic.setAttribute('aria-label', t('Stop dictating'))
    stopDictation = async () => {
      stopDictation = undefined
      closeMic()
      mic.classList.remove('recording')
      mic.setAttribute('aria-label', t('Dictate'))
      if (cancelled() || blocks.length * BLOCK_MS < 300) return
      mic.disabled = true
      try {
        const { text } = await call('/api/voice/transcribe', { audio: toWav(blocks), mimeType: 'audio/wav' }, attempt.signal)
        if (!cancelled()) {
          putTranscript(input.value.trim(), text)
          input.focus()
        }
      } catch (error) {
        if (!cancelled()) say(error)
      }
      mic.disabled = false
    }
    if (cancelled()) stopDictation()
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
  readDraft(sessionStorage.getItem(prefillId) ? prefillId : draftId)
  if (!temporaryDraft) clearPrefill()
  if (archived) { box.replaceWith(past); phone.hidden = true }
  offs.push(onHome(showName), () => computer.close())
  void refresh()
  requestAnimationFrame(resize)
  const submitId = `nyx.submit.${sessionId}`
  const submit = sessionStorage.getItem(submitId)
  const transfer = takeTransfer(sessionId)
  if (transfer && !archived) {
    sessionStorage.removeItem(submitId)
    void addFiles([transfer])
  } else if (submit) {
    sessionStorage.removeItem(submitId)
    void send(submit)
  } else if (matchMedia('(pointer: fine)').matches) queueMicrotask(() => input.focus())
  if (params.get('shared')) {
    void db.takeShared().then(async (/** @type {any[]} */ items) => {
      const shared = items.map(item => item.text).filter(Boolean).join('\n')
      if (shared) {
        temporaryDraft = !!sessionStorage.getItem(draftId)
        restore.hidden = !temporaryDraft
        dictated = false
        computerTask = undefined
        taskMode = false
        input.value = shared
      }
      await addFiles(items.flatMap(item => item.files))
      resize()
    })
  }
  if (!archived && ((!params.has('chat') && params.has('call')) || sessionStorage.getItem('nyx.call') === sessionId)) {
    sessionStorage.removeItem('nyx.call')
    // "Talk" on the icon of the phone's app. The app ends all listening when a page has loaded, so the call begins after that.
    const computerId = sessionStorage.getItem(`nyx.voiceComputer.${sessionId}`) ?? ''
    sessionStorage.removeItem(`nyx.voiceComputer.${sessionId}`)
    const ring = () => { if (!closed) startCall(sessionId, computerId).catch(say) }
    if (document.readyState === 'complete') ring()
    else addEventListener('load', ring, { once: true })
  }
  showState()

  return {
    el,
    close() {
      closed = true
      dispatchEvent(new Event('nyx:chat-closed'))
      leaveRun()
      cancelDictation()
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

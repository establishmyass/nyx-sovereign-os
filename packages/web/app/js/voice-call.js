/** Keep capturing speech during playback. An interruption stops the audio, never the underlying task. */

import { call, newKey, timeZone } from './api.js'
import { botOf, helperOf } from './chats.js'
import { computerStrip } from './computers.js'
import { chooseFrom, h, iconButton, toast } from './dom.js'
import { face, herName, setMood } from './face.js'
import { currentLang, t } from './i18n.js'
import { BLOCK_MS, SpeechDetector, browserSpeechCtor, onMicRevoked, openMic, toWav } from './mic.js'
import { isHandOver, questionCard } from './questions.js'
import { startRealtime } from './realtime.js'
import { backupVoice, Speaker, stopReading } from './speaker.js'
import { checkAccess, onDeparture, startAccess, watchAccess } from './voice-access.js'

const ACCESS = '/api/voice/access'

/** @param {string} sessionId @param {string} [computerId] */
export async function startCall(sessionId, computerId = '') {
  if (document.hidden || document.querySelector('dialog.call[open]')) return
  // Do not resume an old start request if the user left and came back to the same bot.
  const opening = new AbortController()
  let departed = false
  onDeparture(opening.signal, () => { departed = true; opening.abort() })
  try {
    return await prepareCall(sessionId, computerId, opening)
  } catch (error) {
    if (!departed) throw error
  } finally { opening.abort() }
}

/** @param {string} sessionId @param {string} computerId @param {AbortController} opening */
async function prepareCall(sessionId, computerId, opening) {
  const { signal } = opening
  const stale = () => signal.aborted || document.hidden || document.querySelector('dialog.call[open]')
  const [voice, paired] = await Promise.all([startAccess(ACCESS, signal), computerId ? call('/api/computers', undefined, signal) : undefined])
  if (stale()) return
  const target = paired?.computers?.find((/** @type {any} */ pc) => pc.id === computerId)
  if (computerId && (!/^[a-z0-9_-]{1,64}$/.test(computerId) || !paired?.isAllowed || !target?.isOnline || target.missing || (target.use && target.use.sessionId !== sessionId))) {
    toast('The selected computer is offline or unavailable.')
    return
  }
  if (!computerId && voice.realtime) {
    let choice = ''
    const config = voice.realtime
    const browser = window.nyxDesktop?.openInBrowser ?? window.openNyxInBrowser
    const hasNativeScreen = !!(window.nyxDesktop?.supportsScreenShare || window.nyxAndroidScreen?.supported)
    await chooseFrom({
      title: 'Voice call',
      about: h('div', {}, h('p', { dir: 'auto' }, config.address + ' · ' + config.model),
        h('p', {}, 'Direct calls share your device IP and audio with this service. The server proxy and chat provider rules do not apply. Separate charges may apply. Screen sharing is optional.')),
      options: [
        ['mic', 'Voice task', () => { choice = 'task' }, { sub: 'Use this bot and its tools in the current conversation.' }],
        ['phone', 'Direct call', () => { choice = 'direct' }, { sub: 'Talk to the speech model for up to 15 minutes. No tools or chat history.' }],
        browser ? ['globe', 'Open in browser', async () => {
          try { await browser() } catch { toast('Check your default browser and try again.') }
        }, { sub: hasNativeScreen ? 'Sign in and start a separate direct call in your default browser.' : 'For screen sharing, sign in and start a direct call in a supported desktop browser.' }] : undefined,
      ],
    })
    if (!choice || stale()) return
    if (choice === 'direct') { opening.abort(); stopReading(); return startRealtime(config) }
  }
  stopReading()
  const SpeechCtor = browserSpeechCtor()
  if (!voice.canListen && SpeechCtor === undefined) {
    toast('A call needs a way to turn speech into text. Add one in Settings, under Voice.')
    return
  }

  const revision = voice.taskRevision
  const expected = { revision, ...(computerId ? { sessionId, computerId } : {}) }
  await checkAccess(ACCESS, expected, signal)
  if (stale()) return
  opening.abort()
  const lifetime = new AbortController()
  const detector = new SpeechDetector(640)
  /** Buffer the next sentence while a slow service transcribes the previous one. */
  /** @type {Float32Array[]} */
  let queued = []
  let transcribing = false
  let transcript = ''
  /** @type {((muted: boolean) => void) | undefined} */
  let muteMic
  const speaker = new Speaker(revision)
  let isMuted = false
  let isOver = false
  /** Goes up when the owner speaks again, so that an old answer is not read out. */
  let turn = 0
  /** @type {EventSource | undefined} */
  let stream
  let runId = ''
  /** The last thing that was heard of that run, so that nothing is said twice. */
  let heardUpTo = 0
  let isWorking = false
  /** Hold streamed speech while checking for an interruption. */
  let isSilenced = false
  /** @type {any} */
  let rec

  const bot = helperOf(botOf(sessionId))
  const name = bot?.name || herName()
  const avatar = face(170, bot?.look)
  const status = h('p.call-status.visually-hidden', { role: 'status' }, 'Connecting')
  const heard = h('p.call-heard')
  const said = h('p.call-said')
  const computer = computerStrip(sessionId)
  const questions = h('div')
  const mute = iconButton('mic', 'Mute', () => {
    isMuted = !isMuted
    detector.reset()
    muteMic?.(isMuted)
    if (isMuted) resumeAfterNoise()
    if (rec !== undefined) {
      if (isMuted) try { rec.abort() } catch { /* ignore */ }
      else if (!isOver) try { rec.start() } catch { /* ignore */ }
    }
    mute.setAttribute('aria-pressed', String(isMuted))
    mute.setAttribute('aria-label', t(isMuted ? 'Unmute' : 'Mute'))
    show()
  })
  const setup = h('button.plain', { type: 'button', onclick: () => {
    hangUp()
    dispatchEvent(new CustomEvent('nyx:go', { detail: '/settings?page=voice' }))
  } }, 'Set up speech output')
  setup.hidden = voice.canSpeak || backupVoice() !== ''
  const problem = h('p.note', { hidden: true, role: 'alert' })
  const dialog = h('dialog.call', { 'aria-label': `Call with ${name}`, onclose: hangUp, oncancel: hangUp },
    avatar, h('h2', {}, name), status,
    h('div.call-words', { 'aria-live': 'polite' }, target ? h('p.note', { dir: 'auto' }, target.name + ' · ' + computerId) : '', setup, problem, heard, said),
    h('div.call-controls', {}, computer.el, questions),
    h('div.call-buttons', {}, mute, h('button.hang-up', { type: 'button', onclick: () => { hangUp() } }, 'Hang up')))

  function show() {
    const waits = questions.querySelector('.question:not(.answered)') !== null
    setMood(avatar, waits ? 'attention' : speaker.isPlaying ? 'speaking' : isWorking ? 'thinking' : 'idle', bot)
    avatar.classList.toggle('talking', speaker.isPlaying)
    status.textContent = t(waits ? 'Please review the request on screen.'
      : speaker.isPlaying ? 'Speaking'
        : detector.isSpeech ? 'Listening'
          : isWorking ? 'Thinking'
            : isMuted ? 'Muted' : 'Listening')
  }
  speaker.onIdle = show
  speaker.onPlaying = show
  speaker.onProblem = (message) => { problem.hidden = false; problem.textContent = t(message) }
  const say = (/** @type {string} */ words) => {
    if (!isSilenced && setup.hidden) speaker.say(words)
  }

  /** Stop playback, but keep any ongoing work and pending approval. */
  function interrupt() {
    speaker.stop()
    stream?.close()
    stream = undefined
  }

  /** No usable transcript. Resume following the active run. @param {number} mine */
  function goOn(mine) {
    isWorking = runId !== ''
    if (isWorking) follow(mine)
    show()
  }

  /** @param {string} text @param {number} mine */
  async function sendHeardText(text, mine) {
    if (!/[\p{L}\p{N}]/u.test(text)) { goOn(mine); return }
    problem.hidden = true
    heard.textContent = text
    said.textContent = ''
    try { await checkAccess(ACCESS, expected, lifetime.signal) }
    catch { fail(); return }
    if (isOver || mine !== turn) return
    const run = await call('/api/messages', { text, sessionId, clientKey: newKey(), spoken: true, revision, timeZone: timeZone(), ...(computerId ? { computerId } : {}) }, lifetime.signal)
    // A newer turn may already be in flight.
    if (mine !== turn || isOver) return
    runId = run.runId
    heardUpTo = 0
    follow(mine)
  }

  function resumeAfterNoise() {
    isSilenced = false
    if (transcript) void drain()
  }

  /** @param {Float32Array[]} blocks */
  function answer(blocks) {
    interrupt()
    turn += 1
    isSilenced = false
    isWorking = true
    show()
    // Bound the unsent audio even when the network stalls. Never send a truncated command.
    if ((queued.length + blocks.length) * BLOCK_MS > 150_000) {
      hangUp()
      toast('Transcription fell behind. Please start a new call.')
      return
    }
    queued.push(...blocks)
    void drain()
  }

  async function drain() {
    if (transcribing || isOver) return
    transcribing = true
    try {
      while (queued.length) {
        const audio = toWav(queued)
        queued = []
        const { text } = await call('/api/voice/transcribe', { audio, mimeType: 'audio/wav', revision }, lifetime.signal)
        if (isOver) return
        if (typeof text !== 'string') { fail(); return }
        transcript = (transcript + ' ' + text).trim()
        heard.textContent = transcript
      }
    } catch (error) {
      if (isOver) return
      queued = []
      transcript = ''
      speaker.onProblem(error instanceof Error ? error.message : String(error))
      goOn(turn)
      return
    } finally {
      transcribing = false
    }
    // A correction may already be in progress when the first transcript comes back.
    if (detector.isSpeech && transcript) return
    const text = transcript
    transcript = ''
    const mine = turn
    try {
      await sendHeardText(text, mine)
    } catch (error) {
      if (mine !== turn) return
      speaker.onProblem(error instanceof Error ? error.message : String(error))
      goOn(mine)
    }
  }

  /** @param {number} mine */
  function follow(mine) {
    let unsaid = ''
    const sayUpTo = (/** @type {number} */ end) => {
      say(unsaid.slice(0, end))
      unsaid = unsaid.slice(end)
    }
    const events = stream = new EventSource(`/api/runs/stream?id=${encodeURIComponent(runId)}&after=${heardUpTo}`)
    const on = (/** @type {string} */ name, /** @type {(data: any) => void} */ handle) => {
      events.addEventListener(name, (/** @type {any} */ event) => { if (mine === turn && !isOver) { heardUpTo = Number(event.lastEventId) || heardUpTo; handle(JSON.parse(event.data)); show() } })
    }
    on('text-delta', ({ delta }) => {
      said.textContent += delta
      unsaid += delta
      // Start at the first complete sentence, even if several arrive in the same delta.
      for (;;) {
        const end = /^[\s\S]*?(?:[.!?]+(?=\s)|[。！？\n]+)/.exec(unsaid)?.[0].length
        if (!end) break
        sayUpTo(end)
      }
    })
    on('tool-start', () => { sayUpTo(unsaid.length); isWorking = true })
    // A running task picked up this message.
    on('taken-up', (event) => {
      events.close()
      runId = event.runId
      heardUpTo = event.after
      follow(mine)
    })
    on('answered', () => { sayUpTo(unsaid.length); isWorking = false })
    on('approval', ({ approval }) => {
      sayUpTo(unsaid.length)
      questions.replaceChildren(questionCard(approval))
      // Keep approval details on screen. Commands and payment information stay out of speech services.
      say(t(isHandOver(approval) ? 'Please open the browser on screen.' : 'Please review the request on screen.'))
    })
    on('approval-resolved', () => { questions.replaceChildren() })
    on('failed', ({ status: why }) => {
      if (why === 'stopped') return
      speaker.onProblem('Check the chat for details.')
      say(t('Check the chat for details.'))
    })
    on('end', () => {
      sayUpTo(unsaid.length)
      events.close()
      isWorking = false
      runId = ''
    })
  }

  /** @type {(() => void) | undefined} */
  let closeMic
  /** @type {any} */
  let wakeLock
  function hangUp() {
    if (isOver) return
    isOver = true
    turn += 1
    lifetime.abort()
    computer.close()
    detector.reset()
    queued = []
    transcript = ''
    heard.textContent = said.textContent = ''
    questions.replaceChildren()
    speaker.stop()
    stream?.close()
    closeMic?.()
    void wakeLock?.release()
    dialog.close()
    dialog.remove()
  }

  function fail() {
    if (isOver) return
    hangUp()
    toast('Call ended. Check your connection and voice settings.')
  }
  onDeparture(lifetime.signal, hangUp)
  document.body.append(dialog)
  dialog.showModal()
  try {
    void watchAccess(ACCESS, expected, lifetime.signal, fail)
    if (voice.canListen) {
      const mic = await openMic((block, loudness) => {
        if (isMuted || isOver) return
        avatar.style.setProperty('--loud', String(Math.min(1, loudness * 8)))
        const event = detector.add(block, loudness, speaker.isPlaying)
        if (event === undefined) return
        if (event.type === 'start') { isSilenced = true; speaker.stop() }
        if (event.type === 'end') answer(event.blocks)
        if (event.type === 'dropped') resumeAfterNoise()
        show()
      }, lifetime.signal, fail)
      closeMic = mic
      muteMic = mic.mute
      muteMic(isMuted)
    } else {
      onMicRevoked(lifetime.signal, hangUp, false)
      rec = new SpeechCtor()
      rec.continuous = true
      rec.interimResults = true
      rec.lang = currentLang() === 'zh' ? 'zh-CN' : (navigator.language || 'en-US')
      rec.onresult = (/** @type {any} */ event) => {
        if (isMuted || isOver) return
        let interim = ''
        let finalText = ''
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const item = event.results[i]
          const part = item?.[0]?.transcript ?? ''
          if (item?.isFinal) finalText += part
          else interim += part
        }
        if ((interim.trim() !== '' || finalText.trim() !== '') && speaker.isSpeaking) {
          isSilenced = true
          speaker.stop()
        }
        if (interim.trim() !== '') heard.textContent = interim.trim()
        if (/[\p{L}\p{N}]/u.test(finalText)) {
          interrupt()
          const mine = turn += 1
          isSilenced = false
          isWorking = true
          show()
          void sendHeardText(finalText.trim(), mine).catch((error) => {
            if (mine !== turn) return
            speaker.onProblem(error instanceof Error ? error.message : String(error))
            goOn(mine)
          })
        }
      }
      rec.onerror = (/** @type {any} */ event) => {
        if (event.error === 'no-speech' || (event.error === 'aborted' && isMuted)) return
        if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
          toast('Nyx may not use the microphone. You can allow it in the site settings.')
          hangUp()
        } else fail()
      }
      rec.onend = () => {
        if (!isOver && !isMuted) {
          try { rec.start() } catch { /* ignore restart errors */ }
        }
      }
      closeMic = () => {
        const instance = rec
        rec = undefined
        if (instance) instance.onend = instance.onresult = instance.onerror = null
        try { instance?.abort() } catch { /* ignore */ }
      }
      rec.start()
    }
    if (isOver) { closeMic(); return }
    // Keep the phone's screen on during the call.
    wakeLock = await /** @type {any} */ (navigator).wakeLock?.request('screen').catch(() => undefined)
    if (isOver) { void wakeLock?.release(); return }
    show()
  } catch (error) {
    if (isOver) return
    toast(error instanceof Error ? error.message : String(error))
    hangUp()
  }
}

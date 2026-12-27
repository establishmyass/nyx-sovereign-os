/** A voice call: she listens, answers aloud, and stops talking when you do. What she is doing goes on, and she hears what you add. */

import { OfflineError, call, newKey, timeZone } from './api.js'
import { h, iconButton, toast } from './dom.js'
import { face, herName, setMood } from './face.js'
import { currentLang, t } from './i18n.js'
import { SpeechDetector, browserSpeechCtor, openMic, toWav } from './mic.js'
import { isHandOver, questionCard } from './questions.js'
import { Speaker } from './speaker.js'

/** @param {string} sessionId */
export async function startCall(sessionId) {
  const { voice } = await call('/api/nyx')
  const SpeechCtor = browserSpeechCtor()
  if (!voice.canListen && SpeechCtor === undefined) {
    toast('A call needs a way to turn speech into text. Add one in Settings, under Voice.')
    return
  }

  const detector = new SpeechDetector()
  const speaker = new Speaker()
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
  /** The owner began to speak, so she stays silent until it is clear whether it was speech. */
  let isSilenced = false
  /** @type {any} */
  let rec

  const herFace = face(170)
  const status = h('p.call-status.visually-hidden', { role: 'status' }, 'Connecting')
  const heard = h('p.call-heard')
  const said = h('p.call-said')
  const questions = h('div')
  const mute = iconButton('mic', 'Mute', () => {
    isMuted = !isMuted
    detector.reset()
    if (rec !== undefined) {
      if (isMuted) try { rec.abort() } catch { /* ignore */ }
      else if (!isOver) try { rec.start() } catch { /* ignore */ }
    }
    mute.setAttribute('aria-pressed', String(isMuted))
    mute.setAttribute('aria-label', t(isMuted ? 'Unmute' : 'Mute'))
    show()
  })
  const dialog = h('dialog.call', { 'aria-label': `Call with ${herName()}`, onclose: () => { hangUp() } },
    herFace, h('h2', {}, herName()), status, h('div.call-words', { 'aria-live': 'polite' }, heard, said), questions,
    h('div.call-buttons', {}, mute, h('button.hang-up', { type: 'button', onclick: () => { hangUp() } }, 'Hang up')))

  function show() {
    const waits = questions.querySelector('.question:not(.answered)') !== null
    setMood(herFace, waits ? 'attention' : speaker.isSpeaking ? 'speaking' : isWorking ? 'thinking' : 'idle')
    herFace.classList.toggle('talking', speaker.isSpeaking)
    status.textContent = t(waits ? 'She needs your answer on the screen'
      : speaker.isSpeaking ? 'Speaking'
        : detector.isSpeech ? 'Listening'
          : isWorking ? 'Thinking'
            : isMuted ? 'Muted' : 'Listening')
  }
  speaker.onIdle = show
  speaker.onProblem = (message) => { toast(message) }

  /** Stop what she says, because the owner says something new. What she does goes on, and a question on the screen stays there. */
  function interrupt() {
    speaker.stop()
    stream?.close()
    stream = undefined
  }

  /** It was nothing that she could understand, so she goes on where she was. @param {number} mine */
  function goOn(mine) {
    isWorking = runId !== ''
    if (isWorking) follow(mine)
    show()
  }

  /** @param {string} text @param {number} mine */
  async function sendHeardText(text, mine) {
    if (!/[\p{L}\p{N}]/u.test(text)) { goOn(mine); return }
    heard.textContent = text
    said.textContent = ''
    const run = await call('/api/messages', { text, sessionId, clientKey: newKey(), spoken: true, timeZone: timeZone() })
    // Something newer was said already. She reads both, and the newer one is followed.
    if (mine !== turn || isOver) return
    runId = run.runId
    heardUpTo = 0
    follow(mine)
  }

  /** @param {any[]} blocks */
  async function answer(blocks) {
    interrupt()
    const mine = turn += 1
    isSilenced = false
    isWorking = true
    show()
    try {
      const { text } = await call('/api/voice/transcribe', { audio: toWav(blocks), mimeType: 'audio/wav' })
      if (mine !== turn || isOver) return
      await sendHeardText(text, mine)
    } catch (error) {
      if (mine !== turn) return
      toast(error instanceof OfflineError ? 'Nyx can\'t be reached right now.' : error instanceof Error ? error.message : String(error))
      goOn(mine)
    }
  }

  /** @param {number} mine */
  function follow(mine) {
    let unsaid = ''
    const sayUpTo = (/** @type {number} */ end) => {
      if (!isSilenced) speaker.say(unsaid.slice(0, end))
      unsaid = unsaid.slice(end)
    }
    const events = stream = new EventSource(`/api/runs/stream?id=${encodeURIComponent(runId)}&after=${heardUpTo}`)
    const on = (/** @type {string} */ name, /** @type {(data: any) => void} */ handle) => {
      events.addEventListener(name, (/** @type {any} */ event) => { if (mine === turn && !isOver) { heardUpTo = Number(event.lastEventId) || heardUpTo; handle(JSON.parse(event.data)); show() } })
    }
    on('text-delta', ({ delta }) => {
      said.textContent += delta
      unsaid += delta
      // Speak as soon as a sentence is complete, instead of waiting for the whole answer.
      const end = /^[\s\S]{12,}?[.!?](?=\s)|^[\s\S]{4,}?[。！？\n]/.exec(unsaid)?.[0].length
      if (end !== undefined) sayUpTo(end)
    })
    on('tool-start', () => { sayUpTo(unsaid.length); isWorking = true })
    // She was at work already and took this up there, so the answer comes from that run.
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
      speaker.say(t(isHandOver(approval) ? `I need you in my browser. ${approval.reason} Please open the page on the screen.` : `${approval.reason} Is that okay? Please answer on the screen.`))
    })
    on('approval-resolved', () => { questions.replaceChildren() })
    on('failed', ({ status: why }) => { if (why !== 'stopped') speaker.say(t('Sorry, that didn\'t work. You can see why in the chat.')) })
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
    speaker.stop()
    stream?.close()
    closeMic?.()
    void wakeLock?.release()
    dialog.close()
    dialog.remove()
  }

  document.body.append(dialog)
  dialog.showModal()
  try {
    if (voice.canListen) {
      closeMic = await openMic((block, loudness) => {
        if (isMuted || isOver) return
        herFace.style.setProperty('--loud', String(Math.min(1, loudness * 8)))
        const event = detector.add(block, loudness, speaker.isSpeaking)
        if (event === undefined) return
        if (event.type === 'start') { isSilenced = true; speaker.stop() }
        if (event.type === 'end') void answer(event.blocks)
        if (event.type === 'dropped') isSilenced = false
        show()
      })
    } else {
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
            toast(error instanceof OfflineError ? 'Nyx can\'t be reached right now.' : error instanceof Error ? error.message : String(error))
            goOn(mine)
          })
        }
      }
      rec.onerror = (/** @type {any} */ event) => {
        // Without this, the end below would ask again and again.
        if (event.error !== 'not-allowed' && event.error !== 'service-not-allowed') return
        toast('Nyx may not use the microphone. You can allow it in the site settings.')
        hangUp()
      }
      rec.onend = () => {
        if (!isOver && !isMuted) {
          try { rec.start() } catch { /* ignore restart errors */ }
        }
      }
      rec.start()
      closeMic = () => {
        const instance = rec
        rec = undefined
        try { instance?.abort() } catch { /* ignore */ }
      }
    }
    if (isOver) closeMic()
    // Keep the phone's screen on during the call.
    wakeLock = await /** @type {any} */ (navigator).wakeLock?.request('screen').catch(() => undefined)
    show()
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error))
    hangUp()
  }
}

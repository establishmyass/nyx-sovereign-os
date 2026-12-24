/** A voice call: she listens, answers aloud, and stops talking when you do. */

import { OfflineError, call, newKey, timeZone } from './api.js'
import { h, iconButton, toast } from './dom.js'
import { face, herName, setMood } from './face.js'
import { SpeechDetector, openMic, toWav } from './mic.js'
import { questionCard } from './questions.js'
import { Speaker } from './speaker.js'

/** @param {string} sessionId */
export async function startCall(sessionId) {
  const { voice } = await call('/api/nyx')
  if (!voice.canListen) {
    toast('A call needs a way to turn speech into text. Add one on the Nyx screen, under Voice.')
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
  let isWorking = false
  /** The owner began to speak, so she stays silent until it is clear whether it was speech. */
  let isSilenced = false

  const herFace = face(170)
  const status = h('p.call-status', { role: 'status' }, 'Connecting')
  const heard = h('p.call-heard')
  const said = h('p.call-said')
  const questions = h('div')
  const mute = iconButton('mic', 'Mute', () => {
    isMuted = !isMuted
    detector.reset()
    mute.setAttribute('aria-pressed', String(isMuted))
    mute.setAttribute('aria-label', isMuted ? 'Unmute' : 'Mute')
    show()
  })
  const dialog = h('dialog.call', { 'aria-label': `Call with ${herName()}`, onclose: () => { hangUp() } },
    herFace, h('h2', {}, herName()), status, heard, said, questions,
    h('div.call-buttons', {}, mute, h('button.hang-up', { type: 'button', onclick: () => { hangUp() } }, 'Hang up')))

  function show() {
    const waits = questions.querySelector('.question:not(.answered)') !== null
    setMood(herFace, waits ? 'attention' : isWorking && !speaker.isSpeaking ? 'thinking' : 'idle')
    herFace.classList.toggle('talking', speaker.isSpeaking)
    status.textContent = waits ? 'She needs your answer on the screen'
      : speaker.isSpeaking ? 'Speaking'
        : detector.isSpeech ? 'Listening'
          : isWorking ? 'Thinking'
            : isMuted ? 'Muted' : 'Listening'
  }
  speaker.onIdle = show
  speaker.onProblem = (message) => { toast(message) }

  /** Stop what she says and does, because the owner said something new. */
  function interrupt() {
    speaker.stop()
    stream?.close()
    stream = undefined
    // A question on the screen stays there. Speaking about it doesn't answer it.
    if (isWorking && runId !== '' && questions.querySelector('.question:not(.answered)') === null) {
      void call('/api/runs/stop', { runId }).catch(() => undefined)
    }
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
      if (!/[\p{L}\p{N}]/u.test(text)) { isWorking = false; show(); return }
      heard.textContent = text
      said.textContent = ''
      const run = await call('/api/messages', { text, sessionId, clientKey: newKey(), spoken: true, timeZone: timeZone() })
      if (mine !== turn || isOver) { void call('/api/runs/stop', { runId: run.runId }).catch(() => undefined); return }
      runId = run.runId
      follow(mine)
    } catch (error) {
      if (mine !== turn) return
      isWorking = false
      toast(error instanceof OfflineError ? 'Nyx can\'t be reached right now.' : error instanceof Error ? error.message : String(error))
      show()
    }
  }

  /** @param {number} mine */
  function follow(mine) {
    let unsaid = ''
    const sayUpTo = (/** @type {number} */ end) => {
      if (!isSilenced) speaker.say(unsaid.slice(0, end))
      unsaid = unsaid.slice(end)
    }
    const events = stream = new EventSource(`/api/runs/stream?id=${encodeURIComponent(runId)}`)
    const on = (/** @type {string} */ name, /** @type {(data: any) => void} */ handle) => {
      events.addEventListener(name, (/** @type {any} */ event) => { if (mine === turn && !isOver) { handle(JSON.parse(event.data)); show() } })
    }
    on('text-delta', ({ delta }) => {
      said.textContent += delta
      unsaid += delta
      // Speak as soon as a sentence is complete, instead of waiting for the whole answer.
      const end = /^[\s\S]{12,}?[.!?](?=\s)|^[\s\S]{4,}?[。！？\n]/.exec(unsaid)?.[0].length
      if (end !== undefined) sayUpTo(end)
    })
    on('tool-start', () => { sayUpTo(unsaid.length) })
    on('approval', ({ approval }) => {
      sayUpTo(unsaid.length)
      questions.replaceChildren(questionCard(approval))
      speaker.say(`${approval.reason} Is that okay? Please answer on the screen.`)
    })
    on('approval-resolved', () => { questions.replaceChildren() })
    on('failed', ({ status: why }) => { if (why !== 'stopped') speaker.say('Sorry, that didn\'t work. You can see why in the chat.') })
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
    if (isOver) closeMic()
    // Keep the phone's screen on during the call.
    wakeLock = await /** @type {any} */ (navigator).wakeLock?.request('screen').catch(() => undefined)
    show()
  } catch (error) {
    toast(error instanceof Error ? error.message : String(error))
    hangUp()
  }
}

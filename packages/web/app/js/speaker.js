/** Cancellable speech playback. Only an explicitly selected, offline device voice can substitute for a service. */
import { SignedOutError, speechAudio } from './api.js'

/** @param {string} text Leave out what nobody would read aloud. */
export const spokenForm = text => text
  .replace(/```[\s\S]*?(```|$)/g, ' ')
  .replace(/\s?\[s\d+(?:[,;]\s*s\d+)*\](?:\([^)]*\))?/g, '')
  .replace(/!?\[([^\]]+)\]\([^)]+\)/g, '$1')
  .replace(/https?:\/\/\S+/g, ' ')
  .replace(/^\s*([-*+]|#{1,6}|>)\s+/gm, '')
  .replace(/[*_`#|~]/g, '')
  .replace(/\s+/g, ' ')
  .trim()

/** @param {string} text Keep decimals and long messages intact, even when there is no punctuation. */
export function sentences(text) {
  const pieces = []
  for (let part of spokenForm(text).match(/.*?(?:[.!?]+(?=\s|$)|[。！？]+|$)/gu) ?? []) {
    part = part.trim()
    while (part.length > 320) {
      let end = part.lastIndexOf(' ', 320)
      if (end < 120) end = /[\ud800-\udbff]/.test(part.charAt(319)) ? 319 : 320
      pieces.push(part.slice(0, end))
      part = part.slice(end).trimStart()
    }
    if (/[\p{L}\p{N}]/u.test(part)) pieces.push(part)
  }
  return pieces
}

const rate = () => Math.max(0.5, Math.min(2, Number(localStorage.getItem('nyx.rate')) || 1))
export const backupVoice = () => localStorage.getItem('nyx.voiceBackup') ?? ''
export const offlineVoices = () => 'speechSynthesis' in window ? speechSynthesis.getVoices().filter(item => item.localService) : []

/** Older Android WebViews have AbortController but no AbortSignal.any.
 * @param {AbortSignal} parent @param {number} milliseconds
 */
function withTimeout(parent, milliseconds) {
  const controller = new AbortController()
  const cancel = () => {
    clearTimeout(timer)
    parent.removeEventListener('abort', cancel)
    controller.abort()
  }
  const timer = setTimeout(cancel, milliseconds)
  if (parent.aborted) cancel()
  else parent.addEventListener('abort', cancel)
  return { signal: controller.signal, cancel }
}

/** @param {EventTarget} target @param {string} event @param {AbortSignal} signal @returns {Promise<void>} */
function waitFor(target, event, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')
    const cleanup = () => {
      target.removeEventListener(event, done)
      target.removeEventListener('error', failed)
      signal.removeEventListener('abort', failed)
    }
    const done = () => { cleanup(); resolve() }
    const failed = () => { cleanup(); reject(new Error('The voice could not be played.')) }
    target.addEventListener(event, done)
    target.addEventListener('error', failed)
    signal.addEventListener('abort', failed)
  })
}

/** @param {Response} response @param {MediaSource} source @param {AbortSignal} signal */
async function streamMp3(response, source, signal) {
  await waitFor(source, 'sourceopen', signal)
  const buffer = source.addSourceBuffer('audio/mpeg')
  const reader = response.body?.getReader()
  if (!reader) throw new Error('The voice could not be played.')
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')
      if (done) break
      buffer.appendBuffer(new Uint8Array(value))
      await waitFor(buffer, 'updateend', signal)
    }
    source.endOfStream()
  } finally {
    reader.releaseLock()
  }
}

/** @param {Response} response @param {AbortSignal} signal @param {() => void} started */
async function play(response, signal, started) {
  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')
  const kind = response.headers.get('content-type')
  const progressive = kind === 'audio/mpeg' && typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/mpeg')
  const source = progressive ? new MediaSource() : await response.blob()
  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')
  const audio = new Audio()
  const url = URL.createObjectURL(source)
  const { signal: playback, cancel } = withTimeout(signal, 180_000)
  const pause = () => audio.pause()
  playback.addEventListener('abort', pause)
  try {
    audio.onplaying = () => { if (!playback.aborted) started() }
    audio.playbackRate = rate()
    audio.src = url
    await Promise.all([
      progressive ? streamMp3(response, /** @type {MediaSource} */ (source), playback) : undefined,
      waitFor(audio, 'ended', playback),
      audio.play(),
    ])
  } finally {
    cancel()
    audio.onplaying = null
    audio.removeAttribute('src')
    URL.revokeObjectURL(url)
  }
}

/** @param {string} text @param {AbortSignal} signal @param {() => void} started */
async function sayOffline(text, signal, started) {
  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')
  if (!('speechSynthesis' in window)) throw new Error('The offline voice is unavailable.')
  if (!speechSynthesis.getVoices().length) {
    // Some Android clients enumerate voices asynchronously on first use.
    const enumeration = withTimeout(signal, 2000)
    await waitFor(speechSynthesis, 'voiceschanged', enumeration.signal).catch(() => undefined).finally(enumeration.cancel)
  }
  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError')
  const voice = offlineVoices().find(item => item.voiceURI === backupVoice())
  if (voice === undefined) throw new Error('The offline voice is unavailable.')
  const utterance = new SpeechSynthesisUtterance(text)
  utterance.voice = voice
  utterance.lang = voice.lang
  utterance.rate = rate()
  utterance.onstart = started
  await new Promise((resolve, reject) => {
    const cancel = () => { speechSynthesis.cancel(); done(false) }
    const limit = setTimeout(cancel, 5000 + text.length * 240 / utterance.rate)
    const done = (/** @type {boolean} */ played) => {
      clearTimeout(limit)
      signal.removeEventListener('abort', cancel)
      if (played) resolve(undefined)
      else reject(new Error('The offline voice is unavailable.'))
    }
    signal.addEventListener('abort', cancel)
    utterance.onend = () => done(true)
    utterance.onerror = () => done(false)
    speechSynthesis.speak(utterance)
  })
}

/** Only the current segment and its immediate successor may use a speech service. */
export class Speaker {
  /** @param {string} [revision] pin all prefetched sentences to this call's settings */
  constructor(revision) { this.revision = revision }

  /** @type {{ text: string, audio?: Promise<Response> }[]} */
  #queue = []
  /** @type {AbortController | undefined} */
  #current
  #playing = false
  /** @type {() => void} */
  onIdle = () => undefined
  /** @type {() => void} */
  onPlaying = () => undefined
  /** @type {(message: string) => void} */
  onProblem = () => undefined

  get isSpeaking() { return this.#current !== undefined }
  get isPlaying() { return this.#playing }

  /** @param {string} text */
  say(text) {
    for (const part of sentences(text)) this.#queue.push({ text: part })
    if (!this.#queue.length) return
    const active = this.#current
    if (!active) this.#current = new AbortController()
    this.#prefetch()
    if (!active && this.#current) void this.#run(this.#current)
  }

  #prefetch() {
    if (!this.#current) return
    for (const next of this.#queue.slice(0, 2)) {
      if (!next.audio) {
        next.audio = speechAudio(next.text, this.#current.signal, this.revision)
        // A prefetched request can fail or be cancelled before its turn to play.
        void next.audio.catch(() => undefined)
      }
    }
  }

  stop() {
    const current = this.#current
    this.#queue = []
    this.#current = undefined
    this.#playing = false
    current?.abort()
    this.onIdle()
  }

  /** @param {AbortController} current */
  async #run(current) {
    const signal = current.signal
    const started = () => {
      if (signal.aborted) return
      this.#playing = true
      this.onPlaying()
    }
    try {
      while (!signal.aborted && this.#queue.length) {
        this.#prefetch()
        const next = this.#queue[0]
        if (!next?.audio) break
        try {
          await play(await next.audio, signal, started)
        } catch (error) {
          if (signal.aborted) return
          // Do not replay any part of an interrupted sentence or read after signing out.
          if (this.#playing || error instanceof SignedOutError || !backupVoice()) throw error
          this.onProblem('Speech service unavailable. Using the offline backup.')
          await sayOffline(next.text, signal, started)
        }
        if (signal.aborted) return
        this.#playing = false
        this.#queue.shift()
      }
    } catch (error) {
      if (!signal.aborted) this.onProblem(error instanceof Error ? error.message : String(error))
    } finally {
      if (current === this.#current) this.stop()
    }
  }
}

const reader = new Speaker()
export function stopReading() { reader.stop() }

/** @param {string} text @param {(message: string) => void} onProblem */
export function readAloud(text, onProblem) {
  if (reader.isSpeaking) { reader.stop(); return }
  reader.onProblem = onProblem
  reader.say(text)
}

/** Reads text aloud, with this device's own voice or with the one that the server makes. */

import { call } from './api.js'

/** The value of the voice setting that means: use the server's voice. */
export const SERVER_VOICE = 'server'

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

const usesServer = () => localStorage.getItem('nyx.voice') === SERVER_VOICE
const rate = () => Number(localStorage.getItem('nyx.rate') ?? 1) || 1

/** Say pieces of text one after the other. */
export class Speaker {
  /** @type {{ text: string, audio: Promise<HTMLAudioElement> | undefined }[]} */
  #queue = []
  /** @type {(() => void) | undefined} */
  #stopCurrent
  #running = false
  /** @type {() => void} */
  onIdle = () => undefined
  /** @type {(message: string) => void} */
  onProblem = () => undefined

  get isSpeaking() { return this.#running }

  /** @param {string} text */
  say(text) {
    const words = spokenForm(text)
    if (!/[\p{L}\p{N}]/u.test(words)) return
    const audio = usesServer() ? fetchVoice(words) : undefined
    audio?.catch(() => undefined)
    this.#queue.push({ text: words, audio })
    void this.#run()
  }

  stop() {
    this.#queue = []
    this.#stopCurrent?.()
  }

  async #run() {
    if (this.#running) return
    this.#running = true
    for (let next = this.#queue.shift(); next !== undefined; next = this.#queue.shift()) {
      try {
        await (next.audio === undefined ? this.#sayHere(next.text) : this.#play(await next.audio))
      } catch (error) {
        this.onProblem(error instanceof Error ? error.message : String(error))
      }
    }
    this.#running = false
    this.onIdle()
  }

  /** @param {HTMLAudioElement} audio @returns {Promise<void>} */
  #play(audio) {
    return new Promise((resolve, reject) => {
      this.#stopCurrent = () => { audio.pause(); resolve() }
      audio.onended = () => resolve()
      audio.onerror = () => reject(new Error('The voice could not be played.'))
      audio.playbackRate = rate()
      audio.play().catch(reject)
    })
  }

  /** @param {string} text @returns {Promise<void>} */
  #sayHere(text) {
    if (!('speechSynthesis' in window)) throw new Error('This device has no voice.')
    return new Promise((resolve) => {
      const speech = new SpeechSynthesisUtterance(text)
      const voice = speechSynthesis.getVoices().find(item => item.voiceURI === localStorage.getItem('nyx.voice'))
      if (voice !== undefined) { speech.voice = voice; speech.lang = voice.lang }
      speech.rate = rate()
      // Some devices never say that they are done, or have no voice at all.
      const limit = setTimeout(() => { speechSynthesis.cancel(); resolve() }, 3000 + text.length * 130 / speech.rate)
      const done = () => { clearTimeout(limit); resolve() }
      this.#stopCurrent = () => { speechSynthesis.cancel(); done() }
      speech.onend = done
      speech.onerror = done
      speechSynthesis.speak(speech)
    })
  }
}

/** @param {string} text */
async function fetchVoice(text) {
  const { mimeType, audio } = await call('/api/voice/speak', { text })
  return new Audio(`data:${mimeType};base64,${audio}`)
}

const reader = new Speaker()
/** Read an answer aloud. Pressing again stops it. @param {string} text @param {(message: string) => void} onProblem */
export function readAloud(text, onProblem) {
  if (reader.isSpeaking) { reader.stop(); return }
  reader.onProblem = onProblem
  for (const part of sentences(text)) reader.say(part)
}

/** @param {string} text Pieces that sound natural on their own. */
export const sentences = text => spokenForm(text).match(/[^.!?。！？]+[.!?。！？]*\s*/g) ?? []

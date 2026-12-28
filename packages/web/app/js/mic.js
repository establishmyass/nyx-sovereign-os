/** The microphone, as plain 16 kHz sound that every speech service understands. */

const RATE = 16_000
/** One block of sound, in milliseconds. */
export const BLOCK_MS = 512 / RATE * 1000

/** @returns {any} */
export function browserSpeechCtor() {
  return typeof window === 'undefined' ? undefined : (/** @type {any} */ (window).SpeechRecognition ?? /** @type {any} */ (window).webkitSpeechRecognition)
}

/** Some browsers revoke a one-time permission without ending the current track.
 * SpeechRecognition has its own initial authorization and reports denial via onerror.
 * @param {AbortSignal} signal @param {() => void} stop @param {boolean} [activeTrack]
 */
export function onMicRevoked(signal, stop, activeTrack = true) {
  void navigator.permissions?.query({ name: /** @type {PermissionName} */ ('microphone') }).then(permission => {
    if (signal.aborted) return
    permission.addEventListener('change', () => { if (permission.state !== 'granted') stop() }, { signal })
    if (activeTrack && permission.state === 'denied') stop()
  }).catch(() => { /* Track and recognition errors still work when query is unsupported. */ })
}

/**
 * @param {(block: Float32Array, loudness: number) => void} onBlock
 * @param {AbortSignal} [signal]
 * @param {() => void} [onLost] stop the entire call when the input disappears
 * @returns {Promise<(() => void) & { mute: (muted: boolean) => void }>} closes the microphone
 */
export async function openMic(onBlock, signal, onLost) {
  let sound
  try {
    sound = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
  } catch (error) {
    throw new Error(error instanceof DOMException && error.name === 'NotFoundError'
      ? 'This device has no microphone.'
      : 'Nyx may not use the microphone. You can allow it in the site settings.')
  }
  /** @type {AudioContext | undefined} */
  let context
  /** @type {AudioWorkletNode | undefined} */
  let node
  let closed = false
  const listeners = new AbortController()
  const close = () => {
    if (closed) return
    closed = true
    listeners.abort()
    signal?.removeEventListener('abort', close)
    if (node) node.port.onmessage = null
    for (const track of sound.getTracks()) track.stop()
    void context?.close()
  }
  close.mute = (/** @type {boolean} */ muted) => {
    for (const track of sound.getAudioTracks()) track.enabled = !muted
  }
  try {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
    signal?.addEventListener('abort', close)
    if (onLost) {
      const lost = () => { if (!closed) { close(); onLost() } }
      const untilClosed = { signal: listeners.signal }
      sound.addEventListener?.('inactive', lost, untilClosed)
      if (sound.active === false) throw new Error('Microphone unavailable.')
      const tracks = sound.getAudioTracks()
      if (tracks.length) onMicRevoked(listeners.signal, lost)
      for (const track of tracks) {
        if (track.readyState !== 'live' || track.muted) throw new Error('Microphone unavailable.')
        track.addEventListener('ended', lost, untilClosed)
        track.addEventListener('mute', lost, untilClosed)
      }
    }
    context = new AudioContext({ sampleRate: RATE })
    await context.audioWorklet.addModule('/app/js/mic-worklet.js')
    if (closed || signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
    node = new AudioWorkletNode(context, 'nyx-mic', { numberOfOutputs: 0 })
    node.port.onmessage = ({ data }) => {
      let sum = 0
      for (const value of data) sum += value * value
      onBlock(data, Math.sqrt(sum / data.length))
    }
    context.createMediaStreamSource(sound).connect(node)
    await context.resume()
    if (closed || signal?.aborted) throw new DOMException('Cancelled', 'AbortError')
    return close
  } catch (error) {
    close()
    throw error
  }
}

/** @param {Float32Array[]} blocks @returns {string} a WAV file in base64 */
export function toWav(blocks) {
  const samples = blocks.reduce((sum, block) => sum + block.length, 0)
  const bytes = new Uint8Array(44 + samples * 2)
  const view = new DataView(bytes.buffer)
  const words = (/** @type {number} */ at, /** @type {string} */ value) => { for (let i = 0; i < value.length; i += 1) bytes[at + i] = value.charCodeAt(i) }
  words(0, 'RIFF')
  view.setUint32(4, 36 + samples * 2, true)
  words(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, RATE, true)
  view.setUint32(28, RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  words(36, 'data')
  view.setUint32(40, samples * 2, true)
  let at = 44
  for (const block of blocks) {
    for (const value of block) {
      view.setInt16(at, Math.max(-1, Math.min(1, value)) * 32_767, true)
      at += 2
    }
  }
  let text = ''
  for (let i = 0; i < bytes.length; i += 32_768) text += String.fromCharCode(...bytes.subarray(i, i + 32_768))
  return btoa(text)
}

/** Silence that ends a sentence, in milliseconds. */
const END_OF_SPEECH = 900
const SHORTEST_SPEECH = 250
const LONGEST_SPEECH = 120_000
/** Sound from before the first loud moment, so that the first syllable isn't lost. */
const LEAD_IN = 350

/**
 * Notices when somebody speaks. The room's own noise is measured all the time, so it works beside a fan too.
 * Kept apart from the microphone, so that it can be tested.
 */
export class SpeechDetector {
  /** @type {any[]} */
  #lead = []
  /** @type {any[]} */
  #speech = []
  #noise = 0.004
  #loud = 0
  #quiet = 0
  isSpeech = false

  /** @param {number} [pause] silence needed before transcription */
  constructor(pause = END_OF_SPEECH) { this.pause = pause }

  /**
   * @param {any} block @param {number} loudness @param {boolean} [isTalking] audio is playing, so reject residual echo
   * @returns {{ type: 'start' } | { type: 'end', blocks: any[] } | { type: 'dropped' } | undefined}
   */
  add(block, loudness, isTalking = false) {
    const limit = Math.max(isTalking ? 0.035 : 0.012, this.#noise * (isTalking ? 6 : 3))
    const isLoud = loudness > (this.isSpeech ? limit * 0.6 : limit)
    if (!isLoud) this.#noise += (loudness - this.#noise) * (loudness < this.#noise ? 0.2 : 0.01)

    if (!this.isSpeech) {
      this.#lead.push(block)
      this.#loud = isLoud ? this.#loud + BLOCK_MS : Math.max(0, this.#loud - BLOCK_MS)
      const needed = isTalking ? 240 : 90
      while (this.#lead.length * BLOCK_MS > LEAD_IN + needed) this.#lead.shift()
      if (this.#loud < needed) return undefined
      this.isSpeech = true
      this.#speech = this.#lead
      this.#lead = []
      this.#quiet = 0
      return { type: 'start' }
    }

    this.#speech.push(block)
    this.#loud += isLoud ? BLOCK_MS : 0
    this.#quiet = isLoud ? 0 : this.#quiet + BLOCK_MS
    if (this.#quiet < this.pause && this.#speech.length * BLOCK_MS < LONGEST_SPEECH) return undefined
    const blocks = this.#speech
    const isLongEnough = this.#loud >= SHORTEST_SPEECH
    this.reset()
    return isLongEnough ? { type: 'end', blocks } : { type: 'dropped' }
  }

  reset() {
    this.isSpeech = false
    this.#speech = []
    this.#lead = []
    this.#loud = 0
    this.#quiet = 0
  }
}

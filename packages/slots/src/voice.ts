/**
 * The slot for ears and a voice: services of a provider, or a program beside her on the owner's own computers.
 *
 * What is spoken is only ever words to her. It is no sign of who speaks, so no maker says who it was, and nothing that
 * is said aloud answers a question about money or about something that can't be undone.
 * @module @nyx-os/slots/voice
 */

import { isHostersOwn, isLocalHost, type SlotMaker } from '@nyx-os/kernel'

export const VOICE_SLOT = 'voice'

export interface Recording {
  readonly bytes: Buffer
  readonly mimeType: string
}

/** A stream is played as soon as the browser has enough data. Buffered providers can still return a Recording. */
export interface SpeechStream {
  readonly mimeType: string
  readonly chunks: AsyncIterable<Uint8Array>
}

/** No embedded secrets, vendor metadata destinations, query-string tokens, or plaintext Internet speech. */
export function isSpeechEndpoint(address: string): boolean {
  if (address.length > 1024 || !/^(?:https?|tcp):\/\/[^/]/i.test(address) || /[\s\\?#]/.test(address) || !URL.canParse(address)) return false
  const url = new URL(address)
  if (url.username || url.password || isHostersOwn(url.hostname) || url.port === '0') return false
  if (url.protocol === 'https:') return true
  if (!isLocalHost(url.hostname)) return false
  return url.protocol === 'http:' || (url.protocol === 'tcp:' && url.port !== '' && (url.pathname === '/' || url.pathname === ''))
}

export interface VoiceWay {
  /** The owner's own server for this. Empty when the maker works with a key at its own address. */
  readonly address: string
  readonly key: string
  /** A setting that only some makers know, such as the name of a model. */
  readonly setting: (name: string) => string | undefined
  readonly signal: AbortSignal
}

export interface VoiceMaker extends SlotMaker {
  /** Whether it knows how to talk to what stands at an address of the owner. */
  readonly takes?: (address: string) => boolean
  /** The words in a recording. An empty text means that nobody said anything. */
  readonly hear?: (recording: Recording, about: { readonly language?: string }, way: VoiceWay) => Promise<string>
  /** A server-side SDP exchange only. The microphone and remote audio use a peer connection. */
  readonly negotiate?: (offer: string, about: { readonly model: string, readonly voice: string }, way: VoiceWay) => Promise<string>
  readonly speak?: (words: string, about: { readonly voice?: string }, way: VoiceWay) => Promise<Recording | SpeechStream>
}

/** Sound as plain numbers, as it lies in a WAV file: 16 bits for each, the small end first. */
export interface PlainSound {
  readonly rate: number
  readonly channels: number
  readonly bytes: Buffer
}

/** The plain sound in a WAV file, or undefined when it is something else. */
export function readWav(file: Buffer): PlainSound | undefined {
  if (file.length < 44 || file.toString('latin1', 0, 4) !== 'RIFF' || file.toString('latin1', 8, 12) !== 'WAVE') return undefined
  let format: { readonly rate: number, readonly channels: number } | undefined
  for (let at = 12; at + 8 <= file.length;) {
    const [name, size] = [file.toString('latin1', at, at + 4), file.readUInt32LE(at + 4)]
    const start = at + 8
    if (name === 'fmt ' && size >= 16 && start + 16 <= file.length) {
      if (file.readUInt16LE(start) !== 1 || file.readUInt16LE(start + 14) !== 16) return undefined
      format = { channels: file.readUInt16LE(start + 2), rate: file.readUInt32LE(start + 4) }
      if (format.channels < 1 || format.channels > 8 || format.rate < 8000 || format.rate > 192_000) return undefined
    }
    // A recorder that was stopped in a hurry may promise more than there is.
    if (name === 'data') return format === undefined ? undefined : { ...format, bytes: file.subarray(start, Math.min(file.length, start + size)) }
    at = start + size + size % 2
  }
  return undefined
}

export function writeWav({ rate, channels, bytes }: PlainSound): Buffer {
  const head = Buffer.alloc(44)
  head.write('RIFF', 0, 'latin1')
  head.writeUInt32LE(36 + bytes.length, 4)
  head.write('WAVEfmt ', 8, 'latin1')
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(channels, 22)
  head.writeUInt32LE(rate, 24)
  head.writeUInt32LE(rate * channels * 2, 28)
  head.writeUInt16LE(channels * 2, 32)
  head.writeUInt16LE(16, 34)
  head.write('data', 36, 'latin1')
  head.writeUInt32LE(bytes.length, 40)
  return Buffer.concat([head, bytes])
}

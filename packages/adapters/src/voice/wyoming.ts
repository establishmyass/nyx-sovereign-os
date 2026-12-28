/**
 * Ears and a voice in a program beside her, over the Wyoming protocol, which Home Assistant and its helpers speak. So
 * faster-whisper, Piper and many others work without a line of code for any of them.
 *
 * A message is a line of JSON, then as many bytes of JSON and as many bytes of sound as that line says.
 * @module @nyx-os/adapters/voice/wyoming
 */

import { connect, type Socket } from 'node:net'
import { openLine, readWayOut } from '@nyx-os/kernel'
import { isSpeechEndpoint, readWav, writeWav, type VoiceMaker } from '@nyx-os/slots'

const MOST_IN_A_HEAD = 100_000
const MOST_DATA = 5_000_000
const MOST_SOUND = 60_000_000
/** As much sound in one message as others send too. */
const PIECE = 16_384
/** As much as somebody says in some hours. */
const MOST_WORDS = 200_000

export interface WyomingEvent {
  readonly type: string
  readonly data: Readonly<Record<string, unknown>>
  readonly payload: Buffer
}

export function writeEvent(type: string, data: object = {}, payload: Buffer = Buffer.alloc(0)): Buffer {
  const words = Buffer.from(JSON.stringify(data))
  return Buffer.concat([Buffer.from(`${JSON.stringify({ type, data_length: words.length, payload_length: payload.length })}\n`), words, payload])
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const lengthOf = (value: unknown, most: number): number => {
  if (value === undefined || value === null) return 0
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > most) throw new Error('It says something that makes no sense.')
  return value
}

const read = (words: Buffer): unknown => { try { return JSON.parse(words.toString('utf8')) } catch { throw new Error('What answers there doesn\'t speak Wyoming.') } }

/** Read message after message. What is in the line itself and what follows as bytes counts together. */
export async function* readEvents(from: AsyncIterable<Buffer>): AsyncGenerator<WyomingEvent> {
  // The pieces are put together only when a whole message is there, because a long one can come in very many.
  let parts: Buffer[] = []
  let size = 0
  const cut = (end: number): Buffer => {
    const whole = Buffer.concat(parts)
    ;[parts, size] = [[whole.subarray(end)], whole.length - end]
    return whole.subarray(0, end)
  }
  let head: { readonly said: Record<string, unknown>, readonly data: number, readonly payload: number } | undefined
  for await (const chunk of from) {
    let mayEnd = head === undefined && chunk.includes(10)
    parts.push(chunk)
    size += chunk.length
    for (;;) {
      if (head === undefined) {
        const end = mayEnd ? Buffer.concat(parts).indexOf(10) : -1
        if (end < 0) { if (size > MOST_IN_A_HEAD) throw new Error('It says more than fits.'); break }
        const said = read(cut(end + 1))
        if (!isRecord(said)) throw new Error('It says something that makes no sense.')
        head = { said, data: lengthOf(said.data_length, MOST_DATA), payload: lengthOf(said.payload_length, MOST_SOUND) }
      }
      if (size < head.data + head.payload) break
      const body = cut(head.data + head.payload)
      const more = head.data === 0 ? {} : read(body.subarray(0, head.data))
      const { said, data } = head
      head = undefined
      mayEnd = true
      yield { type: String(said.type), data: { ...(isRecord(said.data) ? said.data : {}), ...(isRecord(more) ? more : {}) }, payload: Buffer.from(body.subarray(data)) }
    }
  }
}

async function reach(address: string, signal: AbortSignal): Promise<Socket> {
  const { hostname, port } = new URL(address)
  const host = hostname.replace(/^\[|\]$/g, '')
  const wayOut = readWayOut()
  if (wayOut !== undefined) return openLine(wayOut.owner, { host, port: Number(port) }, { signal })
  return new Promise((resolve, reject) => {
    const line = connect({ host, port: Number(port), signal })
    line.once('error', reject)
    line.once('connect', () => { line.off('error', reject); resolve(line) })
  })
}

/** Say something to the program, and hear what comes back until `heard` has what it wants. */
async function talk<T>(address: string, signal: AbortSignal, say: (line: Socket) => void, heard: (event: WyomingEvent) => T | undefined): Promise<T> {
  let line: Socket
  try { line = await reach(address, signal) } catch (error) {
    if (signal.aborted) throw signal.reason
    throw new Error(`Nothing answers at ${address}. Is the program running there?`, { cause: error })
  }
  let broke: Error | undefined
  line.on('error', (error) => { broke = error })
  const stop = (): void => { line.destroy() }
  signal.addEventListener('abort', stop, { once: true })
  try {
    say(line)
    for await (const event of readEvents(line as AsyncIterable<Buffer>)) {
      if (event.type === 'error') throw new Error(typeof event.data.text === 'string' ? event.data.text.slice(0, 300) : 'The program says that something went wrong.')
      const result = heard(event)
      if (result !== undefined) return result
    }
    throw broke ?? new Error('The program hung up before it was done.')
  } catch (error) {
    if (signal.aborted) throw signal.reason
    throw error
  } finally {
    signal.removeEventListener('abort', stop)
    line.destroy()
  }
}

const number = (value: unknown, otherwise: number): number => typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : otherwise

export const wyoming: VoiceMaker = {
  id: 'wyoming', name: 'Your own voice program',
  takes: address => /^tcp:\/\/(?:[^\s/:@]+|\[[\da-f:]+\]):\d{1,5}\/?$/i.test(address) && isSpeechEndpoint(address),

  async hear({ bytes, mimeType }, { language }, { address, signal }) {
    const sound = readWav(bytes)
    if (sound === undefined) throw new Error(`Your own voice program hears only plain sound (WAV), and this is ${mimeType || 'something else'}.`)
    const { rate, channels } = sound
    const about = { rate, width: 2, channels }
    return talk(address, signal, (line) => {
      line.write(writeEvent('transcribe', language === undefined ? {} : { language }))
      line.write(writeEvent('audio-start', about))
      for (let at = 0; at < sound.bytes.length; at += PIECE) line.write(writeEvent('audio-chunk', about, sound.bytes.subarray(at, at + PIECE)))
      line.write(writeEvent('audio-stop'))
    }, ({ type, data }) => type === 'transcript' ? String(data.text ?? '').slice(0, MOST_WORDS).trim() : undefined)
  },

  async speak(words, { voice }, { address, signal }) {
    const pieces: Buffer[] = []
    let size = 0
    let about = { rate: 22_050, channels: 1 }
    return talk(address, signal, (line) => { line.write(writeEvent('synthesize', { text: words, ...(voice === undefined ? {} : { voice: { name: voice } }) })) }, ({ type, data, payload }) => {
      if (type === 'audio-start' || (type === 'audio-chunk' && size === 0)) {
        if (data.width !== undefined && data.width !== 2) throw new Error('This voice makes a kind of sound that can\'t be played.')
        about = { rate: number(data.rate, about.rate), channels: number(data.channels, about.channels) }
        if (about.rate > 384_000 || about.channels > 8) throw new Error('This voice makes a kind of sound that can\'t be played.')
      }
      if (type === 'audio-chunk') {
        size += payload.length
        if (size > MOST_SOUND) throw new Error('This voice doesn\'t stop.')
        pieces.push(payload)
      }
      if (type !== 'audio-stop') return undefined
      if (size === 0) throw new Error('This voice said nothing.')
      return { bytes: writeWav({ ...about, bytes: Buffer.concat(pieces) }), mimeType: 'audio/wav' }
    })
  },
}

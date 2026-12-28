import { mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttp, type Server as HttpServer } from 'node:http'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CredentialsVault, NyxKernel } from '@nyx-os/kernel'
import { VOICE_MAKERS, geminiVoice, readEvents, writeEvent, type WyomingEvent } from '../../adapters/src/index.ts'
import { readWav, writeWav } from '../../slots/src/index.ts'
import { NyxVoiceService } from '../src/index.ts'

const tone = Buffer.from(Array.from({ length: 40_000 }, (_none, i) => i % 251))
const wav = writeWav({ rate: 16_000, channels: 1, bytes: tone })

describe('speech services', () => {
  let folder: string
  let kernel: NyxKernel
  let vault: CredentialsVault
  let voice: NyxVoiceService
  let program: Server
  let heard: WyomingEvent[]
  /** What the program answers when somebody is done speaking to it. */
  let answer: (event: WyomingEvent, line: Socket) => void
  let provider: HttpServer
  let asked: { path: string, auth: string | undefined, body: string }[]
  let toGemini: string[]

  const portOf = (server: Server | HttpServer): number => (server.address() as AddressInfo).port
  const own = (): string => `tcp://127.0.0.1:${portOf(program)}`

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-voice-'))
    ;[heard, asked, toGemini] = [[], [], []]
    answer = ({ type }, line) => {
      if (type === 'audio-stop') line.write(writeEvent('transcript', { text: ' Good morning. ' }))
      if (type === 'synthesize') {
        line.write(writeEvent('audio-start', { rate: 22_050, width: 2, channels: 1 }))
        for (let at = 0; at < tone.length; at += 15_000) line.write(writeEvent('audio-chunk', { rate: 22_050, width: 2, channels: 1 }, tone.subarray(at, at + 15_000)))
        line.write(writeEvent('audio-stop'))
      }
    }
    program = createServer((line) => {
      line.on('error', () => undefined)
      void (async () => { for await (const event of readEvents(line as AsyncIterable<Buffer>)) { heard.push(event); answer(event, line) } })().catch(() => { line.destroy() })
    })
    provider = createHttp((req, res) => {
      const parts: Buffer[] = []
      req.on('data', (part: Buffer) => { parts.push(part) })
      req.on('end', () => {
        asked.push({ path: req.url ?? '', auth: req.headers.authorization, body: Buffer.concat(parts).toString('latin1') })
        if (req.url?.startsWith('/moved') === true) { res.writeHead(307, { location: '/v1/audio/transcriptions' }).end(); return }
        res.setHeader('content-type', req.url?.endsWith('speech') === true ? 'audio/mpeg' : 'application/json')
        res.end(req.url?.endsWith('speech') === true ? 'sound' : '{"text":" From the provider. "}')
      })
    })
    for (const server of [program, provider]) await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done) })
    kernel = new NyxKernel()
    vault = new CredentialsVault({ homeDir: folder, env: {} })
    kernel.provide('vault', vault)
    voice = await kernel.mount(new NyxVoiceService())
    for (const maker of [...VOICE_MAKERS, geminiVoice(async ({ mimeType }) => { toGemini.push(mimeType); return ' From Gemini. ' })]) voice.connect(maker)
  })
  afterEach(async () => {
    await kernel.shutdown()
    program.close()
    provider.close()
    rmSync(folder, { recursive: true, force: true })
  })

  it('cancels a revoked call before reading settings or dispatching to an adapter', async () => {
    const revoked = new Error('The call was cancelled.')
    await expect(voice.negotiate('discarded', AbortSignal.abort(revoked))).rejects.toBe(revoked)
    expect(asked).toHaveLength(0)
  })

  it('hears with a program of the owner over the Wyoming protocol', async () => {
    vault.setSecret('SOVEREIGN_PC_STT_URL', own())
    expect([voice.canHear(), voice.canSpeak()]).toEqual([true, false])
    expect(await voice.hear({ bytes: wav, mimeType: 'audio/wav' }, { language: 'de' })).toBe('Good morning.')
    expect(heard[0]).toMatchObject({ type: 'transcribe', data: { language: 'de' } })
    expect(heard[1]).toMatchObject({ type: 'audio-start', data: { rate: 16_000, width: 2, channels: 1 } })
    expect(heard.at(-1)?.type).toBe('audio-stop')
    expect(Buffer.concat(heard.map(({ payload }) => payload)).equals(tone)).toBe(true)
  })

  it('speaks with one, and the sound comes back as a file that every browser plays', async () => {
    vault.setSecret('SOVEREIGN_TTS_URL', own())
    const { bytes, mimeType } = await voice.speak('Good morning, Ada.', { voice: 'amy' })
    expect(mimeType).toBe('audio/wav')
    expect(readWav(bytes)).toMatchObject({ rate: 22_050, channels: 1 })
    expect(readWav(bytes)?.bytes.equals(tone)).toBe(true)
    expect(heard[0]).toMatchObject({ type: 'synthesize', data: { text: 'Good morning, Ada.', voice: { name: 'amy' } } })
  })

  it('gives no recording to a provider while the owner\'s own program is named, also when that is away', async () => {
    vault.setSecret('OPENAI_API_KEY', 'openai-key')
    vault.setSecret('OPENAI_BASE_URL', `http://127.0.0.1:${portOf(provider)}/v1`)
    vault.setSecret('GEMINI_API_KEY', 'gemini-key')
    vault.setSecret('SOVEREIGN_PC_STT_URL', 'tcp://127.0.0.1:1')
    vault.setSecret('SOVEREIGN_TTS_URL', 'tcp://127.0.0.1:1')
    await expect(voice.hear({ bytes: wav, mimeType: 'audio/wav' })).rejects.toThrow('Nothing answers at tcp://127.0.0.1:1. Is the program running there?')
    await expect(voice.speak('Hello')).rejects.toThrow('Nothing answers at')
    vault.setSecret('SOVEREIGN_PC_STT_URL', own())
    await expect(voice.hear({ bytes: Buffer.from('OggS'), mimeType: 'audio/ogg' })).rejects.toThrow('hears only plain sound (WAV), and this is audio/ogg')
    // An address that nobody here knows is no reason to go somewhere else.
    // It says so, and the app doesn't let the browser do it instead.
    for (const odd of ['udp://127.0.0.1:1', '192.168.1.20:8080/v1', 'tcp://no-port']) {
      vault.setSecret('SOVEREIGN_PC_STT_URL', odd)
      expect(voice.canHear()).toBe(true)
      await expect(voice.hear({ bytes: wav, mimeType: 'audio/wav' })).rejects.toThrow('Nobody here knows how to talk to the address')
      expect(await voice.take({ bytes: wav, mimeType: 'audio/wav' })).toMatchObject({ words: '', mayGoOn: false })
    }
    // A server that sends it on to somebody else.
    vault.setSecret('SOVEREIGN_PC_STT_URL', `HTTP://127.0.0.1:${portOf(provider)}/moved`)
    await expect(voice.hear({ bytes: wav, mimeType: 'audio/wav' })).rejects.toThrow('Your own speech server answered with 307')
    expect(asked.splice(0).map(({ path }) => path)).toEqual(['/moved/audio/transcriptions'])
    vault.setSecret('SOVEREIGN_PC_STT_URL', 'http://127.0.0.1:1/v1')
    await expect(voice.hear({ bytes: wav, mimeType: 'audio/wav' })).rejects.toThrow('Nothing answers at http://127.0.0.1:1/v1')
    expect([asked, toGemini]).toEqual([[], []])
  })

  it('goes to OpenAI with its key, to a server of the owner\'s own without it, and to Google when there is nothing else', async () => {
    const base = `http://127.0.0.1:${portOf(provider)}`
    expect([voice.canHear(), voice.canSpeak()]).toEqual([false, false])
    vault.setSecret('GOOGLE_API_KEY', 'gemini-key')
    expect([voice.canHear(), voice.canSpeak()]).toEqual([true, false])
    expect(await voice.hear({ bytes: Buffer.from('OggS'), mimeType: 'audio/ogg' })).toBe('From Gemini.')
    vault.setSecret('OPENAI_API_KEY', 'openai-key')
    vault.setSecret('OPENAI_BASE_URL', `${base}/openai/v1/`)
    expect(await voice.hear({ bytes: Buffer.from('OggS'), mimeType: 'audio/ogg' })).toBe('From the provider.')
    expect(await voice.speak('Hello')).toEqual({ bytes: Buffer.from('sound'), mimeType: 'audio/mpeg' })
    vault.setSecret('SOVEREIGN_PC_STT_URL', `${base}/own/v1`)
    vault.setSecret('SOVEREIGN_TTS_URL', `${base}/own/v1`)
    await voice.hear({ bytes: wav, mimeType: 'audio/wav' })
    vault.setSecret('SOVEREIGN_PC_LLM_API_KEY', 'home-key')
    await voice.speak('Hello')
    expect(asked.map(({ path, auth }) => [path, auth])).toEqual([
      ['/openai/v1/audio/transcriptions', 'Bearer openai-key'], ['/openai/v1/audio/speech', 'Bearer openai-key'],
      ['/own/v1/audio/transcriptions', undefined], ['/own/v1/audio/speech', undefined],
    ])
    expect(asked[0]?.body).toContain('filename="voice.ogg"')
    expect(toGemini).toEqual(['audio/ogg'])
  })

  it('says what is wrong, and waits for nobody forever', async () => {
    vault.setSecret('SOVEREIGN_PC_STT_URL', own())
    vault.setSecret('SOVEREIGN_TTS_URL', own())
    const hear = (signal?: AbortSignal): Promise<string> => voice.hear({ bytes: wav, mimeType: 'audio/wav' }, signal === undefined ? {} : { signal })
    answer = ({ type }, line) => { if (type === 'audio-stop') line.write(writeEvent('error', { text: 'No model' })) }
    await expect(hear()).rejects.toThrow('No model')
    answer = (_event, line) => { line.end() }
    await expect(hear()).rejects.toThrow('hung up before it was done')
    answer = ({ type }, line) => { if (type === 'audio-stop' || type === 'synthesize') line.write('HTTP/1.1 400 Bad Request\r\n\r\n') }
    await expect(hear()).rejects.toThrow('doesn\'t speak Wyoming')
    answer = ({ type }, line) => { if (type === 'audio-stop') line.write('{"type":"transcript","data_length":-5}\n') }
    await expect(hear()).rejects.toThrow('makes no sense')
    answer = ({ type }, line) => { if (type === 'audio-stop') line.write('x'.repeat(200_000)) }
    await expect(hear()).rejects.toThrow('more than fits')
    answer = ({ type }, line) => { if (type === 'synthesize') line.write(writeEvent('audio-stop')) }
    await expect(voice.speak('Hello')).rejects.toThrow('said nothing')
    answer = ({ type }, line) => { if (type === 'synthesize') line.write(writeEvent('audio-start', { rate: 22_050, width: 4, channels: 1 })) }
    await expect(voice.speak('Hello')).rejects.toThrow('can\'t be played')
    for (const about of [{ rate: 1e12, channels: 1 }, { rate: 22_050, channels: 70_000 }]) {
      answer = ({ type }, line) => { if (type === 'synthesize') line.write(writeEvent('audio-start', { ...about, width: 2 })) }
      await expect(voice.speak('Hello')).rejects.toThrow('can\'t be played')
    }
    answer = () => undefined
    await expect(hear(AbortSignal.timeout(50))).rejects.toThrow(/timeout|aborted/i)
  })

  it('reads messages however they are cut, with the data in the line, behind it, or both', async () => {
    const sent = Buffer.concat([
      writeEvent('audio-chunk', { rate: 16_000 }, Buffer.from('a\nb')),
      Buffer.from('{"type":"transcript","data":{"text":"in the line","a":1},"data_length":7}\n{"a":2}'),
      Buffer.from('{"type":"info","data_length":null,"payload_length":null}\n'),
    ])
    const cut = async function* (size: number): AsyncGenerator<Buffer> { for (let at = 0; at < sent.length; at += size) yield sent.subarray(at, at + size) }
    for (const size of [1, 7, 1000]) {
      const events: WyomingEvent[] = []
      for await (const event of readEvents(cut(size))) events.push(event)
      expect(events.map(({ type, data, payload }) => [type, data, payload.toString()])).toEqual([['audio-chunk', { rate: 16_000 }, 'a\nb'], ['transcript', { text: 'in the line', a: 2 }, ''], ['info', {}, '']])
    }
  })

  it('reads a long one in many small pieces without copying it again each time', async () => {
    const long = writeEvent('audio-chunk', {}, Buffer.alloc(30_000_000, 7))
    const pieces = async function* (): AsyncGenerator<Buffer> { for (let at = 0; at < long.length; at += 8192) yield long.subarray(at, at + 8192) }
    const before = performance.now()
    for await (const { payload } of readEvents(pieces())) expect(payload.length).toBe(30_000_000)
    expect(performance.now() - before).toBeLessThan(2000)
  })

  it('knows plain sound from everything else', () => {
    expect(readWav(wav)).toMatchObject({ rate: 16_000, channels: 1 })
    // Another part stands before the sound, and the recorder promised more than there is.
    const listed = Buffer.concat([wav.subarray(0, 36), Buffer.from('LIST\x03\x00\x00\x00abc\x00', 'latin1'), wav.subarray(36)])
    listed.writeUInt32LE(0xFFFFFFFF, 36 + 12 + 4)
    expect(readWav(listed)?.bytes.equals(tone)).toBe(true)
    const floats = Buffer.from(wav)
    floats.writeUInt16LE(3, 20)
    for (const file of [Buffer.alloc(0), Buffer.from('OggS'), wav.subarray(0, 40), floats, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(60)])]) expect(readWav(file)).toBeUndefined()
  })

  it('takes an address only in a form that somebody knows', () => {
    for (const address of ['tcp://192.168.1.20:10300', 'tcp://piper:10200/', 'tcp://[::1]:10300', 'http://192.168.1.20:8080/v1', 'https://voice.example.com/v1']) expect(voice.knows(address), address).toBe(true)
    for (const address of ['', 'tcp://192.168.1.20', 'tcp://user@host:1', 'tcp://host:99999', 'file:///etc/passwd', 'unix:///run/x.sock', 'http://', 'https://user:pass@example.com/v1', 'https://example.com/v1?key=secret', 'http://voice.example.org', 'http://169.254.169.254/v1', 'tcp://example.org:9000', 'https://voice.example.org/v1#fragment']) expect(voice.knows(address), address).toBe(false)
  })
})

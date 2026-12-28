import { createServer } from 'node:http'
import { writeWav } from '../../../packages/slots/dist/voice.js'

export const title = 'A local speech service plays audio through Nyx and stops when interrupted'

export default async function ({ page, api, until, answer }) {
  const heard = []
  const recordings = []
  let pending = false
  let abandoned = false
  const provider = createServer((req, res) => {
    const parts = []
    req.on('data', data => parts.push(data))
    req.on('end', () => {
      if (req.url.endsWith('/audio/transcriptions')) {
        recordings.push(res)
        return
      }
      heard.push({ ...JSON.parse(Buffer.concat(parts).toString()), token: req.headers.authorization })
      if (pending) {
        res.once('close', () => { abandoned = true })
        return
      }
      const wav = writeWav({ channels: 1, rate: 16_000, bytes: Buffer.alloc(heard.at(-1).input === 'First answer.' ? 160_000 : 12_800) })
      res.writeHead(200, { 'content-type': 'audio/wav' })
      res.end(wav)
    })
  })
  await new Promise(done => provider.listen(0, '127.0.0.1', done))
  const address = `http://127.0.0.1:${provider.address().port}/v1`
  try {
    await page.size('phone')
    await page.open('/settings?page=voice')
    await page.sees('Speech output')
    await page.press('Service')
    await page.fill('Service address', address)
    await page.fill('Model', 'kokoro')
    await page.fill('Voice ID', 'af_heart')
    await page.fill('Service key', 'stand-in-token')
    await page.press('Save')
    await page.sees('af_heart')
    await page.shot('33-voice-service')
    await page.run(`(() => {
      window.Audio = new Proxy(window.Audio, { construct(target, args) {
        const audio = new target(...args)
        audio.onended = () => { window.played = (window.played ?? 0) + 1 }
        return audio
      } })
    })()`)
    await page.press('Preview voice')
    await until('Audio playback', () => page.run('window.played === 2'))
    if (heard[0]?.voice !== 'af_heart' || heard[0].model !== 'kokoro' || heard[0].token !== 'Bearer stand-in-token') throw new Error('The saved speech settings were not used.')
    pending = true
    const before = heard.length
    await page.press('Preview voice')
    await until('Speech synthesis started', () => heard.length > before)
    await page.press('Preview voice')
    await until('Synthesis cancelled on the server', () => abandoned)
    await page.size('desktop')
    await page.open('/settings?page=voice')
    await page.press('Service')
    if (await page.run('document.getElementById("speech-key").value') !== '') throw new Error('A saved key reached the browser.')
    const fields = () => page.run('["speech-model", "speech-voice", "speech-key"].map(id => document.getElementById(id).value).join("|")')
    await page.fill('Service key', 'temporary')
    await page.fill('Service address', '')
    if (await fields() !== '||') throw new Error('The default service inherited the local model, voice or key.')
    await page.fill('Service address', address)
    if (await fields() !== 'kokoro|af_heart|') throw new Error('Restoring the address should restore only its model and voice.')
    await page.fill('Model', 'new-model')
    await page.fill('Service address', 'https://speech.example/v1')
    if (await fields() !== 'new-model||') throw new Error('Changing services replaced an explicit model choice.')
    await page.press('Cancel')
    await page.shot('33-voice-service')

    pending = false
    answer(/first voice question/, { content: 'First answer.' })
    answer(/next voice question/, { content: 'Next answer.' })
    const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.SpeechRecognition = window.webkitSpeechRecognition = class {
        start() { window.heardBy = this }
        abort() { window.heardBy = undefined }
      }
      window.Audio = new Proxy(window.Audio, { construct(target, args) {
        window.sound = new target(...args)
        return window.sound
      } })
      window.talk = (transcript, isFinal) => window.heardBy.onresult({ resultIndex: 0, results: [Object.assign([{ transcript }], { isFinal })] })
    ` })
    try {
      await page.open('/?call=1')
      await page.sees('Hang up')
      await page.run('window.talk("first voice question", true)')
      await until('Playback during the call', () => page.run('window.sound && !window.sound.paused && window.sound.currentTime > 0'))
      await page.run('window.talk("next", false)')
      if (!await page.run('window.sound.paused && !window.sound.ended && window.heardBy !== undefined')) throw new Error('The interruption did not stop playback while listening.')
      await page.run('window.talk("next voice question", true)')
      await until('The next spoken answer', () => heard.some(item => item.input === 'Next answer.'))
      await page.press('Hang up')
    } finally {
      await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    }
    // Delay the first transcript until a second sentence finishes. Neither is disposable.
    await api('/api/nyx/voice', { listenUrl: address })
    const microphone = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
      Object.defineProperty(navigator, 'mediaDevices', { value: {
        getUserMedia: async () => ({ getTracks: () => [], getAudioTracks: () => [] })
      } })
      window.AudioContext = class {
        audioWorklet = { addModule: async () => {} }
        createMediaStreamSource() { return { connect(node) { window.mic = node.port } } }
        async resume() {}
        async close() {}
      }
      window.AudioWorkletNode = class { port = {} }
      window.speak = () => {
        for (let i = 0; i < 36; i++) window.mic.onmessage({ data: new Float32Array(512).fill(i < 12 ? .2 : 0) })
      }
    ` })
    try {
      answer(/Take notes about tomorrow/, { content: 'Notes ready.' })
      await page.open('/?call=1')
      await until('Microphone started', () => page.run('!!window.mic?.onmessage'))
      await page.run('window.speak()')
      await until('First recording', () => recordings.length === 1)
      await page.run('window.speak()')
      recordings[0].end(JSON.stringify({ text: 'Take notes' }))
      await until('Second recording', () => recordings.length === 2)
      recordings[1].end(JSON.stringify({ text: 'about tomorrow' }))
      await until('Both sentences in one turn', () => heard.some(item => item.input === 'Notes ready.'))
      await page.run('window.speak()')
      await until('Transcribing before hang-up', () => recordings.length === 3)
      await page.press('Hang up')
      await until('Hang-up cancelled transcription', () => recordings[2].destroyed)
    } finally {
      await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: microphone.identifier })
    }
    await page.open('/settings?page=voice')
    await page.press('Service')
    await page.fill('Service address', '')
    await page.press('Save')
    await until('No leftover service or key', async () => {
      const { voice } = await api('/api/nyx')
      return !voice.speakUrl && !voice.speakModel && !voice.speakVoice && !voice.hasSpeakKey
    })
  } finally {
    provider.closeAllConnections()
    provider.close()
    await api('/api/nyx/voice', { speakUrl: '', listenUrl: '' })
  }
}

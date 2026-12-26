/**
 * Ears and a voice behind OpenAI's addresses for speech: at OpenAI with the owner's key, or on a server of their own that
 * answers in the same form, such as whisper.cpp or Kokoro.
 * @module @nyx-os/adapters/voice/openai
 */

import type { VoiceMaker, VoiceWay } from '@nyx-os/slots'

const KINDS = ['webm', 'ogg', 'wav', 'mp4']

async function ask(path: string, { address, key, setting, signal }: VoiceWay, init: { readonly headers?: Record<string, string>, readonly body: BodyInit }): Promise<Response> {
  const isOwn = address !== ''
  const base = (isOwn ? address : setting('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1').replace(/\/+$/, '')
  // The owner's own server never gets the key for OpenAI.
  const used = isOwn ? setting('SOVEREIGN_PC_LLM_API_KEY') ?? '' : key
  // The owner named this one server, so a recording goes nowhere else, also when the server says so.
  const response = await fetch(`${base}${path}`, { method: 'POST', body: init.body, signal, redirect: isOwn ? 'manual' : 'follow', headers: { ...init.headers, ...(used === '' ? {} : { authorization: `Bearer ${used}` }) } }).catch((error: unknown) => {
    if (signal.aborted || !isOwn) throw error
    throw new Error(`Nothing answers at ${base}. Is the server running there?`, { cause: error })
  })
  if (response.ok) return response
  const why = await response.text().catch(() => '')
  throw new Error(`${isOwn ? 'Your own speech server' : 'OpenAI'} answered with ${response.status}. ${why.replace(/\s+/g, ' ').slice(0, 200)}`.trim())
}

export const openaiVoice: VoiceMaker = {
  id: 'openai', name: 'OpenAI', needs: { name: 'OPENAI_API_KEY', label: 'OpenAI' },
  takes: address => /^https?:\/\/[^\s/]+/i.test(address) && URL.canParse(address),

  async hear({ bytes, mimeType }, { language }, way) {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(bytes)], { type: mimeType }), `voice.${KINDS.find(kind => mimeType.includes(kind)) ?? 'mp3'}`)
    form.append('model', way.setting('SOVEREIGN_STT_MODEL') ?? 'gpt-4o-mini-transcribe')
    if (language !== undefined) form.append('language', language)
    const { text = '' } = await (await ask('/audio/transcriptions', way, { body: form })).json() as { text?: string }
    return text.trim()
  },

  async speak(words, { voice }, way) {
    const response = await ask('/audio/speech', way, {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: way.setting('SOVEREIGN_TTS_MODEL') ?? 'gpt-4o-mini-tts', voice: voice ?? 'nova', input: words.slice(0, 4000) }),
    })
    return { bytes: Buffer.from(await response.arrayBuffer()), mimeType: response.headers.get('content-type') ?? 'audio/mpeg' }
  },
}

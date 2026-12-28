/** Speech input and output are independent. Credentials are write-only and belong to one address. */
import { call } from './api.js'
import { ask, h, toast } from './dom.js'
import { isZh, t } from './i18n.js'
import { browserSpeechCtor } from './mic.js'
import { group, row, secretField, selectRow } from './parts.js'
import { backupVoice, offlineVoices, readAloud, stopReading } from './speaker.js'

/** @param {any} voice @param {'listen' | 'speak' | 'realtime'} kind @param {() => unknown} refresh */
async function edit(voice, kind, refresh) {
  const output = kind === 'speak'
  const live = kind === 'realtime'
  const previous = (live ? voice.realtime?.address : voice[kind + 'Url']) ?? ''
  const saved = live ? voice.realtime?.hasKey : output ? voice.hasSpeakKey : voice.hasListenKey
  const input = (/** @type {string} */ name, /** @type {string} */ placeholder, value = '') =>
    h('input', { id: name, name, value, placeholder, type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: 128 })
  const url = input(kind + '-url', 'https://api.openai.com/v1', previous)
  url.inputMode = 'url'
  url.maxLength = 1024
  const model = input('speech-model', live ? 'gpt-realtime' : output ? 'gpt-4o-mini-tts' : 'gpt-4o-mini-transcribe', live ? voice.realtime?.model : voice[kind + 'Model'])
  const name = input('speech-voice', live ? 'marin' : 'nova', live ? voice.realtime?.voice : voice.speakVoice)
  // Only use the saved service's defaults at that address. Preserve explicit edits, in any order.
  for (const field of output || live ? [model, name] : [model]) {
    const original = field.value
    let edited = false
    field.addEventListener('input', () => { edited = true })
    url.addEventListener('input', () => {
      if (!edited) field.value = url.value.trim() === previous ? original : ''
    })
  }
  const key = secretField({ id: 'speech-key', name: 'speech-key', maxlength: 4096 })
  const remove = h('input', { type: 'checkbox' })
  const removeRow = h('label.check', {}, remove, 'Remove saved key')
  const keyRow = h('div', {}, h('label', { for: 'speech-key' }, 'Service key'), key.el, removeRow)
  const modelRow = h('div', {}, h('label', { for: model.id }, 'Model'), model)
  const update = () => {
    const address = url.value.trim()
    const wyoming = !live && /^tcp:\/\//i.test(address)
    const keep = saved && address === previous
    if (live) { model.required = address !== ''; name.required = address !== '' }
    modelRow.hidden = wyoming
    keyRow.hidden = wyoming || address === ''
    removeRow.hidden = !keep
    key.input.placeholder = t(keep ? 'Saved · leave blank to keep' : 'Optional')
    if (output) name.placeholder = wyoming ? t('Optional') : 'nova'
  }
  url.addEventListener('input', () => {
    // A key pasted for the old address must not follow a URL edit.
    key.input.value = ''
    remove.checked = false
    key.input.disabled = false
    update()
  })
  remove.addEventListener('change', () => {
    if (remove.checked) key.input.value = ''
    key.input.disabled = remove.checked
  })
  update()
  const done = await ask({
    title: live ? 'Realtime voice' : output ? 'Speech output' : 'Transcription',
    about: live ? 'Use a trusted WebRTC service compatible with /realtime/calls. Enter its base URL, model and voice. Clear the address to turn it off.' : output
      ? 'Use an OpenAI-compatible endpoint such as Kokoro, or a Wyoming service such as Piper. A blank address uses the saved OpenAI service.'
      : 'Use an OpenAI-compatible speech service or Wyoming. A blank address uses the saved OpenAI or Gemini service, then the browser if neither is configured.',
    fields: [
      h('div', {}, h('label', { for: url.id }, 'Service address'), url),
      modelRow,
      output || live ? h('div', {}, h('label', { for: name.id }, 'Voice ID'), name) : '',
      keyRow,
      h('p.note', {}, 'Changing the address removes its saved key. The service must be reachable from the Nyx server.'),
    ],
    action: 'Save',
    submit: () => live ? call('/api/nyx/realtime', {
      address: url.value, model: model.value, voice: name.value, key: keyRow.hidden ? '' : key.input.value, removeKey: remove.checked,
    }) : call('/api/nyx/voice', {
      [kind + 'Url']: url.value,
      [kind + 'Model']: modelRow.hidden ? '' : model.value,
      [kind + 'Key']: keyRow.hidden ? '' : key.input.value,
      [kind + 'RemoveKey']: remove.checked,
      ...(output ? { speakVoice: name.value } : {}),
    }),
  })
  key.input.value = ''
  if (done) { stopReading(); await refresh() }
}

/** @param {any} data @param {() => unknown} refresh */
export function voicePage({ voice }, refresh) {
  const hasBrowser = browserSpeechCtor() !== undefined
  const backup = h('div')
  const fill = () => {
    const language = isZh() ? 'zh' : navigator.language.slice(0, 2)
    const found = offlineVoices().sort((a, b) => Number(b.lang.startsWith(language)) - Number(a.lang.startsWith(language)) || a.name.localeCompare(b.name))
    const options = found.map(item => /** @type {[string, string]} */ ([item.voiceURI, `${item.name} (${item.lang})`]))
    if (backupVoice() && !found.some(item => item.voiceURI === backupVoice())) options.unshift([backupVoice(), 'Unavailable'])
    backup.replaceChildren(selectRow({
      title: 'Offline backup', options: [['', 'Off'], ...options], value: backupVoice(),
      change: value => { if (value === '') localStorage.removeItem('nyx.voiceBackup'); else localStorage.setItem('nyx.voiceBackup', value) },
    }))
  }
  fill()
  if ('speechSynthesis' in window) speechSynthesis.addEventListener('voiceschanged', fill)
  addEventListener('nyx:settings-closed', () => {
    stopReading()
    if ('speechSynthesis' in window) speechSynthesis.removeEventListener('voiceschanged', fill)
  }, { once: true })
  return [
    group('Speech output', [
      row({ title: 'Service', sub: voice.speakUrl || (voice.canSpeak ? 'Saved OpenAI service' : 'Set up a local or cloud voice'), onclick: () => edit(voice, 'speak', refresh) }),
      voice.canSpeak ? row({ title: 'Voice ID', value: voice.speakVoice || (/^tcp:/i.test(voice.speakUrl) ? 'Default' : 'nova'), onclick: () => edit(voice, 'speak', refresh) }) : '',
      row({ title: 'Preview voice', lead: 'speaker', onclick: () => {
        if (!voice.canSpeak && !backupVoice()) return edit(voice, 'speak', refresh)
        readAloud(t('Good morning. What would you like to work on?'), toast)
      } }),
    ], { note: 'The selected service receives text for calls and read-aloud. Provider charges may apply.' }),
    group('Transcription', [
      row({ title: 'Service', sub: voice.listenUrl || (voice.canListen ? 'Your AI provider' : hasBrowser ? 'This browser' : 'Not set up'), onclick: () => edit(voice, 'listen', refresh) }),
    ], { note: voice.listenUrl ? 'Recordings go only to this speech service. Transcripts are sent to your chat model.'
      : voice.canListen ? 'Your provider receives the recording.' : hasBrowser ? 'The browser may send recordings to its provider.' : 'Set up transcription in Settings → Voice.' }),
    group('Realtime voice', [
      row({ title: 'Direct call service', sub: voice.realtime ? voice.realtime.address + ' · ' + voice.realtime.model : 'Off', onclick: () => edit(voice, 'realtime', refresh) }),
    ], { note: 'An optional direct call with a speech model. Audio and shared images go from this device to the service. No chat history, tools or approvals.' }),
    group('Playback on this device', [
      selectRow({ title: 'Speed', options: [['0.85', 'Slow'], ['1', 'Normal'], ['1.2', 'Fast'], ['1.45', 'Very fast']], value: localStorage.getItem('nyx.rate') ?? '1', change: value => localStorage.setItem('nyx.rate', value) }),
      backup,
    ], { note: 'An offline device voice is used only if the service is unavailable. Leave it off for text only on failure.' }),
  ]
}

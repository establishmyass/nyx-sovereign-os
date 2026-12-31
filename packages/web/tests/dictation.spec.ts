import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chatScreen } from '../app/js/chat.js'
import { t } from '../app/js/i18n.js'

// Exercise the real composer, storage and shortcut logic. Only the DOM, speech
// service, transport and unrelated panels are stand-ins.
vi.mock('../app/js/api.js', () => ({
  call: async (path: string) => {
    if (path === '/api/nyx') return { voice: { canListen } }
    if (path === '/api/voice/transcribe') return transcription.promise
    throw new Error(path)
  },
  newKey: () => 'test', timeZone: () => 'UTC', load: vi.fn(),
  db: { outbox: () => [], addToOutbox: (message: unknown) => enqueue(message) },
}))
vi.mock('../app/js/dom.js', () => ({
  h: (tag: string, props: object, label: string) => {
    const el = { style: {}, classList: { toggle: vi.fn(), contains: () => false }, childElementCount: 1,
      prepend: vi.fn(), addEventListener: vi.fn(), setAttribute: vi.fn(), replaceChildren: vi.fn(), focus: vi.fn(),
      querySelector: () => null, querySelectorAll: (selector: string) => selector.startsWith('.question') && pending ? [card]
        : selector === '.hers' ? [{ contains: (node: unknown) => node === card }] : [],
      getBoundingClientRect: () => ({ top: 0, bottom: 800 }), ...props }
    if (tag === 'textarea') field = Object.assign(el, { value: '', oninput: (props as typeof field).oninput })
    if (tag === 'button.icon.send') send = (props as { onclick: () => void }).onclick
    if (label === 'Restore my draft') restore = (props as { onclick: () => void }).onclick
    return el
  },
  icon: vi.fn(), iconButton: (icon: string, _: string, action: () => void) => { if (icon === 'mic') mic = action; return { classList: { add: vi.fn(), remove: vi.fn() }, setAttribute: vi.fn() } },
  toast: (words: string) => notify(words), buzz: vi.fn(),
}))
vi.mock('../app/js/mic.js', () => ({
  browserSpeechCtor: () => class { start() { recognition = this as unknown as typeof recognition } abort = abort },
  openMic: async (block: (audio: Float32Array) => void) => {
    for (let i = 0; i < 10; i++) block(new Float32Array(512))
    return vi.fn()
  },
  toWav: () => '', BLOCK_MS: 32,
}))
vi.mock('../app/js/chats.js', () => ({
  botOf: (id: string) => id, botSession: (id: string) => id, helperOf: () => ({ name: 'Bot' }), onHome: () => vi.fn(),
  placeOf: vi.fn(), botUrl: vi.fn(), home: { chats: [] }, isLoaded: true,
}))
vi.mock('../app/js/voice-call.js', () => ({}))
vi.mock('../app/js/goals.js', () => ({ goalCards: () => ({ el: { childElementCount: 0 }, hasCards: () => false, close: vi.fn() }) }))
vi.mock('../app/js/home.js', () => ({}))
vi.mock('../app/js/jobs.js', () => ({}))
vi.mock('../app/js/learned.js', () => ({}))
vi.mock('../app/js/transfer.js', () => ({ takeTransfer: vi.fn() }))
vi.mock('../app/js/outbox.js', () => ({ sendOutbox: vi.fn() }))
vi.mock('../app/js/questions.js', () => ({}))
vi.mock('../app/js/turn.js', () => ({}))
vi.mock('../app/js/parts.js', () => ({ bar: vi.fn() }))
vi.mock('../app/js/live.js', () => ({ isOnline: true, on: () => vi.fn() }))
vi.mock('../app/js/bot-panel.js', () => ({ botPanel: () => ({ close: vi.fn() }) }))
vi.mock('../app/js/chat-details.js', () => ({ chatDetails: () => ({}) }))
vi.mock('../app/js/computers.js', () => ({ computerStrip: () => ({ close: vi.fn() }) }))
vi.mock('../app/js/face.js', () => ({ face: vi.fn(), setMood: vi.fn() }))

const enqueue = vi.fn(), notify = vi.fn(), abort = vi.fn()
const card = { answer: vi.fn(), focus: vi.fn(), scrollIntoView: vi.fn(), classList: { contains: () => false }, shownAt: 0,
  getBoundingClientRect: () => ({ top: 120, bottom: 260 }) }
let canListen: boolean, pending: boolean, mic: () => void, send: () => void, restore: () => void
let field: { value: string, oninput: (event: { inputType: string }) => void }
let recognition: { onresult: (event: unknown) => void, onend: () => void }
let transcription: ReturnType<typeof Promise.withResolvers<{ text: string }>>
let screen: ReturnType<typeof chatScreen>
const settle = () => new Promise(resolve => setImmediate(resolve))

function open(bot: string) {
  screen?.close()
  vi.stubGlobal('location', { search: '?bot=' + bot })
  screen = chatScreen()
}
function type(value: string, inputType = 'insertText') {
  field.value = value
  field.oninput({ inputType })
}
async function dictate(text: string) {
  mic()
  await settle()
  if (canListen) {
    mic()
    transcription.resolve({ text })
    await settle()
  } else {
    recognition.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] })
    recognition.onend()
  }
}

describe('dictation is not a decision', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    pending = canListen = true
    transcription = Promise.withResolvers()
    const store = new Map<string, string>()
    vi.stubGlobal('sessionStorage', { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value), removeItem: (key: string) => store.delete(key) })
    vi.stubGlobal('document', new EventTarget())
    vi.stubGlobal('window', globalThis)
    vi.stubGlobal('dispatchEvent', vi.fn())
    vi.stubGlobal('innerHeight', 800)
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
    vi.stubGlobal('requestAnimationFrame', (frame: () => void) => frame())
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    open('one')
  })
  afterEach(() => { screen?.close(); vi.unstubAllGlobals() })

  it.each([true, false])('keeps the source through switching, restoring and editing a draft (server %s)', async server => {
    canListen = server
    await dictate('确认')
    open('two')
    expect(field.value).toBe('')
    sessionStorage.setItem('nyx.prefill.one', 'Another question')
    open('one')
    expect(field.value).toBe('Another question')
    restore()
    expect(field.value).toBe('确认')
    type('确认!')
    send()
    await settle()
    expect(notify).toHaveBeenCalledWith('Review the pending request first.')
    expect(card.focus).toHaveBeenCalledOnce()
    expect(card.answer).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
    type('')
    type('确认', 'historyUndo')
    send()
    await settle()
    expect(card.answer).not.toHaveBeenCalled()
    type('')
    type('yes')
    send()
    await settle()
    expect(card.answer).toHaveBeenCalledWith('approve')
  })

  it('never reinterprets a restored background task as a decision when limits are unavailable', async () => {
    sessionStorage.setItem('nyx.draft.two', 'yes')
    sessionStorage.setItem('nyx.task.nyx.draft.two', '0.40')
    open('two')
    send()
    await settle()
    expect(field.value).toBe('yes')
    expect(card.answer).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith('This draft used earlier background task settings. Copy it, clear the input and describe the task and any limits again.')
    expect(sessionStorage.getItem('nyx.task.nyx.draft.two')).toBe('0.40')
    type('')
    expect(sessionStorage.getItem('nyx.task.nyx.draft.two')).toBeNull()
  })

  it('cancels interim recognition and ignores a late update', async () => {
    canListen = false
    mic()
    await settle()
    const hear = (transcript: string) => recognition.onresult({ resultIndex: 0, results: [[{ transcript }]] })
    hear('yes')
    send()
    await settle()
    hear('too late')
    expect(abort).toHaveBeenCalledOnce()
    expect(field.value).toBe('yes')
    expect(card.answer).not.toHaveBeenCalled()
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('discards an outstanding transcription on a bot switch', async () => {
    mic()
    await settle()
    mic()
    open('two')
    transcription.resolve({ text: 'approve' })
    await settle()
    expect(field.value).toBe('')
    open('one')
    expect(field.value).toBe('')
  })

  it('keeps the source when an empty interim result restores a dictated prefix', async () => {
    canListen = false
    await dictate('yes')
    mic()
    await settle()
    type('')
    recognition.onresult({ resultIndex: 0, results: [] })
    expect(field.value).toBe('yes')
    send()
    await settle()
    expect(card.answer).not.toHaveBeenCalled()
    expect(card.focus).toHaveBeenCalledOnce()
  })

  it.each([['yes', false], ['yes, but tell me more', true]] as const)('sends %s as an ordinary message', async (words, waiting) => {
    pending = waiting
    await dictate(words)
    send()
    await settle()
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ text: words, sessionId: 'one' }))
    expect(card.answer).not.toHaveBeenCalled()
    expect(field.value).toBe('')
  })
})

it('explains revoked voice access in Chinese', () => {
  expect(t('Voice access expired. Refresh the app and start a new call.', 'zh')).toContain('语音授权已失效')
  expect(t('Sign in again and start a new call.', 'zh')).toContain('重新登录')
})

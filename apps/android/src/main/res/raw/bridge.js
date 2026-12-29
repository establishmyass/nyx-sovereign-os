/*
 * What a web view lacks, on top of what Android has. It runs before the page, and only on the owner's own server.
 * The app gives `nyxAndroid` to no other address, and listens to no frame inside the page.
 * `ABOUT` stands above this line: what this phone can do.
 */
(() => {
  'use strict'
  const app = window.nyxAndroid
  if (window !== window.top || app === undefined) return
  const tell = (message) => { app.postMessage(JSON.stringify(message)) }
  window.openNyxInBrowser = () => tell({ do: 'voiceBrowser' })
  /** @type {Map<string, (message: any) => void>} */
  const heard = new Map()
  app.onmessage = ({ data }) => {
    const message = JSON.parse(data)
    heard.get(message.about)?.(message)
  }

  // ── Native screen preview for direct calls ───────────────────────────────
  {
    let screenId = 0
    let activeId = 0
    let starting
    const frameListeners = new Set()
    const stopListeners = new Set()
    heard.set('screen', ({ id, step, url }) => {
      if (id !== activeId) return
      if (step === 'start') {
        const done = starting
        starting = undefined
        done?.resolve()
      } else if (step === 'frame' && typeof url === 'string') {
        for (const listener of frameListeners) listener(url)
      } else if (step === 'stop' || step === 'error') {
        activeId = 0
        const done = starting
        starting = undefined
        if (done) done.reject(new Error('Screen preview unavailable.'))
        for (const listener of stopListeners) listener()
      }
    })
    window.nyxAndroidScreen = {
      supported: true,
      start: () => new Promise((resolve, reject) => {
        if (activeId !== 0) tell({ do: 'screenStop' })
        activeId = screenId += 1
        starting = { resolve, reject }
        tell({ do: 'screenStart', id: activeId })
      }),
      stop: () => {
        if (activeId !== 0) {
          activeId = 0
          const done = starting
          starting = undefined
          done?.reject(new Error('Stopped.'))
          tell({ do: 'screenStop' })
        }
      },
      onFrame: (listener) => {
        frameListeners.add(listener)
        return () => { frameListeners.delete(listener) }
      },
      onStop: (listener) => {
        stopListeners.add(listener)
        return () => { stopListeners.delete(listener) }
      },
    }
  }

  // ── The color of the phone's bars ────────────────────────────────────────
  let shown = ''
  const showLook = () => {
    const colorOf = (element) => {
      const parts = element ? /^rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?\)$/.exec(getComputedStyle(element).backgroundColor) : null
      return parts === null || Number(parts[4] ?? 1) < 1 ? undefined : parts.slice(1, 4).map(Number)
    }
    const color = colorOf(document.body) ?? colorOf(document.documentElement)
    if (color === undefined || shown === color.join()) return
    shown = color.join()
    tell({ do: 'look', color })
  }
  addEventListener('DOMContentLoaded', () => {
    showLook()
    new MutationObserver(() => { requestAnimationFrame(showLook) }).observe(document.documentElement, { attributes: true })
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { requestAnimationFrame(showLook) })
  })
  addEventListener('load', () => {
    showLook()
    tell({ do: 'ready', path: location.pathname })
  })

  // ── Lines to the server while nobody looks ───────────────────────────────
  // A browser puts a page to sleep that nobody looks at. A web view doesn't, so her server would think that the owner is
  // reading along, and send no alert. After a moment the lines are cut, and the page opens them again when it is back.
  const Line = window.EventSource
  const lines = new Set()
  const cut = new Set()
  window.EventSource = class EventSource extends Line {
    constructor(...about) {
      super(...about)
      for (const line of lines) if (line.readyState === Line.CLOSED) lines.delete(line)
      lines.add(this)
    }

    close() {
      lines.delete(this)
      cut.delete(this)
      super.close()
    }
  }
  let away
  const lookAway = () => {
    clearTimeout(away)
    if (document.visibilityState === 'visible') {
      for (const line of cut) {
        cut.delete(line)
        line.dispatchEvent(new Event('error'))
      }
      return
    }
    away = setTimeout(() => {
      for (const line of lines) {
        if (line.readyState === Line.CLOSED) continue
        line.close()
        cut.add(line)
      }
    }, 5000)
  }
  document.addEventListener('visibilitychange', lookAway)
  // Android may start the page again behind other apps.
  lookAway()

  // ── Files that the page itself makes ─────────────────────────────────────
  const blobs = new Map()
  const { createObjectURL, revokeObjectURL } = URL
  URL.createObjectURL = (thing) => {
    const address = createObjectURL.call(URL, thing)
    if (thing instanceof Blob) blobs.set(address, thing)
    return address
  }
  URL.revokeObjectURL = (address) => {
    blobs.delete(address)
    revokeObjectURL.call(URL, address)
  }
  const fromData = (address) => {
    const [, type = '', coded, content = ''] = /^data:([^,;]*)[^,]*?(;base64)?,([\s\S]*)$/.exec(address) ?? []
    if (!address.startsWith('data:')) return undefined
    return new Blob([coded === undefined ? decodeURIComponent(content) : Uint8Array.from(atob(content), sign => sign.charCodeAt(0))], { type })
  }
  const toBase64 = part => new Promise((done, fail) => {
    const reader = new FileReader()
    reader.onload = () => done(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => fail(reader.error)
    reader.readAsDataURL(part)
  })
  let files = 0
  /** @returns {boolean} whether the app saves it. Files from the server go the web view's own way. */
  const save = (link) => {
    if (!link.hasAttribute('download')) return false
    const file = blobs.get(link.href) ?? fromData(link.href)
    if (file === undefined) return false
    const id = files += 1
    void (async () => {
      const step = 384 * 1024
      for (let at = 0; at === 0 || at < file.size; at += step) {
        tell({ do: 'save', id, offset: at, name: link.download || 'Nyx', type: file.type, data: await toBase64(file.slice(at, at + step)), last: at + step >= file.size })
      }
    })()
    return true
  }
  HTMLAnchorElement.prototype.click = function click() {
    if (!save(this)) HTMLElement.prototype.click.call(this)
  }
  document.addEventListener('click', (event) => {
    const link = event.target instanceof Element ? event.target.closest('a[download]') : null
    if (link !== null && !event.defaultPrevented && save(link)) event.preventDefault()
  }, true)

  // ── What the owner shares from other apps ────────────────────────────────
  heard.set('shared', async ({ text, files: wanted }) => {
    const got = await Promise.all(wanted.map(async ({ path, name, type }) => new File([await (await fetch(path)).blob()], name, { type })))
    await self.NyxDb.addShared({ text, files: got })
    location.assign('/?shared=1')
  })

  // ── The screen stays on during a call ────────────────────────────────────
  Object.defineProperty(Navigator.prototype, 'wakeLock', { configurable: true, value: {
    request: async () => {
      tell({ do: 'awake', on: true })
      return { release: async () => { tell({ do: 'awake', on: false }) } }
    },
  } })

  // ── Her voice: the one of the phone ──────────────────────────────────────
  if (!('speechSynthesis' in window)) {
    let voices = []
    let wasAsked = false
    let isSpeaking = false
    let count = 0
    const waiting = new Map()
    window.SpeechSynthesisUtterance = class SpeechSynthesisUtterance extends EventTarget {
      constructor(text = '') {
        super()
        Object.assign(this, { text: String(text), lang: '', voice: null, rate: 1, pitch: 1, volume: 1, onstart: null, onend: null, onerror: null })
      }
    }
    const synthesis = new EventTarget()
    const say = (speech, name) => {
      const event = new Event(name)
      speech[`on${name}`]?.(event)
      speech.dispatchEvent(event)
    }
    Object.assign(synthesis, {
      onvoiceschanged: null,
      getVoices: () => {
        if (!wasAsked) { wasAsked = true; tell({ do: 'voices' }) }
        return voices
      },
      speak: (speech) => {
        const id = count += 1
        waiting.set(id, speech)
        isSpeaking = true
        tell({ do: 'speak', id, text: speech.text, lang: speech.lang || navigator.language, voice: speech.voice?.voiceURI ?? '', rate: speech.rate, pitch: speech.pitch })
      },
      cancel: () => {
        if (waiting.size === 0) return
        const left = [...waiting.values()]
        waiting.clear()
        isSpeaking = false
        tell({ do: 'silence' })
        for (const speech of left) say(speech, 'error')
      },
      pause: () => undefined,
      resume: () => undefined,
    })
    Object.defineProperties(synthesis, { speaking: { get: () => isSpeaking }, pending: { get: () => waiting.size > 1 }, paused: { value: false } })
    heard.set('voices', ({ voices: found }) => {
      voices = found.map(voice => ({ voiceURI: voice.id, name: voice.name, lang: voice.lang, localService: true, default: voice.isDefault }))
      const event = new Event('voiceschanged')
      synthesis.onvoiceschanged?.(event)
      synthesis.dispatchEvent(event)
    })
    heard.set('spoken', ({ id, step }) => {
      const speech = waiting.get(id)
      if (speech === undefined) return
      if (step !== 'start') {
        waiting.delete(id)
        isSpeaking = waiting.size > 0
      }
      say(speech, step)
    })
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: synthesis })
  }

  // ── Speech to text: the phone's own, for a server that has none ──────────
  if (ABOUT.canListen) {
    /** The phone listens for one page at a time. */
    let current
    let count = 0
    class SpeechRecognition extends EventTarget {
      constructor() {
        super()
        Object.assign(this, { lang: '', continuous: false, interimResults: false, maxAlternatives: 1, onstart: null, onresult: null, onerror: null, onend: null })
      }

      start() {
        if (current?.of === this) throw new DOMException('It is listening already.', 'InvalidStateError')
        const last = current
        current = { of: this, id: count += 1 }
        last?.of.tellPage('end')
        tell({ do: 'listen', id: current.id, lang: this.lang || navigator.language, continuous: this.continuous, interim: this.interimResults })
      }

      stop() { if (current?.of === this) tell({ do: 'listened', id: current.id, drop: false }) }

      abort() { if (current?.of === this) tell({ do: 'listened', id: current.id, drop: true }) }

      tellPage(name, more = {}) {
        const event = Object.assign(new Event(name), more)
        this[`on${name}`]?.(event)
        this.dispatchEvent(event)
      }
    }
    heard.set('speech', ({ id, step, text, isFinal, error }) => {
      if (current?.id !== id) return
      const { of } = current
      if (step === 'end') current = undefined
      if (step !== 'result') { of.tellPage(step, step === 'error' ? { error } : {}); return }
      const result = Object.assign([{ transcript: text, confidence: 1 }], { isFinal })
      of.tellPage('result', { resultIndex: 0, results: [result] })
    })
    window.SpeechRecognition = window.webkitSpeechRecognition = SpeechRecognition
  } else {
    delete window.SpeechRecognition
    delete window.webkitSpeechRecognition
  }
})()

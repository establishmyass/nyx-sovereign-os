/** Only a visible local preview can be granted to the current direct call. */
import { h } from './dom.js'
import { t } from './i18n.js'
import { screenMessage } from './realtime-media.js'

const DIGEST_W = 32
const DIGEST_H = 18
const CHANGE_THRESHOLD = 6
const KEEPALIVE_MS = 8000

/**
 * Sample a tiny grayscale fingerprint to skip unchanged frames during continuous sharing.
 * @param {HTMLVideoElement | HTMLImageElement} source
 * @param {HTMLCanvasElement | undefined} scratch
 * @returns {{ canvas: HTMLCanvasElement, luma: Uint8Array } | undefined}
 */
function sampleLuma(source, scratch) {
  if (typeof document.createElement !== 'function') return undefined
  const ready = 'naturalWidth' in source ? source.complete : source.readyState >= 2
  const width = 'naturalWidth' in source ? source.naturalWidth : source.videoWidth
  const height = 'naturalWidth' in source ? source.naturalHeight : source.videoHeight
  if (!ready || !width || !height) return undefined
  const canvas = scratch ?? document.createElement('canvas')
  canvas.width = DIGEST_W
  canvas.height = DIGEST_H
  const g = canvas.getContext?.('2d', { willReadFrequently: true })
  if (!g) return undefined
  g.drawImage(source, 0, 0, DIGEST_W, DIGEST_H)
  const rgba = g.getImageData(0, 0, DIGEST_W, DIGEST_H).data
  const luma = new Uint8Array(DIGEST_W * DIGEST_H)
  for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
    luma[i] = ((rgba[p] ?? 0) * 77 + (rgba[p + 1] ?? 0) * 150 + (rgba[p + 2] ?? 0) * 29) >> 8
  }
  return { canvas, luma }
}

/** @param {Uint8Array} prev @param {Uint8Array} next */
function lumaDiff(prev, next) {
  let sum = 0
  for (let i = 0; i < prev.length; i++) sum += Math.abs((prev[i] ?? 0) - (next[i] ?? 0))
  return sum / prev.length
}

/**
 * @param {AbortSignal} signal
 * @param {RTCDataChannel} events
 * @param {RTCPeerConnection} peer
 * @param {(signal: AbortSignal) => Promise<boolean>} authorized
 */
export function screenShare(signal, events, peer, authorized) {
  const nativeScreen = window.nyxAndroidScreen?.supported ? window.nyxAndroidScreen : undefined
  const canShareScreen = !!nativeScreen
    || (!window.nyxAndroid && (!window.nyxDesktop || !!window.nyxDesktop.supportsScreenShare) && !!navigator.mediaDevices?.getDisplayMedia)
  const preview = /** @type {HTMLVideoElement} */ (h('video', { playsinline: true }))
  preview.muted = true
  const snapshot = /** @type {HTMLImageElement} */ (h('img', { alt: '', hidden: true }))
  const marker = h('i', { hidden: true })
  const frame = h('div.rt-frame', {}, preview, snapshot, marker)
  const note = h('p.note', { role: 'status' })
  const once = h('button.primary', { type: 'button', onclick: () => { void send() } }, 'Send one image')
  const live = h('button', { type: 'button', onclick: stream }, 'Share every 4 seconds')
  const continuous = h('button', { type: 'button', onclick: streamContinuous }, 'Share continuously')
  const stopButton = h('button', { type: 'button', onclick: stop }, 'Stop sharing')
  const panel = h('div.rt-preview', { hidden: true }, frame, note, h('div.rt-actions', {}, once, live, continuous, stopButton))
  const choose = h('button', { type: 'button', disabled: true, onclick: start }, 'Preview screen')
  const result = h('p.note', { role: 'status', hidden: true })
  const el = h('div', { hidden: !canShareScreen }, choose, result, panel)
  let generation = 0
  let sending = false
  let until = Infinity
  /** @type {'' | 'timed' | 'continuous'} */
  let mode = ''
  /** @type {AbortController | undefined} */
  let capture
  /** @type {number | undefined} */
  let timer
  /** @type {MediaStream | undefined} */
  let display
  let nativeActive = false
  let nativeReady = false
  /** @type {(() => void) | undefined} */
  let offNativeFrame
  /** @type {(() => void) | undefined} */
  let offNativeStop
  /** @type {{ x: number, y: number } | undefined} */
  let point
  let pointDirty = false
  let lastPointKey = ''
  let lastSentAt = 0
  let lastSignature = ''
  /** @type {HTMLCanvasElement | undefined} */
  let digestCanvas
  /** @type {Uint8Array | undefined} */
  let lastLuma
  /** @param {string} message */
  function report(message) {
    result.textContent = t(message)
    result.hidden = false
  }
  function activePreview() {
    return nativeActive ? snapshot : preview
  }
  function setButtonsHidden(hidden) {
    once.hidden = live.hidden = continuous.hidden = hidden
  }
  function stop() {
    generation++
    capture?.abort()
    capture = undefined
    clearInterval(timer)
    timer = undefined
    until = Infinity
    mode = ''
    sending = false
    display?.getTracks().forEach(track => track.stop())
    display = undefined
    if (nativeActive) {
      nativeActive = false
      nativeReady = false
      offNativeFrame?.()
      offNativeStop?.()
      offNativeFrame = undefined
      offNativeStop = undefined
      nativeScreen?.stop()
    }
    point = undefined
    pointDirty = false
    lastPointKey = ''
    lastSentAt = 0
    lastSignature = ''
    lastLuma = undefined
    marker.hidden = true
    preview.pause?.()
    preview.srcObject = null
    preview.hidden = false
    snapshot.removeAttribute?.('src')
    snapshot.hidden = true
    panel.hidden = true
    choose.hidden = false
    setButtonsHidden(false)
    choose.disabled = signal.aborted || events.readyState !== 'open'
  }
  signal.addEventListener('abort', stop, { once: true })
  events.addEventListener('open', () => { choose.disabled = false }, { signal })
  /** @param {MouseEvent} event */
  function markPoint(event) {
    const target = activePreview()
    const { x, y, width, height } = target.getBoundingClientRect()
    if (!width || !height) return
    point = { x: (event.clientX - x) / width, y: (event.clientY - y) / height }
    marker.hidden = false
    marker.style.left = `${point.x * 100}%`
    marker.style.top = `${point.y * 100}%`
    pointDirty = true
    if (mode === 'continuous' && !sending) void sendContinuous(true)
  }
  preview.addEventListener('click', markPoint, { signal })
  snapshot.addEventListener('click', markPoint, { signal })

  async function start() {
    if (signal.aborted || display || nativeActive || document.hidden) return
    result.hidden = true
    choose.disabled = true
    const mine = ++generation
    try {
      if (nativeScreen) {
        capture = new AbortController()
        nativeActive = true
        nativeReady = false
        preview.hidden = true
        snapshot.hidden = false
        panel.hidden = false
        choose.hidden = true
        setButtonsHidden(true)
        note.textContent = t('Connecting')
        let resolveFirst
        const firstFrame = new Promise((resolve) => { resolveFirst = resolve })
        offNativeStop = nativeScreen.onStop(() => { if (mine === generation) stop() })
        offNativeFrame = nativeScreen.onFrame((url) => {
          if (mine !== generation || !url.startsWith('data:image/jpeg;base64,')) return
          snapshot.src = url
          if (!nativeReady) {
            nativeReady = true
            resolveFirst?.()
          }
        })
        await nativeScreen.start()
        if (mine !== generation || signal.aborted || document.hidden) { stop(); return }
        await Promise.race([
          firstFrame,
          new Promise((_resolve, reject) => {
            const timeout = window.setTimeout(() => reject(new Error('No screen available.')), 8000)
            capture?.signal.addEventListener('abort', () => { clearTimeout(timeout); reject(new Error('Stopped.')) }, { once: true })
          }),
        ])
        if (mine !== generation || !nativeActive || !nativeReady) return
        setButtonsHidden(false)
        note.textContent = t('Local preview only. Hide private data. Tap the image to mark a point before sharing.')
        return
      }
      const source = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { max: 5 } }, audio: false })
      if (mine !== generation || signal.aborted || document.hidden) { source.getTracks().forEach(track => track.stop()); return }
      display = source
      capture = new AbortController()
      const track = source.getVideoTracks()[0]
      if (!track || track.readyState !== 'live') throw new Error('No screen available.')
      const lost = () => { if (mine === generation) stop() }
      track.addEventListener('ended', lost, { signal: capture.signal })
      track.addEventListener('mute', lost, { signal: capture.signal })
      source.addEventListener?.('inactive', lost, { signal: capture.signal })
      panel.hidden = false
      preview.hidden = false
      snapshot.hidden = true
      choose.hidden = true
      setButtonsHidden(true)
      note.textContent = t('Connecting')
      preview.srcObject = source
      await preview.play()
      if (mine !== generation) return
      if (track.muted || track.readyState !== 'live') { stop(); return }
      setButtonsHidden(false)
      note.textContent = t('Local preview only. Hide private data. Tap the image to mark a point before sharing.')
    } catch {
      if (mine !== generation) return
      stop()
      report('Screen preview unavailable.')
    }
  }

  function isSourceLive() {
    if (nativeActive) return nativeReady
    const track = display?.getVideoTracks()[0]
    return !!(display?.active && track?.readyState === 'live' && !track.muted && track.enabled)
  }
  function canSend() {
    return !document.hidden && !signal.aborted && performance.now() < until && isSourceLive() &&
      events.readyState === 'open' && events.bufferedAmount === 0
  }
  async function send() {
    if (sending) return
    if (!capture || !canSend()) { stop(); report('Image not sent. Check the call connection.'); return }
    const mine = generation
    sending = true
    setButtonsHidden(true)
    try {
      // Capture exactly the frame the user picked. A late check must not send after Stop sharing,
      // after a different preview opens, or after the call loses its grant.
      const message = screenMessage(activePreview(), point, peer.sctp?.maxMessageSize || 65536)
      if (message && await authorized(capture.signal) && mine === generation && canSend()) {
        events.send(message)
        sending = false
        if (timer === undefined) { stop(); report('Image sent. Ask your question aloud.') }
        return
      }
    } catch { /* stop on a stalled or closed data channel */ }
    if (mine !== generation) return
    stop()
    report('Image not sent. Check the call connection.')
  }

  /** @param {boolean} force */
  async function sendContinuous(force) {
    if (mode !== 'continuous' || sending) return
    if (!capture || document.hidden || signal.aborted || !isSourceLive() || events.readyState !== 'open') {
      stop()
      report('Image not sent. Check the call connection.')
      return
    }
    if (events.bufferedAmount > 0) return
    const now = performance.now()
    const keepaliveDue = lastSentAt > 0 && now - lastSentAt >= KEEPALIVE_MS
    const pointKey = point ? `${Math.round(point.x * 1000)},${Math.round(point.y * 1000)}` : ''
    const source = activePreview()
    const sampled = sampleLuma(source, digestCanvas)
    if (sampled) digestCanvas = sampled.canvas
    /** @type {string | undefined} */
    let message
    if (sampled) {
      const changed = force || pointDirty || pointKey !== lastPointKey || !lastLuma
        || lumaDiff(lastLuma, sampled.luma) >= CHANGE_THRESHOLD || keepaliveDue
      if (!changed) return
      message = screenMessage(source, point, peer.sctp?.maxMessageSize || 65536)
    } else {
      message = screenMessage(source, point, peer.sctp?.maxMessageSize || 65536)
      const sig = `${pointKey}|${message ?? ''}`
      if (!force && !pointDirty && sig === lastSignature && !keepaliveDue) return
    }
    const mine = generation
    sending = true
    try {
      if (message && await authorized(capture.signal) && mine === generation && canSend()) {
        events.send(message)
        lastSentAt = performance.now()
        lastPointKey = pointKey
        pointDirty = false
        if (sampled) lastLuma = sampled.luma
        lastSignature = `${pointKey}|${message}`
        sending = false
        return
      }
    } catch { /* stop on a stalled or closed data channel */ }
    if (mine !== generation) return
    stop()
    report('Image not sent. Check the call connection.')
  }

  function stream() {
    if (timer !== undefined || !isSourceLive() || sending) return
    mode = 'timed'
    setButtonsHidden(true)
    until = performance.now() + 60_000
    let remaining = 14
    note.textContent = t('Sharing an image every 4 seconds for one minute.')
    timer = window.setInterval(() => { if (performance.now() >= until || remaining-- <= 0) stop(); else void send() }, 4000)
    void send()
  }

  function streamContinuous() {
    if (timer !== undefined || !isSourceLive() || sending) return
    mode = 'continuous'
    setButtonsHidden(true)
    until = Infinity
    lastLuma = undefined
    lastSignature = ''
    lastSentAt = 0
    pointDirty = false
    note.textContent = t('Sharing continuously when the screen changes.')
    timer = window.setInterval(() => { void sendContinuous(false) }, 1000)
    void sendContinuous(true)
  }
  return el
}

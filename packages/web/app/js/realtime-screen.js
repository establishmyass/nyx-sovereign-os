/** Only a visible local preview can be granted to the current direct call. */
import { h } from './dom.js'
import { t } from './i18n.js'
import { screenMessage } from './realtime-media.js'

/**
 * @param {AbortSignal} signal
 * @param {RTCDataChannel} events
 * @param {RTCPeerConnection} peer
 * @param {(signal: AbortSignal) => Promise<boolean>} authorized
 */
export function screenShare(signal, events, peer, authorized) {
  const preview = /** @type {HTMLVideoElement} */ (h('video', { playsinline: true }))
  preview.muted = true
  const marker = h('i', { hidden: true })
  const frame = h('div.rt-frame', {}, preview, marker)
  const note = h('p.note', { role: 'status' })
  const once = h('button.primary', { type: 'button', onclick: () => { void send() } }, 'Send one image')
  const live = h('button', { type: 'button', onclick: stream }, 'Share every 4 seconds')
  const stopButton = h('button', { type: 'button', onclick: stop }, 'Stop sharing')
  const panel = h('div.rt-preview', { hidden: true }, frame, note, h('div.rt-actions', {}, once, live, stopButton))
  const choose = h('button', { type: 'button', disabled: true, onclick: start }, 'Preview screen')
  const result = h('p.note', { role: 'status', hidden: true })
  // The desktop shell and Android WebView allow microphone only. Offer a separate browser session before a call.
  const el = h('div', { hidden: !!(window.nyxDesktop || window.nyxAndroid) || !navigator.mediaDevices?.getDisplayMedia }, choose, result, panel)
  let generation = 0
  let sending = false
  let until = Infinity
  /** @type {AbortController | undefined} */
  let capture
  /** @type {number | undefined} */
  let timer
  /** @type {MediaStream | undefined} */
  let display
  /** @type {{ x: number, y: number } | undefined} */
  let point
  /** @param {string} message */
  function report(message) {
    result.textContent = t(message)
    result.hidden = false
  }
  function stop() {
    generation++
    capture?.abort()
    capture = undefined
    clearInterval(timer)
    timer = undefined
    until = Infinity
    sending = false
    display?.getTracks().forEach(track => track.stop())
    display = undefined
    point = undefined
    marker.hidden = true
    preview.pause?.()
    preview.srcObject = null
    panel.hidden = true
    choose.hidden = false
    choose.disabled = signal.aborted || events.readyState !== 'open'
  }
  signal.addEventListener('abort', stop, { once: true })
  events.addEventListener('open', () => { choose.disabled = false }, { signal })
  preview.addEventListener('click', event => {
    const { x, y, width, height } = preview.getBoundingClientRect()
    if (!width || !height) return
    point = { x: (event.clientX - x) / width, y: (event.clientY - y) / height }
    marker.hidden = false
    marker.style.left = `${point.x * 100}%`
    marker.style.top = `${point.y * 100}%`
  }, { signal })

  async function start() {
    if (signal.aborted || display || document.hidden) return
    result.hidden = true
    choose.disabled = true
    const mine = ++generation
    try {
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
      choose.hidden = once.hidden = live.hidden = true
      note.textContent = t('Connecting')
      preview.srcObject = source
      await preview.play()
      if (mine !== generation) return
      if (track.muted || track.readyState !== 'live') { stop(); return }
      once.hidden = live.hidden = false
      note.textContent = t('Local preview only. Hide private data. Tap the image to mark a point before sharing.')
    } catch {
      if (mine !== generation) return
      stop()
      report('Screen preview unavailable.')
    }
  }

  function canSend() {
    const track = display?.getVideoTracks()[0]
    return !document.hidden && !signal.aborted && performance.now() < until && display?.active && track?.readyState === 'live' &&
      !track.muted && track.enabled && events.readyState === 'open' && events.bufferedAmount === 0
  }
  async function send() {
    if (sending) return
    if (!capture || !canSend()) { stop(); report('Image not sent. Check the call connection.'); return }
    const mine = generation
    sending = true
    once.hidden = live.hidden = true
    try {
      // Capture exactly the frame the user picked. A late check must not send after Stop sharing,
      // after a different preview opens, or after the call loses its grant.
      const message = screenMessage(preview, point, peer.sctp?.maxMessageSize || 65536)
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

  function stream() {
    if (timer !== undefined || !display || sending) return
    once.hidden = live.hidden = true
    until = performance.now() + 60_000
    let remaining = 14
    note.textContent = t('Sharing an image every 4 seconds for one minute.')
    timer = window.setInterval(() => { if (performance.now() >= until || remaining-- <= 0) stop(); else void send() }, 4000)
    void send()
  }
  return el
}

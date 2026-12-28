/** A distinct user-initiated WebRTC conversation. The service receives neither Nyx tools nor the bot's past. */
import { call } from './api.js'
import { h, iconButton, toast } from './dom.js'
import { t } from './i18n.js'
import { readVoiceEvent } from './realtime-media.js'
import { screenShare } from './realtime-screen.js'
import { onMicRevoked } from './mic.js'
import { checkAccess, onDeparture, watchAccess } from './voice-access.js'

const PATH = '/api/voice/realtime'
const SAFE_ERRORS = new Set([
  'Check your realtime voice settings and start a new call.',
  'Direct calls are unavailable with a hard spending limit. Use a voice task.',
  'Another call is connecting.',
  'Could not connect to the realtime service. Check its address, key, model and voice.',
])

/** @param {{ address:string, model:string, voice:string, revision:string }} config */
export async function startRealtime({ address, model, voice, revision }) {
  if (document.hidden || !window.RTCPeerConnection || !navigator.mediaDevices?.getUserMedia) {
    toast('Direct calls need WebRTC and microphone access.')
    return
  }
  const lifetime = new AbortController()
  const { signal } = lifetime
  const expected = { address, model, voice, revision, direct: true }
  const peer = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' })
  const events = peer.createDataChannel('oai-events')
  const audio = new Audio()
  const state = { words: '', id: '', speaking: false, pending: false }
  const status = h('p', { role: 'status' }, 'Connecting')
  const captions = h('p.call-said', { dir: 'auto', 'aria-live': 'polite' })
  const play = h('button.primary', { type: 'button', hidden: true, onclick: listen }, 'Play audio')
  /** @type {MediaStream | undefined} */
  let mic
  let muted = false
  let ready = false

  const mute = iconButton('mic', 'Mute', () => {
    muted = !muted
    for (const track of mic?.getAudioTracks() ?? []) track.enabled = ready && !muted
    const label = t(muted ? 'Unmute' : 'Mute')
    mute.setAttribute('aria-pressed', String(muted))
    mute.setAttribute('aria-label', label)
    mute.title = label
    show()
  })
  const stop = iconButton('stop', 'Interrupt reply', () => {
    if (!ready || events.readyState !== 'open') return
    try {
      if (state.id && state.pending) events.send(JSON.stringify({ type: 'response.cancel', response_id: state.id }))
      events.send(JSON.stringify({ type: 'output_audio_buffer.clear' }))
      state.speaking = false
      state.pending = false
      state.id = ''
      show()
    } catch { fail() }
  })
  stop.disabled = true
  const dialog = h('dialog.call.rt-call', { 'aria-label': 'Direct call', onclose: hangUp, oncancel: hangUp },
    h('h2', {}, 'Direct call'),
    h('p.note', { dir: 'auto' }, address + ' · ' + model),
    h('div.call-words', {}, status, play, screenShare(signal, events, peer, checkImage), captions),
    h('p.note', {}, 'Leaving this tab ends the call. No transcript is saved in Nyx.'),
    h('div.call-buttons', {}, mute, stop, h('button.hang-up', { type: 'button', onclick: hangUp }, 'Hang up')))

  function show() {
    status.textContent = t(!ready ? 'Connecting' : muted ? 'Muted' : state.speaking ? 'Speaking' : 'Listening')
    if (captions.textContent !== state.words) captions.textContent = state.words
    stop.disabled = !ready || !state.speaking
  }

  async function listen() {
    try { await audio.play(); play.hidden = true }
    catch { if (!signal.aborted) play.hidden = false }
  }

  function hangUp() {
    if (signal.aborted) return
    lifetime.abort()
    clearTimeout(connecting)
    clearTimeout(limit)
    mic?.getTracks().forEach(track => track.stop())
    peer.getReceivers?.().forEach(receiver => receiver.track?.stop())
    audio.pause()
    audio.srcObject = null
    captions.textContent = state.words = state.id = ''
    events.close()
    peer.close()
    dialog.close()
    dialog.remove()
  }

  function fail() {
    if (signal.aborted) return
    hangUp()
    toast('Direct call ended. Check the service or try a voice task.')
  }

  const connecting = window.setTimeout(fail, 35_000)
  const limit = window.setTimeout(() => { hangUp(); toast('Direct call ended after 15 minutes.') }, 900_000)
  /** @param {AbortSignal} sharing */
  async function checkImage(sharing) {
    try { await checkAccess(PATH, expected, sharing); return true }
    catch { if (!sharing.aborted) fail(); return false }
  }
  onDeparture(signal, hangUp)
  peer.addEventListener('iceconnectionstatechange', () => {
    if (['failed', 'closed', 'disconnected'].includes(peer.iceConnectionState)) fail()
  }, { signal })
  peer.addEventListener('connectionstatechange', () => {
    if (['failed', 'closed', 'disconnected'].includes(peer.connectionState)) fail()
  }, { signal })
  peer.addEventListener('track', ({ track }) => {
    if (track.kind !== 'audio') { track.stop(); fail(); return }
    track.addEventListener('ended', fail, { signal })
    audio.srcObject = new MediaStream([track])
    void listen()
  }, { signal })
  events.addEventListener('open', () => {
    clearTimeout(connecting)
    ready = true
    for (const track of mic?.getAudioTracks() ?? []) track.enabled = !muted
    show()
  }, { signal })
  events.addEventListener('message', ({ data }) => {
    try { readVoiceEvent(data, state); show() } catch { fail() }
  }, { signal })
  events.addEventListener('close', fail, { signal })
  events.addEventListener('error', fail, { signal })
  document.body.append(dialog)
  dialog.showModal()
  try {
    await checkAccess(PATH, expected, signal)
    if (signal.aborted) return
    void watchAccess(PATH, expected, signal, fail)
    mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false })
    if (signal.aborted) { mic.getTracks().forEach(track => track.stop()); return }
    const track = mic.getAudioTracks()[0]
    if (!track || track.muted || track.readyState !== 'live') throw new Error('Microphone unavailable.')
    // Start with silence until the data channel can signal interruptions and call closure.
    track.enabled = false
    track.addEventListener('ended', hangUp, { signal })
    track.addEventListener('mute', hangUp, { signal })
    onMicRevoked(signal, hangUp)
    peer.addTrack(track, mic)
    const offer = await peer.createOffer()
    await peer.setLocalDescription(offer)
    if (signal.aborted) return
    const { answer } = await call(PATH, { ...expected, offer: offer.sdp }, signal)
    if (!signal.aborted) await peer.setRemoteDescription({ type: 'answer', sdp: answer })
  } catch (error) {
    if (signal.aborted) return
    hangUp()
    toast(error instanceof Error && SAFE_ERRORS.has(error.message) ? error.message : 'Could not start a direct call. Check your microphone and service.')
  }
}

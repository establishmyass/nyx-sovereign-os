/** Realtime data is untrusted presentation only. No provider message may call a tool or touch a bot. */
const MAX_TEXT = 4096

/** @param {string} data @param {{ id:string, words:string, speaking:boolean, pending:boolean }} state */
export function readVoiceEvent(data, state) {
  if (typeof data !== 'string' || data.length > 131072) return
  let event
  try { event = JSON.parse(data) } catch { return }
  if (!event || typeof event !== 'object') return
  if (event.type === 'error') throw new Error('Realtime voice failed.')
  if (event.type === 'input_audio_buffer.speech_started' ||
    (event.type === 'output_audio_buffer.cleared' && event.response_id === state.id)) {
    state.speaking = false
    state.pending = false
    state.id = ''
  } else if (event.type === 'response.created') {
    state.id = typeof event.response?.id === 'string' ? event.response.id.slice(0, 128) : ''
    state.words = ''
    state.pending = !!state.id
    state.speaking = false
  } else if (state.id && event.type === 'response.done' && event.response?.id === state.id) {
    if (event.response.status === 'failed') throw new Error('Realtime voice failed.')
    state.pending = false
  } else if (state.id && event.response_id === state.id) {
    if (event.type === 'output_audio_buffer.started') state.speaking = true
    if (event.type === 'output_audio_buffer.stopped') state.speaking = false
    if (event.type === 'response.output_audio_transcript.delta' && typeof event.delta === 'string') {
      state.words = (state.words + event.delta).slice(-MAX_TEXT)
    }
  }
}

/** Transmit only a resized still. Never add a desktop video or system audio track to WebRTC.
 * @param {HTMLVideoElement | HTMLImageElement} preview
 * @param {{ x: number, y: number } | undefined} point
 * @param {number} limit
 */
export function screenMessage(preview, point, limit) {
  const ready = 'naturalWidth' in preview ? preview.complete : preview.readyState >= 2
  const width = 'naturalWidth' in preview ? preview.naturalWidth : preview.videoWidth
  const height = 'naturalWidth' in preview ? preview.naturalHeight : preview.videoHeight
  if (!ready || !width || !height) return
  const canvas = document.createElement('canvas')
  const g = canvas.getContext('2d')
  if (!g) return
  for (const longest of [1280, 960, 640, 480]) {
    const ratio = Math.min(1, longest / Math.max(width, height))
    canvas.width = Math.max(1, Math.round(width * ratio))
    canvas.height = Math.max(1, Math.round(height * ratio))
    g.drawImage(preview, 0, 0, canvas.width, canvas.height)
    if (point) {
      g.beginPath()
      g.arc(canvas.width * point.x, canvas.height * point.y, 12, 0, Math.PI * 2)
      g.strokeStyle = '#fff'
      g.lineWidth = 6
      g.stroke()
      g.strokeStyle = '#d22324'
      g.lineWidth = 3
      g.stroke()
    }
    const url = canvas.toDataURL('image/jpeg', 0.76)
    if (!url.startsWith('data:image/jpeg;base64,')) return
    const data = JSON.stringify({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: url }] },
    })
    // All bytes are ASCII. Stay within the negotiated SCTP message size, including the event envelope.
    if (data.length <= Math.min(limit, 196608)) return data
  }
}

/** Native media time limits. Observe both peers, including the period after consent expires.
 * Use wall time throughout. Never substitute a synthetic clock for the browser's timers. */
import { strict as assert } from 'node:assert'
import { setTimeout as sleep } from 'node:timers/promises'

// Runs only in the disposable test renderer. The fixture supplies a blue canvas and two tones.
async function instrument() {
  const audit = window.audit = { events: [], images: [], invalid: 0 }
  const video = document.querySelector('.rt-preview video')
  const rect = video.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1) throw new Error('Missing preview')
  video.dispatchEvent(new MouseEvent('click', {
    clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
  }))
  remote.addEventListener('message', async ({ data }) => {
    const at = performance.now()
    try {
      const event = JSON.parse(data)
      if (event.type === 'response.cancel' && event.response_id === 'hello') audit.events.push('cancel')
      else if (event.type === 'output_audio_buffer.clear') audit.events.push('clear')
      else {
        const content = event.item?.content
        if (event.type !== 'conversation.item.create' || event.item?.role !== 'user' ||
            content?.length !== 1 || content[0].type !== 'input_image' || !content[0].image_url.startsWith('data:image/jpeg;base64,') ||
            data.length > Math.min(caller.sctp.maxMessageSize, 196608)) throw new Error('Unexpected payload')
        const decoded = new Image()
        decoded.src = content[0].image_url
        await decoded.decode()
        const canvas = document.createElement('canvas')
        canvas.width = decoded.width
        canvas.height = decoded.height
        if (decoded.width !== 640 || decoded.height !== 360) throw new Error('Unexpected frame size')
        const ctx = canvas.getContext('2d')
        ctx.drawImage(decoded, 0, 0)
        const background = ctx.getImageData(30, 300, 1, 1).data
        if (!(background[2] > 125 && background[0] < 30 && background[1] > 65)) throw new Error('Wrong scene')
        const center = ctx.getImageData(294, 154, 52, 52).data
        let red = 0
        for (let i = 0; i < center.length; i += 4) {
          if (center[i] > 135 && center[i] > center[i + 2] + 45 && center[i] > center[i + 1] + 45) red++
        }
        if (red < 60) throw new Error('Missing marker')
        audit.images.push(Math.round(at - audit.started))
      }
    } catch { audit.invalid++ }
  })
  window.metrics = async () => Promise.all([caller, other].map(async peer => {
    const stats = [...(await peer.getStats()).values()]
    const audio = stats.find(row => row.type === 'inbound-rtp' && row.kind === 'audio')
    const tracks = peer.getSenders().filter(sender => sender.track)
    return { energy: audio?.totalAudioEnergy ?? 0, bytes: audio?.bytesReceived ?? 0,
      onlyAudio: tracks.length === 1 && tracks[0].track.kind === 'audio' &&
        !stats.some(s => s.kind === 'video' && (s.type === 'outbound-rtp' || s.type === 'inbound-rtp')) }
  }))
  remote.send(JSON.stringify({ type: 'output_audio_buffer.started', response_id: 'hello' }))
}

export async function verifyDuration({ run, until, preview, stopped, began, full }) {
  await preview('a preview starts without sending pixels to the other peer')
  await run('(' + instrument.toString() + ')()')
  const buttons = "document.querySelectorAll('.call-buttons button')"
  await until('peer playback enables interruption', '!' + buttons + '[1].disabled')
  await run(buttons + '[1].click()')
  await until('cancel targets the active reply and clears playback', "audit.events.join(',') === 'cancel,clear'")
  await run(`remote.send(JSON.stringify({type:'response.output_audio_transcript.delta', response_id:'hello', delta:'OLD CAPTION'}))`)
  await sleep(500)
  assert(await run("!document.body.innerText.includes('OLD CAPTION') && !framesReceived && !audit.invalid"))
  const measure = () => run('metrics()')
  const initial = await measure()
  await run(buttons + '[0].click()')
  await until('microphone is muted while preview stays local', '!input.getAudioTracks()[0].enabled && screenStream.active && !framesReceived')
  await sleep(900)
  const silent = await measure()
  await run(`audit.started = performance.now(); document.querySelectorAll('.rt-actions button')[1].click()`)
  await until('a marked image arrives while the microphone is muted', 'audit.images.length === 1 && !audit.invalid', 24)
  await sleep(1200)
  const after = await measure()
  assert(after[0].energy > silent[0].energy, 'The test remote tone stopped during mute.')
  const mutedEnergy = after[1].energy - silent[1].energy
  assert(mutedEnergy >= 0 && mutedEnergy < 0.00001, 'The caller tone still reaches the remote peer during mute.')
  await run(buttons + '[0].click()')
  await until('unmute restores the outgoing tone on the same connection', async () => (await measure())[1].energy > after[1].energy + 0.001)
  await until('the original one-minute share releases the capture', '!screenStream.active && document.querySelector(".rt-preview").hidden', 540)
  const captureMs = await run('Math.round(performance.now() - audit.started)')
  assert(captureMs >= 59000 && captureMs < 65000, 'Unexpected sharing duration.')
  await sleep(4500)
  const { images, invalid, events } = await run('audit')
  assert.equal(invalid, 0)
  assert.deepEqual(events, ['cancel', 'clear'])
  assert.equal(images.length, 15)
  assert(images.every((ms, i) => ms >= i * 4000 - 500 && ms < i * 4000 + 3000))
  const retained = 'framesReceived === 15 && !screenStream.active && !audit.invalid && input.active && caller.connectionState === "connected"'
  assert(await run(retained))
  console.log('RTC sharing', JSON.stringify({ images, captureMs, mutedEnergy }))
  async function checkAudio(previous) {
    const next = await measure()
    assert(next.every((m, i) => m.onlyAudio && m.bytes > previous[i].bytes && m.energy > previous[i].energy))
    assert(await run(retained))
    return next
  }
  let last = await checkAudio(initial)
  if (full) {
    // Keep the peer open and sample both audio directions up to the actual 15 minute cap.
    while (performance.now() - began < 885000) {
      await sleep(Math.min(30000, Math.max(1000, 885000 - (performance.now() - began))))
      last = await checkAudio(last)
      console.log('RTC active', Math.round(performance.now() - began), last.map(m => m.bytes))
    }
  } else {
    await run('document.querySelector(".hang-up").click()')
  }
  await until(full ? 'the call limit closes all media' : 'manual hangup releases all media',
    '(' + stopped + ') && remote.readyState === "closed" && framesReceived === 15 && audit.images.length === 15 && !audit.invalid', 200)
  const elapsedMs = Math.round(performance.now() - began)
  if (full) assert(elapsedMs >= 899500 && elapsedMs < 910000, 'Unexpected automatic call duration.')
  console.log('RTC ended', JSON.stringify({ full, elapsedMs, bytes: last.map(m => m.bytes) }))
}

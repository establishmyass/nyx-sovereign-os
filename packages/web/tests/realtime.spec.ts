import { describe, expect, it } from 'vitest'
import { readVoiceEvent } from '../app/js/realtime-media.js'

function call() {
  const state = { id: '', words: '', speaking: false, pending: false }
  const send = (type: string, payload: object = {}) => readVoiceEvent(JSON.stringify({ type, ...payload }), state)
  send('response.created', { response: { id: 'first' } })
  send('output_audio_buffer.started', { response_id: 'first' })
  return { state, send }
}

describe('direct voice data channel', () => {
  it('bounds captions, ignores malformed messages and never interprets actions', () => {
    const { state, send } = call()
    send('response.output_audio_transcript.delta', { response_id: 'first', delta: 'x'.repeat(5000) })
    expect(state.words).toBe('x'.repeat(4096))
    const before = { ...state }
    send('response.output_audio_transcript.delta', { response_id: 'first', delta: 'bad'.repeat(50_000) })
    send('response.function_call_arguments.done', { name: 'open', arguments: 'file', response_id: 'first' })
    send('response.output_audio_transcript.delta', { response_id: 'first', delta: { text: 'no' } })
    readVoiceEvent('partial', state)
    readVoiceEvent('null', state)
    expect(state).toEqual(before)
  })

  it('separates pending generation from buffered playback and drops old replies', () => {
    const { state, send } = call()
    expect(state.pending && state.speaking).toBe(true)
    send('response.done', { response: { id: 'first', status: 'completed' } })
    expect(state).toMatchObject({ pending: false, speaking: true })
    send('input_audio_buffer.speech_started')
    expect(state).toMatchObject({ id: '', speaking: false })
    send('response.created', { response: { id: 'second' } })
    send('output_audio_buffer.started', { response_id: 'second' })
    send('output_audio_buffer.cleared', { response_id: 'first' })
    send('response.done', { response: { id: 'first', status: 'failed' } })
    send('response.output_audio_transcript.delta', { response_id: 'first', delta: 'old' })
    expect(state).toEqual({ id: 'second', words: '', pending: true, speaking: true })
  })

  it('treats failure as terminal without disclosing service diagnostics', () => {
    const { send } = call()
    expect(() => send('error', { error: { message: 'private' } })).toThrow(/^Realtime voice failed\.$/)
    expect(() => send('response.done', { response: { id: 'first', status: 'failed', error: 'private' } })).toThrow(/^Realtime voice failed\.$/)
  })
})

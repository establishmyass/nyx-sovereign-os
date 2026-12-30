import { describe, expect, it } from 'vitest'
import { driveTurn } from '../src/turn/driver.ts'
import { collectAnswer } from '../src/turn/stream.ts'

const dropped = () => Object.assign(new Error('connection closed'), { code: 'ECONNRESET' })
describe('portable turn driver', () => {
  it('reuses the prepared snapshot on pre-event disconnect, never reruns a commit', async () => {
    const log: string[] = []
    let attempt = 0
    await driveTurn({
      signal: new AbortController().signal,
      prepare: async () => { log.push('prepare'); return 42 },
      read: async (value, received) => {
        log.push('read')
        if (!attempt++) throw dropped()
        received()
        return value
      },
      commit: async value => { log.push(String(value)); return true },
      settle: async fresh => { log.push(String(fresh)); return 'done' },
    })
    expect(log).toEqual(['prepare', 'read', 'read', '42', 'true'])
  })
  it.each(['event', 'commit', 'cancel', 'policy'])('stops at %s without retry', async stage => {
    const ac = new AbortController()
    let attempts = 0
    let committed = 0
    await expect(driveTurn({
      signal: ac.signal,
      prepare: async () => 42,
      read: async (_, received) => {
        attempts++
        if (stage === 'event') { received(); throw dropped() }
        if (stage === 'policy') throw Error('denied')
        if (stage === 'cancel') ac.abort()
        return 42
      },
      commit: async () => { committed++; throw dropped() },
      settle: async () => 'done',
    })).rejects.toThrow()
    expect(attempts).toBe(1)
    expect(committed).toBe(stage === 'commit' ? 1 : 0)
  })
  it.each(['length', 'duplicate', 'EOF'])('rejects ambiguous tool batches on %s', async reason => {
    async function* events() {
      const call = { type: 'tool-call' as const, call: { name: 'write', id: 'one', arguments: {} } }
      yield call
      if (reason === 'duplicate') yield call
      if (reason !== 'EOF') yield { type: 'done' as const, stopReason: reason, routeUsed: 'local' }
    }
    await expect(collectAnswer(events(), new AbortController().signal, () => {})).rejects.toThrow('No actions')
  })
})

it('ranks real tool descriptions above incidental parameter disclaimers and vague pronouns', async () => {
  const { searchToolSchemas } = await import('../src/tool-router.ts')
  const results = searchToolSchemas([
    { name: 'background', description: 'Start something', inputSchema: { type: 'object', properties: { cost: { description: 'Do not use the purchase price' } } } },
    { name: 'lookup', description: 'Look up prices', inputSchema: { type: 'object', properties: {} } },
  ], 'price of something')
  expect(results[0]?.name).toBe('lookup')
})

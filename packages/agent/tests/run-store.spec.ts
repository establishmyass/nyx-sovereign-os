import { describe, expect, it } from 'vitest'
import { RunStore } from '../src/runs.ts'

describe('one answer to several messages', () => {
  it('leaves the whole group open on a missing, repeated or closed member', () => {
    const runs = new RunStore()
    try {
      for (const id of ['main', 'followup', 'other']) {
        runs.add({ id, sessionId: 'chat', actor: 'owner', clientKey: id, title: id, requestJson: '{}', durable: true, now: 10 })
        runs.setStatus(id, 'running', '', 20)
      }
      runs.setStatus('other', 'stopped', 'Cancelled', 30)
      const before = runs.listInterrupted()
      expect(before.map(row => row.id)).toEqual(['main', 'followup'])
      for (const invalid of ['deleted', 'main', 'other']) {
        expect(() => runs.complete(['main', 'followup', invalid], 40)).toThrow('no longer active')
        expect(runs.listInterrupted()).toEqual(before)
        expect(runs.get('other')).toMatchObject({ status: 'stopped', error: 'Cancelled', endedAt: 30 })
      }
      runs.complete(['main', 'followup'], 50)
      expect(runs.listInterrupted()).toEqual([])
      for (const id of ['main', 'followup']) {
        expect(runs.byClientKey(id)).toMatchObject({ id, status: 'done', endedAt: 50 })
      }
    } finally { runs.close() }
  })
})

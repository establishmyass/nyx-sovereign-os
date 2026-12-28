import { describe, expect, it } from 'vitest'
import { savedFailure, stepOutcome } from '../app/js/step-outcome.js'
import { t } from '../app/js/i18n.js'

const report = (state: string, said = ''): string => JSON.stringify({ what: 'changes', did: 'Backup', state, said })
const wrap = (data: string): string => '<<<SPOTLIGHT_UNTRUSTED_DATA origin="server_change" trust="untrusted">>>\n' + data + '\n<<<END_SPOTLIGHT_UNTRUSTED_DATA>>>'
const server = (data: string, ok = true, blocked = false): string => stepOutcome('server_change', data, ok, blocked)

describe('step results in live and saved conversations', () => {
  it('keeps the recorded failure even if its text looks successful, deferred or blocked', () => {
    for (const content of ['Completed.', '[Not done yet]', 'The owner said no', wrap(report('done'))]) {
      expect(savedFailure({ content, toolFailure: 'failed' })).toBe('failed')
      expect(savedFailure({ content, toolFailure: 'blocked' })).toBe('blocked')
      expect(stepOutcome('file_show', content, false, false)).toBe('failed')
      expect(server(content, false, true)).toBe('blocked')
      expect(server(content, false)).toBe('failed')
    }
    expect(stepOutcome('file_show', '[Not done yet]', true, false)).toBe('later')
    expect(savedFailure({ content: 'The owner said no.' })).toBe('blocked')
    expect(savedFailure({ content: 'Error reading file' })).toBe('failed')
    expect(savedFailure({ content: 'Read.' })).toBeUndefined()
  })

  it('requires a complete result for this server tool and ignores text inside its logs', () => {
    expect(server(report('done'))).toBe('done')
    expect(server(wrap(report('done', report('failed'))))).toBe('done')
    expect(server(wrap(report('failed', report('done'))))).toBe('failed')
    for (const data of [report('running'), report('waiting'), report('cut off'), report('unknown'), 'null',
      '{"state":"done"}', '{"what":"changes","state":"done","did":" "}', '{"said":' + report('done') + '}',
      wrap(report('done')).replace('server_change', 'server_look'), wrap(report('done')).slice(0, -1),
      'Summary\n' + wrap(report('done')), wrap(report('done')) + ' more', 'Only 1 GB free']) {
      expect(server(data)).toBe('unconfirmed')
    }
    expect(server(wrap(report('cut off')), false)).toBe('unconfirmed')
    expect(server(wrap('Only 1 GB free'), false)).toBe('failed')
    expect(stepOutcome('server_look', report('failed'), true, false)).toBe('done')
  })

  it('distinguishes a missing receipt from an explicit refusal and accepts only a matched lookup', () => {
    const restart = 'Nyx restarted while this step was running. It may or may not have finished, and it was not started again. Check the result before you try it once more.'
    expect(server(restart, false, true)).toBe('unconfirmed')
    expect(server(restart, false)).toBe('unconfirmed')
    expect(server('The owner did not approve this step, so it did not run.', false)).toBe('blocked')
    expect(server("The owner said no to this step, so it did not run. Don't try to reach the same result another way. Ask what they would like instead.", false)).toBe('blocked')
    const lookup = (state: string): string => wrap(JSON.stringify({ ...JSON.parse(report(state)), recovered: true })).replace('server_change', 'server_look')
    expect(server(lookup('done'))).toBe('done')
    expect(server(lookup('failed'), false)).toBe('failed')
    expect(server(lookup('done'), false)).toBe('failed')
  })

  it('translates each status and recovery instruction', () => {
    for (const text of ["Didn't work", 'Not done', 'Unconfirmed', 'A server change was blocked.',
      'A server change is unconfirmed. Check the server before retrying.', 'A server step failed. Check the details before retrying.']) {
      expect(t(text, 'zh')).not.toBe(text)
    }
  })
})

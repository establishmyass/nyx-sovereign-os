// Parts adapted from Alma, MIT, Copyright (c) 2025-2026 yetone. See NOTICE.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WorkClock } from '../src/turn/clock.ts'
import { AnswerWatch, RUNAWAY_WINDOW, RepeatedCalls, SAME_CALL_MAX, goesInCircles, quotePiece, repeatedPiece, withoutRepeats } from '../src/turn/guards.ts'

const passage = 'Okay, so the user wants the summary table. I should list each file with its size and then sort by date. Let me write the table now and double-check the columns, so that nothing is counted twice in the totals at the end.\n\n'
function varied(length: number): string {
  let text = ''
  for (let i = 0; text.length < length; i += 1) text += `Step ${i}: check the ${(i * 7) % 13}-th branch of the parser; the case at line ${40 + i * 3} reads token ${(i * i) % 97}.\n`
  return text
}

describe('a text that repeats one piece', () => {
  it.each([
    ['a word', 'time ', 'time '],
    ['one character', '=', '='],
    ['a line', 'time.sleep(1)\n', 'time.sleep(1)\n'],
    ['a longer line', `${'x'.repeat(200)};`, `${'x'.repeat(200)};`],
  ])('is noticed for %s, wherever it began', (_name, piece, seen) => {
    expect(repeatedPiece(varied(3000) + piece.repeat(Math.ceil((RUNAWAY_WINDOW + 7) / piece.length)))).toBe(seen)
  })

  it('is left alone when it is short, when it ended, and when its lines only look alike', () => {
    expect(repeatedPiece('time '.repeat(3000))).toBeUndefined()
    expect(repeatedPiece(`${'time '.repeat(5000)}done`)).toBeUndefined()
    expect(repeatedPiece(varied(60_000))).toBeUndefined()
    expect(repeatedPiece(Array.from({ length: 4000 }, (_, i) => `<td>${i}</td>`).join('\n'))).toBeUndefined()
  })

  it('is kept only a few times, with the words before it', () => {
    expect(withoutRepeats(`Here is the list: ${'time '.repeat(4000)}`)).toBe('Here is the list: time time time…')
    expect(withoutRepeats(varied(30_000))).toBe(varied(30_000))
  })

  it('is quoted in a few signs', () => {
    expect(quotePiece('a\n')).toBe('"a\\n"')
    expect(quotePiece('x'.repeat(300)).length).toBeLessThan(50)
  })
})

describe('a thought that goes round in circles', () => {
  it.each([
    ['a paragraph', varied(3000) + passage.repeat(30), true],
    ['a short phrase', varied(500) + 'I will now proceed. '.repeat(900), true],
    ['one character', `Thinking${'='.repeat(17_000)}`, true],
    ['an empty board that she thinks about', `Level 3 looks like this:\n${'....................\n'.repeat(400)}`, false],
    ['a table with empty rows', `| a | b |\n${'|   |   |\n'.repeat(1000)}`, false],
    ['nothing twice', varied(40_000), false],
    ['too few times', varied(3000) + passage.repeat(3), false],
    ['a long passage, three times', varied(3000) + varied(1500).repeat(3), false],
    ['a circle that it left', passage.repeat(30) + varied(6000), false],
    ['a short text', 'ab'.repeat(100), false],
  ])('%s', (_name, text, isCircle) => { expect(goesInCircles(text)).toBe(isCircle) })
})

describe('one answer while it comes in', () => {
  const pieces = (text: string, size: number): string[] => text.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g')) ?? []

  it('stops soon after a call has run away, and says which', () => {
    const watch = new AnswerWatch()
    let read = 0
    let stuck
    for (const part of pieces(`{"code":"${'time '.repeat(40_000)}`, 7)) {
      read += part.length
      stuck = watch.call('c1', 'bash_exec', part) ?? undefined
      if (stuck !== undefined) break
    }
    expect(stuck).toEqual({ at: 'call', id: 'c1', tool: 'bash_exec', piece: 'time ' })
    expect(read).toBeLessThan(RUNAWAY_WINDOW + 3000)
  })

  it('keeps two calls apart, and lets a long file through', () => {
    const watch = new AnswerWatch()
    for (const part of pieces(varied(200_000), 50)) {
      expect(watch.call('a', 'fs_write', part)).toBeUndefined()
      expect(watch.call('b', 'fs_write', 'x')).toBeUndefined()
    }
  })

  it('notices a circle in a thought, and an endless line in the answer', () => {
    const watch = new AnswerWatch()
    const calm = new AnswerWatch()
    expect(pieces(varied(2000) + passage.repeat(40), 11).map(part => watch.thought(part)).find(Boolean)).toEqual({ at: 'thinking' })
    expect(pieces('ha '.repeat(8000), 11).map(part => watch.words(part)).find(Boolean)).toEqual({ at: 'text', piece: 'ha ' })
    expect(pieces(varied(100_000), 11).map(part => calm.words(part) ?? calm.thought(part)).find(Boolean)).toBeUndefined()
  })
})

describe('the same call again and again', () => {
  it('is said from the third time on, and stops the turn when nothing else happens in between', () => {
    const calls = new RepeatedCalls()
    const notes = Array.from({ length: SAME_CALL_MAX }, (_, i) => calls.note('look', { at: 'x' }, `{"found":false,"durationMs":${i}}`))
    expect(notes.slice(0, 3).map(Boolean)).toEqual([false, false, true])
    expect(calls.stuckOn).toBe('look')
  })

  it('ends repeated failures sooner without blocking a changed request or successful poll', () => {
    const calls = new RepeatedCalls()
    calls.note('open', { ids: [1, 2] }, 'blocked', 'blocked')
    expect(calls.blocked('open', { ids: [1, 2] })).toBe(true)
    expect(calls.blocked('open', { ids: [2, 1] })).toBe(false)
    for (let i = 0; i < 4; i++) calls.note('look', {}, 'not ready')
    expect(calls.stuckOn).toBeUndefined()
    for (let i = 0; i < 4; i++) calls.note('look', {}, 'not found', 'failed')
    expect(calls.stuckOn).toBe('look')
  })

  it('counts from the start when something changed, or something else was done', () => {
    const calls = new RepeatedCalls()
    for (let i = 0; i < 3 * SAME_CALL_MAX; i += 1) calls.note('look', {}, `line ${i}`)
    for (let i = 0; i < 3 * SAME_CALL_MAX; i += 1) calls.note(i % 2 === 0 ? 'look' : 'wait', {}, 'the same')
    expect(calls.stuckOn).toBeUndefined()
  })
})

describe('how long she has worked', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('leaves out the time in which she waits, and counts waits at once only once', () => {
    const clock = new WorkClock()
    vi.advanceTimersByTime(1000)
    const first = clock.wait()
    vi.advanceTimersByTime(60_000)
    const second = clock.wait()
    vi.advanceTimersByTime(60_000)
    first()
    first()
    expect(clock).toMatchObject({ isWaiting: true, workedMs: 1000 })
    vi.advanceTimersByTime(60_000)
    second()
    vi.advanceTimersByTime(500)
    expect(clock).toMatchObject({ isWaiting: false, workedMs: 1500 })
  })

  it('acts only after so much work, however long the owner took', () => {
    const act = vi.fn()
    const clock = new WorkClock()
    const answered = clock.wait()
    clock.after(300_000, act)
    vi.advanceTimersByTime(8 * 3_600_000)
    expect(act).not.toHaveBeenCalled()
    answered()
    vi.advanceTimersByTime(299_000)
    expect(act).not.toHaveBeenCalled()
    vi.advanceTimersByTime(31_000)
    expect(act).toHaveBeenCalledOnce()
  })

  it('is pushed back by a wait in the middle, and can be called off', () => {
    const act = vi.fn()
    const clock = new WorkClock()
    clock.after(600_000, act)
    const callOff = clock.after(600_000, () => { throw new Error('This was called off.') })
    vi.advanceTimersByTime(100_000)
    const answered = clock.wait()
    vi.advanceTimersByTime(900_000)
    answered()
    callOff()
    vi.advanceTimersByTime(499_000)
    expect(act).not.toHaveBeenCalled()
    vi.advanceTimersByTime(2000)
    expect(act).toHaveBeenCalledOnce()
  })
})

import { describe, expect, it } from 'vitest'
import { profileOf } from '@nyx-os/llm'
import { cap, chooseCaps, chooseOldNotes, choosePart, chooseParts, chooseShort, countTokens, endsOf, renderForNotes, roomFor, roughNotes, shorten, sourceKindsOf, splitPart, sumTokens, trimOldTurns, weave, type ContextRow } from '../src/context.ts'
import type { StoredMessageRecord } from '../src/session-store.ts'

const row = (id: number, role: StoredMessageRecord['role'], content: string, more: Partial<StoredMessageRecord> = {}): StoredMessageRecord =>
  ({ id, sessionId: 's', role, content, thinking: '', toolCalls: [], createdAt: id * 1000, ...more })
const picture = { kind: 'image' as const, mimeType: 'image/png', dataBase64: 'AAAA' }
const usual = profileOf('', 128_000)
const step = (id: number, chars = 10_000): StoredMessageRecord[] => [
  row(id, 'assistant', '', { toolCalls: [{ id: `c${id}`, name: 'look', arguments: {} }] }), row(id + 1, 'tool', `${id} ${'x'.repeat(chars)}`, { toolCallId: `c${id}`, toolName: 'look' }),
]
const HALF = /\p{Surrogate}/u
const idsOf = (rows: readonly ContextRow[]): number[] => rows.map(({ id }) => id)

describe('what the model reads of a conversation', () => {
  it('retains file provenance when clipping removes its heading and excludes raw files and tool output from rough notes', () => {
    const file = '\n\n[Attached Document: sensitive]\n' + 'x'.repeat(6000) + 'private-tail'
    const safe = row(1, 'user', 'Safe' + file)
    const clipped = cap(row(2, 'user', 'q'.repeat(500) + file), 200)
    expect(clipped.content).not.toContain('Attached Document')
    expect(clipped.content).toContain('private-tail')
    expect(sourceKindsOf([clipped])).toEqual(['document'])
    const prior = row(2, 'user', 'Continue', { context: 'x'.repeat(2000) + file })
    for (const cut of [cap(prior, 200), shorten([prior, row(3, 'user', 'More')], 2)[0]!]) {
      expect(cut.context).not.toContain('Attached Document')
      expect(cut.context).toContain('private-tail')
      expect(sourceKindsOf([cut])).toEqual(['document'])
    }
    const tool = row(3, 'tool', 'z'.repeat(5000) + file, { attachments: [picture] })
    expect(sourceKindsOf([tool])).toEqual(['tool', 'document', 'image'])
    const old = trimOldTurns([tool, row(4, 'user', 'Continue')])
    expect(old[0]?.content).not.toContain('Attached Document')
    expect(sourceKindsOf(shorten(old, 3))).toEqual(['tool', 'document'])
    expect(roughNotes([safe, clipped, tool])).toEqual('- #1 Owner: Safe')
  })

  it('counts more for scripts without spaces, for pictures and for tool calls', () => {
    expect(countTokens(row(1, 'user', 'a'.repeat(360)))).toBe(106)
    expect(countTokens(row(1, 'user', '你好'.repeat(50)))).toBe(106)
    expect(countTokens(row(1, 'user', '', { attachments: [picture] }))).toBeGreaterThan(1000)
    // Thinking counts only where it goes back.
    const thought = row(1, 'assistant', '', { thinking: 'a'.repeat(3600) })
    expect(countTokens(thought)).toBe(1006)
    expect(countTokens(thought, profileOf('claude-opus-5-6', 1_000_000))).toBe(6)
  })

  it('counts what a provider sealed, and leaves the answer around it as it was', () => {
    const providerParts = { route: 'openai/gpt-6.3-astra', order: [{ own: { type: 'reasoning', encrypted_content: 'z'.repeat(4800) } }, { call: 'c1' }] }
    const thought = row(1, 'assistant', '', { toolCalls: [{ id: 'c1', name: 'look', arguments: { words: 'w'.repeat(9000) } }], providerParts })
    expect(countTokens(thought) - countTokens(row(1, 'assistant', '', { toolCalls: thought.toolCalls }))).toBeGreaterThan(1000)
    const { providerParts: _none, ...open } = thought
    const [, , sealed, unsealed] = shorten([row(0, 'user', 'go'), row(1, 'user', 'and now'), { ...thought, id: 2 }, { ...open, id: 3 }], 3, true)
    expect(sealed).toEqual({ ...thought, id: 2 })
    expect(String(unsealed?.toolCalls[0]?.arguments.words)).toContain('#3 has all of it')
  })

  it('leaves room for the answer and for what else stands in the request', () => {
    expect(roomFor({ window: 1_000_000, history: 150_000 }, 10_000)).toBe(150_000)
    expect(roomFor({ window: 32_768, history: 16_384 }, 15_000)).toBe(12_852)
    expect(roomFor({ window: 8000, history: 4000 }, 9000)).toBe(2000)
  })

  it('leaves a turn alone, and shortens what earlier turns read and wrote', () => {
    const long = `start ${'x'.repeat(9000)} end`
    const rows = trimOldTurns([row(1, 'user', 'a'), row(2, 'assistant', '', { toolCalls: [{ id: 'c', name: 'fs_write', arguments: { path: 'a.txt', content: long } }] }), row(3, 'tool', long), row(4, 'user', 'b'), row(5, 'tool', long)], true)
    expect(rows[1]?.toolCalls[0]?.arguments).toMatchObject({ path: 'a.txt', content: expect.stringMatching(/^start x+\n\[… 4010 characters left out\. #2 has all of it …\]\nx+ end$/) })
    expect(rows[2]?.content).toMatch(/^start x+\n\[… 4010 characters left out\. #3 has all of it …\]\nx+ end$/)
    expect(rows[4]?.content).toBe(long)
    // Where others read along she can't open anything, so no number is promised.
    expect(trimOldTurns([row(3, 'tool', long), row(4, 'user', 'b')])[0]?.content).toContain('[… 4010 characters left out …]')
  })

  it('shows the pictures of the last three messages, and lets the frames of a turn go in groups', () => {
    const asked = [1, 2, 3, 4].map(id => row(id, 'user', `look ${id}`, { attachments: [picture] }))
    const seen = (count: number): number[] => trimOldTurns([...asked, ...Array.from({ length: count }, (_, index) => row(index + 5, 'tool', 'frame', { attachments: [picture] }))]).map(item => item.attachments?.length ?? 0)
    expect(seen(4)).toEqual([0, 1, 1, 1, 1, 1, 1, 1])
    expect(seen(6).slice(4)).toEqual([1, 1, 1, 1, 1, 1])
    expect(seen(7).slice(4)).toEqual([0, 0, 0, 0, 1, 1, 1])
    expect(seen(10).slice(4)).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 1, 1])
    expect(trimOldTurns(asked)[0]?.content).toMatch(/can't be seen any more\.\]$/)
    expect(trimOldTurns(asked, true)[0]?.content).toContain('#1 still has it.')
  })

  it('shortens the oldest results and arguments of a long turn in one big step, and keeps the last ones whole', () => {
    const written = row(1, 'assistant', '', { toolCalls: [{ id: 'w', name: 'fs_write', arguments: { content: 'y'.repeat(30_000), rows: Array.from({ length: 500 }, (_, id) => ({ id })) } }] })
    const rows = [row(0, 'user', 'go'), written, row(2, 'tool', 'saved', { toolCallId: 'w' }), ...[10, 20, 30, 40, 50, 60, 70, 80].flatMap(id => step(id))]
    const upTo = chooseShort(rows, 14_000, usual)
    const fitting = shorten(rows, upTo, true)
    expect(sumTokens(fitting, usual)).toBeLessThanOrEqual(14_000)
    expect(String(fitting[1]?.toolCalls[0]?.arguments.content)).toContain('#1 has all of it')
    expect(JSON.stringify(fitting[1]?.toolCalls[0]?.arguments).length).toBeLessThan(3000)
    expect(fitting.at(-7)?.content).toBe(rows.at(-7)?.content)
    // One more step changes nothing that stood there before.
    expect(shorten([...rows, ...step(90)], upTo, true).slice(0, rows.length)).toEqual(fitting)
    // When four long ones alone are too much, only the last one stays whole.
    const huge = [row(0, 'user', 'go'), ...[10, 20, 30, 40].flatMap(id => step(id, 40_000))]
    expect(chooseShort(huge, 14_000, usual)).toBe(31)
  })

  it('makes notes of the oldest part, up to a message of the owner, and never of the one that is being answered', () => {
    const talk = Array.from({ length: 10 }, (_, index) => row(index + 1, index % 2 === 0 ? 'user' : 'assistant', 'x'.repeat(3600)))
    expect(chooseParts(talk, 4500, usual).map(idsOf)).toEqual([[1, 2, 3, 4, 5, 6, 7, 8]])
    expect(chooseParts([row(1, 'user', 'x'.repeat(99_000))], 100, usual)).toEqual([])
    expect(chooseParts([row(1, 'user', 'x'.repeat(9000)), row(2, 'user', 'x'.repeat(99_000))], 100, usual).map(idsOf)).toEqual([[1]])
    // A note of hers stays where it is, and the parts beside it get their own.
    const noted = weave(talk.filter(({ id }) => id !== 3 && id !== 4), [{ from: 3, upTo: 4, parts: [[3, 4]], text: 'Hers.' }], undefined)
    expect(chooseParts(noted, 4500, usual).map(idsOf)).toEqual([[1, 2], [5, 6, 7, 8]])
  })

  it('makes notes of the oldest steps when one turn is too long alone, in whole steps', () => {
    const rows = [row(1, 'user', 'go'), ...[10, 20, 30, 40, 50].flatMap(id => step(id))]
    expect(chooseParts(rows, 7500, usual).map(idsOf)).toEqual([[10, 11, 20, 21, 30, 31]])
    expect(chooseParts(rows, 10, usual).map(idsOf)).toEqual([[10, 11, 20, 21, 30, 31]])
    expect(splitPart(rows.slice(1), 1100, usual).map(idsOf)).toEqual([[10, 11, 20, 21, 30, 31], [40, 41, 50, 51]])
  })

  it('folds the oldest notes together only when all of them take too much', () => {
    const note = (from: number, upTo: number) => ({ from, upTo, parts: [[from, upTo] as const], text: 'n'.repeat(3600) })
    const rows = weave([row(50, 'user', 'x')], [note(1, 9), note(10, 19), note(20, 29), note(30, 49), note(60, 69)], undefined)
    expect(chooseOldNotes(rows, 10_000, usual)).toEqual([])
    expect(chooseOldNotes(rows, 4000, usual).map(({ from }) => from)).toEqual([1, 10, 20])
  })

  it('puts aside what she chose in whole steps, and says why when it doesn\'t pay', () => {
    const rows = [row(1, 'user', 'a'.repeat(20_000)), row(2, 'assistant', 'b'.repeat(9000)), row(3, 'user', 'go'), ...step(10), ...step(20), ...step(30, 80)]
    expect(endsOf(choosePart(rows, [11, 20], 'Read.', usual).part)).toEqual([10, 21])
    expect(choosePart(rows, [1, 2], 'Read.', usual).freed).toBeGreaterThan(8000)
    expect(() => choosePart(rows, [1, 11], 'Read.', usual)).toThrow(/#3 is the message that you are answering/)
    expect(() => choosePart(rows, [400, 500], 'Read.', usual)).toThrow(/It goes from #1 to #31/)
    expect(() => choosePart(rows, [30, 31], 'Read.', usual)).toThrow(/Take a larger part/)
    expect(() => choosePart([row(1, 'user', 'a'.repeat(4000)), row(3, 'user', 'go'), ...step(10, 40_000)], [1, 1], 'Read.', usual)).toThrow(/read again for the full price/)
  })

  it('leaves no half of an emoji where it cuts, because providers refuse a request with one', () => {
    const rows = ['', 'x', 'xy'].map((start, index) => row(index + 1, 'tool', `${start}${'🌷'.repeat(20_000)}`))
    for (const item of [...trimOldTurns([...rows, row(9, 'user', 'go')], true), ...rows.map(one => cap(one, 200, true))]) expect(item.content).not.toMatch(HALF)
    expect(renderForNotes(rows, undefined, String)).not.toMatch(HALF)
  })

  it('cuts even a single message when nothing else helps', () => {
    const rows = [row(1, 'user', 'x'.repeat(400_000)), ...step(2, 90_000)]
    const caps = chooseCaps(rows, 3000, usual)
    const fitting = rows.map(item => cap(item, caps.get(item.id), true))
    expect(sumTokens(fitting, usual)).toBeLessThanOrEqual(3000)
    expect(fitting[0]?.content).toContain('#1 has all of it')
  })

  it('writes down who said what, and under which number, for the notes', () => {
    const text = renderForNotes([
      row(2, 'user', 'Book it'), row(3, 'assistant', '', { toolCalls: [{ id: 'a', name: 'web_fetch', arguments: { url: 'https://example.com' } }] }), row(4, 'tool', 'Booked', { toolName: 'web_fetch' }),
    ], { from: 1, upTo: 1, parts: [[1, 1]], text: 'Likes tea.' }, () => 'Monday')
    expect(text).toBe('WHAT CAME BEFORE (this note stays, so don\'t repeat it):\nLikes tea.\n\nCONVERSATION:\n#2 OWNER (Monday): Book it\n\n#3 YOU used web_fetch: {"url":"https://example.com"}\n\n#4 RESULT of web_fetch: Booked')
  })
})

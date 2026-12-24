import { describe, expect, it } from 'vitest'
import { chooseCut, countTokens, historyLimit, isTooLong, renderForNotes, squeezeTurn, trimOldTurns } from '../src/context.ts'
import type { StoredMessageRecord } from '../src/session-store.ts'

const row = (id: number, role: StoredMessageRecord['role'], content: string, more: Partial<StoredMessageRecord> = {}): StoredMessageRecord =>
  ({ id, sessionId: 's', role, content, thinking: '', toolCalls: [], createdAt: id * 1000, ...more })
const picture = { kind: 'image' as const, mimeType: 'image/png', dataBase64: 'AAAA' }

describe('what the model reads of a conversation', () => {
  it('counts more for scripts without spaces, for pictures and for tool calls', () => {
    expect(countTokens(row(1, 'user', 'a'.repeat(360)))).toBe(106)
    expect(countTokens(row(1, 'user', '你好'.repeat(50)))).toBe(106)
    expect(countTokens(row(1, 'user', '', { attachments: [picture] }))).toBeGreaterThan(1000)
    expect(historyLimit(1_000_000)).toBe(100_000)
    expect(historyLimit(32_768)).toBe(16_384)
  })

  it('leaves a turn alone, and shortens what earlier turns read', () => {
    const long = `start ${'x'.repeat(9000)} end`
    const rows = trimOldTurns([row(1, 'user', 'a'), row(2, 'tool', long), row(3, 'user', 'b'), row(4, 'tool', long)])
    expect(rows[1]?.content.length).toBeLessThan(5200)
    expect(rows[1]?.content).toMatch(/^start x+\n\[… \d+ characters left out …\]\nx+ end$/)
    expect(rows[3]?.content).toBe(long)
  })

  it('shows the pictures of the last three messages and the last three frames of this turn', () => {
    const asked = [1, 2, 3, 4].map(id => row(id, 'user', `look ${id}`, { attachments: [picture] }))
    const frames = [5, 6, 7, 8].map(id => row(id, 'tool', `frame ${id}`, { attachments: [picture] }))
    const seen = trimOldTurns([...asked, ...frames]).map(item => item.attachments?.length ?? 0)
    expect(seen).toEqual([0, 1, 1, 1, 0, 1, 1, 1])
    expect(trimOldTurns(asked)[0]?.content).toContain('can\'t be seen any more')
  })

  it('cuts before a message of the owner, and never takes the one that is being answered', () => {
    const rows = Array.from({ length: 10 }, (_, index) => row(index, index % 2 === 0 ? 'user' : 'assistant', 'x'.repeat(3600)))
    const cut = chooseCut(rows, 8000)
    expect(cut).toBe(8)
    expect(chooseCut([row(1, 'user', 'x'.repeat(99_000))], 100)).toBeUndefined()
    expect(chooseCut([row(1, 'user', 'a'), row(2, 'user', 'x'.repeat(99_000))], 100)).toBe(1)
  })

  it('makes one long turn fit by shortening its oldest results', () => {
    const rows = [row(0, 'user', 'go'), ...Array.from({ length: 12 }, (_, index) => row(index + 1, 'tool', `${index} ${'x'.repeat(10_000)}`))]
    const fitting = squeezeTurn(rows, 20_000)
    expect(isTooLong(fitting, 20_000)).toBe(false)
    expect(fitting[1]?.content.length).toBeLessThan(2000)
    expect(fitting.at(-1)?.content).toBe(rows.at(-1)?.content)
    expect(isTooLong(squeezeTurn([row(0, 'user', 'go'), row(1, 'tool', 'x'.repeat(200_000))], 4000), 4000)).toBe(false)
  })

  it('writes down who said what for the notes', () => {
    const text = renderForNotes({ upTo: 1, text: 'Likes tea.' }, [
      row(2, 'user', 'Book it'), row(3, 'assistant', '', { toolCalls: [{ id: 'a', name: 'web_fetch', arguments: { url: 'https://example.com' } }] }), row(4, 'tool', 'Booked', { toolName: 'web_fetch' }),
    ], () => 'Monday')
    expect(text).toBe('EARLIER NOTES:\nLikes tea.\n\nCONVERSATION:\nOWNER (Monday): Book it\n\nYOU used web_fetch: {"url":"https://example.com"}\n\nRESULT of web_fetch: Booked')
  })
})

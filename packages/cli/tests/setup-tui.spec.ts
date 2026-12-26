import { statSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { AUTONOMY_PRESETS } from '@nyx-os/sentinel'
import { Questions } from '../src/setup-questions.ts'
import { GO_BACK, interactiveConfirm, interactiveSelect, readMaskedLine, renderCard, renderSummaryBox, widthOf, wrap } from '../src/setup-tui.ts'

/** What stands in the window after everything that was written, row by row. */
function screenOf(written: string, columns: number): string[] {
  const rows = ['']
  let y = 0
  let x = 0
  const put = (char: string): void => {
    if (x + widthOf(char) > columns) { y += 1; x = 0 }
    rows[y] = `${(rows[y] ?? '').padEnd(x).slice(0, x)}${char}${(rows[y] ?? '').slice(x + 1)}`
    x += widthOf(char)
  }
  for (const [, code, letter, char = ''] of written.matchAll(/\p{Cc}\[([\d;?]*)([A-Za-z])|([^])/gu)) {
    if (letter === 'A') y = Math.max(0, y - Number(code || 1))
    else if (letter === 'J') { rows.length = y + 1; rows[y] = (rows[y] ?? '').slice(0, x) }
    else if (letter === 'K') rows[y] = ''
    else if (char === '\n') { y += 1; x = 0; rows[y] ??= '' }
    else if (char === '\r') x = 0
    else if (char !== '') { while (rows.length <= y) rows.push(''); put(char) }
  }
  return rows.map(row => row.trimEnd())
}

/** A terminal that a test types into. */
class Terminal extends PassThrough {
  isTTY = true
  isRaw = false
  columns = 80
  rows = 24

  setRawMode(isRaw: boolean): this {
    this.isRaw = isRaw
    return this
  }
}

const CONTROLS: readonly [string, (input: Terminal, output: Terminal) => Promise<unknown>][] = [
  ['a list', (input, output) => interactiveSelect(input, output, 'Pick one', [{ value: 'one', label: 'One' }])],
  ['a yes or no', (input, output) => interactiveConfirm(input, output, 'Sure?')],
  ['a hidden line', (input, output) => readMaskedLine(input, output, 'Password')],
]
const ENTER = '\r'
const ESC = '\x1b'
const UP = '\x1b[A'
const DOWN = '\x1b[B'
const LEFT = '\x1b[D'
const times = (count: number, key: string): string[] => Array.from({ length: count }, () => key)
const CTRL_C = '\x03'

/** Type keys into a control, and give back its answer with what the window shows before the last key and at the end. */
async function use<T>(columns: number, keys: readonly string[], ask: (input: Terminal, output: Terminal) => Promise<T>): Promise<{ answer: T, during: string[], after: string[] }> {
  const input = new Terminal()
  const output = Object.assign(new Terminal(), { columns })
  let written = ''
  output.on('data', (part: Buffer) => { written += part.toString() })
  const answer = ask(input, output)
  for (const key of keys.slice(0, -1)) { input.write(key); await new Promise(setImmediate) }
  const during = screenOf(written, columns)
  input.write(keys.at(-1) ?? '')
  const said = await answer
  await new Promise(setImmediate)
  return { answer: said, during, after: screenOf(written, columns) }
}
const PRESETS = AUTONOMY_PRESETS.map(({ id, label, summary, warning }) => ({ value: id, label, hint: summary, ...(warning === undefined ? {} : { warning }) }))

describe('the setup on a terminal', () => {
  it.each([50, 60, 80, 130])('draws a list in its own place in a window with %i columns, however often the arrows are pressed', async (columns) => {
    const { answer, during, after } = await use(columns, [...times(6, DOWN), ...times(3, UP), DOWN, ENTER], (input, output) =>
      interactiveSelect(input, output, 'What may she do without asking you?', PRESETS, { allowSkip: true, skipLabel: 'Keep it as it is', canGoBack: true }))
    expect(answer).toBeUndefined()
    const count = (words: string): number => during.filter(row => row.includes(words)).length
    expect(['What may she do', 'move', ...PRESETS.map(item => item.label), 'Keep it as it is'].map(count), during.join('\n')).toEqual(times(7, '1').map(Number))
    expect(Math.max(...during.map(widthOf))).toBeLessThan(columns)
    expect(after.filter(Boolean)).toEqual([expect.stringContaining('What may she do without asking you?: Kee')])
  })

  it('shows the whole text of the marked line, also in a narrow window', async () => {
    const { during } = await use(60, [...times(3, DOWN), ENTER], (input, output) => interactiveSelect(input, output, 'Which?', PRESETS))
    expect(during.join(' ').replace(/\s+/g, ' ')).toContain(PRESETS[3]?.hint)
    expect(during.join(' ').replace(/\s+/g, ' ')).toContain(PRESETS[3]?.warning)
  })

  it('takes Esc for leaving out and the left arrow for going back', async () => {
    const ask = (options: object) => (input: Terminal, output: Terminal): Promise<unknown> => interactiveSelect(input, output, 'Which?', PRESETS, options)
    expect((await use(80, [ESC], ask({ allowSkip: true }))).answer).toBeUndefined()
    expect((await use(80, [LEFT], ask({ canGoBack: true }))).answer).toBe(GO_BACK)
    expect((await use(80, [LEFT, ENTER], ask({}))).answer).toBe('ask-first')
    expect((await use(80, ['abc', ESC], (input, output) => readMaskedLine(input, output, 'Password'))).answer).toBe(GO_BACK)
    expect((await use(80, [ESC], (input, output) => interactiveConfirm(input, output, 'Look again?'))).answer).toBe(false)
  })

  it.each([50, 60, 80, 130])('shows a pasted key as dots on one row in a window with %i columns, and gives it back as it was typed', async (columns) => {
    const key = ' sk-a-key-that-is-longer-than-the-window-1234567890-1234567890-1234567890-1234567890 '
    const question = 'The key of the provider with the long name (Enter to go back)'
    const { answer, during } = await use(columns, [key, ENTER], (input, output) => readMaskedLine(input, output, question))
    expect(answer).toBe(key)
    expect(during.join(' ').replace(/\s+/g, ' ').split('The key of').length, during.join('\n')).toBe(2)
    expect(during.filter(row => row.includes('•'))).toHaveLength(1)
    expect(during.join('\n')).not.toContain('sk-a')
  })

  it('keeps every card inside the window', () => {
    for (const columns of [50, 60, 80, 130]) {
      const card = renderCard('How to get it', ['1. Open https://myaccount.google.com/apppasswords and create an app password for her.', `2. ${'x'.repeat(150)}`], 'border', false, columns)
      const summary = renderSummaryBox([{ label: 'Mail and calendar', value: '我的邮箱 sam@example.com, a-second-and-rather-long-address@example.com', configured: true }], true, columns)
      for (const row of `${card}\n${summary}`.split('\n')) expect(widthOf(row)).toBeLessThan(columns)
      expect(card.split('\n').filter(row => row.startsWith('│')).every(row => widthOf(row) === widthOf(card.split('\n')[1] ?? ''))).toBe(true)
    }
    expect(wrap('1. one two three', 9)).toEqual(['1. one', '   two', '   three'])
  })

  it('leaves the keyboard alone while she waits for somebody else, so that Ctrl-C ends the setup at once', async () => {
    const input = new Terminal()
    const questions = new Questions(input, new Terminal())
    const domain = questions.ask('Your domain')
    input.write(`nyx.example.com${ENTER}`)
    expect(await domain).toBe('nyx.example.com')
    expect(await questions.spin('Looking…', async () => input.isRaw)).toBe(false)
  })

  // While somebody still reads the keyboard, Node doesn't end, and the installer waits forever after "Finish".
  it.each(CONTROLS)('lets go of the keyboard after %s', async (_name, ask) => {
    for (const key of [ENTER, CTRL_C]) {
      const input = new Terminal()
      const output = new Terminal()
      output.resume()
      const answer = ask(input, output)
      input.write(key)
      if (key === CTRL_C) await expect(answer).rejects.toThrow('Setup cancelled by user.')
      else await answer
      expect(input.isPaused()).toBe(true)
      expect(input.isRaw).toBe(false)
    }
  })
})

it.skipIf(process.platform === 'win32')('keeps sovereignctl a program that can be run', () => {
  expect(statSync(join(import.meta.dirname, '../../../deploy/vps/sovereignctl')).mode & 0o111).toBe(0o111)
})

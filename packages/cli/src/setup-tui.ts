/**
 * What `nyx setup` draws in a terminal, with nothing but Node: cards, lists for the arrow keys, hidden lines and a small
 * spinner. Everything fits the width of the window, so that a list can be drawn again in its old place.
 * @module @nyx-os/cli/setup-tui
 */

import { emitKeypressEvents, type Key } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'

export interface TuiSelectOption<T extends string = string> {
  readonly value: T
  readonly label: string
  readonly hint?: string
  readonly badge?: string
  readonly warning?: string
}

export interface TuiSelectOptions {
  /** The line that is marked first. The one after the last option is the line for leaving out. */
  readonly initialIndex?: number
  readonly allowSkip?: boolean
  readonly skipLabel?: string
  /** Whether the left arrow leads to the part before. */
  readonly canGoBack?: boolean
}

export interface SummaryRow {
  readonly label: string
  readonly value: string
  readonly configured: boolean
}

/** The owner wants to go back instead of answering. */
export const GO_BACK = Symbol('back')

/** Colors out of the 256 that nearly every terminal knows, readable on a dark and on a light background. */
const TUI_COLORS = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  cyan: '\x1b[38;5;38m',
  mint: '\x1b[38;5;35m',
  amber: '\x1b[38;5;172m',
  crimson: '\x1b[38;5;203m',
  fg: '\x1b[39m',
  muted: '\x1b[38;5;245m',
  border: '\x1b[38;5;240m',
} as const

export type TuiColor = Exclude<keyof typeof TUI_COLORS, 'reset'>
export type TuiTone = 'cyan' | 'mint' | 'amber' | 'crimson' | 'border'

// ── Widths ───────────────────────────────────────────────────────────────────

/** How many columns and rows fit. A pipe has no edge, and some terminals don't say how wide they are. */
export function sizeOf(output: NodeJS.WritableStream): { readonly columns: number, readonly rows: number } {
  const { isTTY, columns, rows } = output as NodeJS.WriteStream
  return isTTY === true ? { columns: columns || 80, rows: rows || 24 } : { columns: Infinity, rows: Infinity }
}

const WIDE = /[\u{1100}-\u{115F}\u{2E80}-\u{303E}\u{3041}-\u{A4CF}\u{AC00}-\u{D7A3}\u{F900}-\u{FAFF}\u{FE30}-\u{FE6F}\u{FF00}-\u{FF60}\u{FFE0}-\u{FFE6}\u{1F300}-\u{1FAFF}\u{20000}-\u{3FFFD}]/u
const widthOfChar = (char: string): number => /[\p{Mn}\p{Cf}]/u.test(char) ? 0 : WIDE.test(char) ? 2 : 1
export const widthOf = (text: string): number => [...stripVTControlCharacters(text)].reduce((sum, char) => sum + widthOfChar(char), 0)

/** Shorten a line, with its colors, so that it stays one row. */
export function cut(text: string, width: number): string {
  if (widthOf(text) <= width) return text
  let out = ''
  let used = 0
  for (const part of text.split(/(\p{Cc}\[[0-9;]*m)/u)) {
    if (part.startsWith('\x1b')) { out += part; continue }
    for (const char of part) {
      if (used + widthOfChar(char) > width - 1) return `${out}…${text.includes('\x1b') ? TUI_COLORS.reset : ''}`
      out += char
      used += widthOfChar(char)
    }
  }
  return out
}

/** Break a text without colors into rows. What follows the first row stands under its words, also after "1. ". */
export function wrap(text: string, width: number): string[] {
  if (widthOf(text) <= width) return [text]
  const lead = /^\s*(?:\d+\. )?/.exec(text)?.[0] ?? ''
  const rows: string[] = []
  let row = lead
  let isEmpty = true
  const next = (): void => { rows.push(row); row = ' '.repeat(lead.length); isEmpty = true }
  for (const word of text.slice(lead.length).split(/ +/)) {
    if (!isEmpty && widthOf(row) + 1 + widthOf(word) > width) next()
    if (!isEmpty) row += ' '
    for (const char of word) {
      // Only a word that is longer than a whole row, such as an address, comes here.
      if (widthOf(row) + widthOfChar(char) > width) next()
      row += char
      isEmpty = false
    }
  }
  return [...rows, row]
}

export function useAnsiColor(stream: NodeJS.WritableStream): boolean {
  return (stream as NodeJS.WriteStream).isTTY === true && process.env.NO_COLOR === undefined
}

export function style(text: string, color: TuiColor, enabled: boolean): string {
  return enabled ? `${TUI_COLORS[color]}${text}${TUI_COLORS.reset}` : text
}

// ── Pictures ─────────────────────────────────────────────────────────────────

/** The name on top. */
export function renderBanner(title: string, subtitle: string, enabled: boolean, columns = Infinity): string {
  const width = Math.min(Math.max(widthOf(title), widthOf(subtitle), 52) + 4, columns - 3)
  const edge = style('│', 'border', enabled)
  const row = (words: string): string => {
    const shown = cut(words, width - 2)
    return `${edge} ${shown}${' '.repeat(width - 2 - widthOf(shown))} ${edge}`
  }
  return [
    '',
    style(`╭${'─'.repeat(width)}╮`, 'border', enabled),
    row(`${style('◆', 'cyan', enabled)} ${style(title, 'bold', enabled)}`),
    row(`  ${style(subtitle, 'muted', enabled)}`),
    style(`╰${'─'.repeat(width)}╯`, 'border', enabled),
    '',
  ].join('\n')
}

/** Where the owner is on the way: `━━─●─○─○  [02/07] Password`. */
export function renderStepHeader(step: number, total: number, title: string, enabled: boolean, columns = Infinity): string {
  const track = Array.from({ length: total }, (_, at) => at + 1 < step ? style('━━', 'mint', enabled) : at + 1 === step ? style('●', 'cyan', enabled) : style('○', 'border', enabled)).join(style('─', 'border', enabled))
  const badge = `[${String(step).padStart(2, '0')}/${String(total).padStart(2, '0')}]`
  return `\n${cut(`${track}  ${style(badge, 'cyan', enabled)} ${style(title, 'bold', enabled)}`, columns - 1)}`
}

/** A frame around steps to follow, a DNS record or recovery codes. A line with colors is cut, any other goes on in the next row. */
export function renderCard(title: string, lines: readonly string[], tone: TuiTone = 'border', enabled = true, columns = Infinity): string {
  const inner = Math.min(Math.max(widthOf(title) + 4, ...lines.map(widthOf), 48), columns - 5)
  const label = cut(` ${title} `, inner - 1)
  const edge = style('│', tone, enabled)
  const top = `${style('╭─', tone, enabled)}${style(label, tone === 'border' ? 'cyan' : tone, enabled)}${style(`${'─'.repeat(inner + 1 - widthOf(label))}╮`, tone, enabled)}`
  const rows = lines.flatMap(line => line.includes('\x1b') ? [cut(line, inner)] : wrap(line, inner))
  return ['', top, ...rows.map(row => `${edge} ${row}${' '.repeat(inner - widthOf(row))} ${edge}`), style(`╰${'─'.repeat(inner + 2)}╯`, tone, enabled), ''].join('\n')
}

/** Every part, and what stands there now. */
export function renderSummaryBox(rows: readonly SummaryRow[], enabled: boolean, columns = Infinity): string {
  const labelWidth = Math.max(...rows.map(row => row.label.length)) + 3
  return renderCard('Where things stand', rows.map(({ label, value, configured }) => cut(
    `${configured ? style('●', 'mint', enabled) : style('○', 'muted', enabled)} ${style(label.padEnd(labelWidth), configured ? 'fg' : 'muted', enabled)}${style(value, configured ? 'mint' : 'muted', enabled)}`,
    columns - 5,
  )), 'border', enabled, columns)
}

/** Something moves while she waits for an answer from elsewhere. */
export async function withSpinner<T>(output: NodeJS.WritableStream, label: string, work: () => Promise<T>): Promise<T> {
  if ((output as NodeJS.WriteStream).isTTY !== true) {
    output.write(`${label}\n`)
    return await work()
  }
  const color = useAnsiColor(output)
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
  let index = 0
  const draw = (): void => {
    const line = `  ${style(frames[index % frames.length] ?? '', 'cyan', color)} ${style(label, 'muted', color)}`
    output.write(`\r\x1b[2K${cut(line, sizeOf(output).columns - 1)}`)
    index += 1
  }
  draw()
  const timer = setInterval(draw, 80)
  try {
    return await work()
  } finally {
    clearInterval(timer)
    output.write('\r\x1b[2K')
  }
}

// ── Keys ─────────────────────────────────────────────────────────────────────

/** Draw lines again and again in the same place, also after the window got another width. */
function painter(output: NodeJS.WritableStream): (lines: readonly string[]) => void {
  let before: readonly string[] = []
  return (lines) => {
    const { columns } = sizeOf(output)
    const rows = before.reduce((sum, line) => sum + Math.max(1, Math.ceil(widthOf(line) / columns)), 0)
    const back = rows === 0 ? '' : `\r${rows > 1 ? `\x1b[${rows - 1}A` : ''}\x1b[0J`
    output.write(`${back}${lines.join('\n')}`)
    before = lines
  }
}

/** Hand every key to `onKey` until it is done. Then let go of the keyboard, because Node goes on as long as somebody reads it. */
async function readKeys<T>(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, onKey: (typed: string, key: Key, done: (value: T) => void) => void): Promise<T> {
  const keyboard = input as NodeJS.ReadStream
  emitKeypressEvents(keyboard)
  const wasRaw = keyboard.isRaw
  return await new Promise<T>((resolve, reject) => {
    const leave = (): void => {
      keyboard.off('keypress', hear)
      keyboard.off('end', stop)
      keyboard.setRawMode(Boolean(wasRaw))
      keyboard.pause()
      output.write('\n')
    }
    const stop = (): void => { leave(); reject(new Error('Setup cancelled by user.')) }
    const hear = (typed: string | undefined, key: Key): void => {
      if (key.ctrl === true && (key.name === 'c' || key.name === 'd')) stop()
      else onKey(typed ?? '', key, (value) => { leave(); resolve(value) })
    }
    keyboard.on('keypress', hear)
    keyboard.on('end', stop)
    keyboard.setRawMode(true)
    keyboard.resume()
  })
}

const isEnter = (key: Key): boolean => key.name === 'return' || key.name === 'enter'

/** A list for the arrow keys. `undefined` leaves it out. */
export async function interactiveSelect<T extends string>(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  prompt: string,
  options: readonly TuiSelectOption<T>[],
  { initialIndex = 0, allowSkip = false, skipLabel = 'Leave this out', canGoBack = false }: TuiSelectOptions = {},
): Promise<T | undefined | typeof GO_BACK> {
  const color = useAnsiColor(output)
  const lines: readonly Partial<TuiSelectOption<T>>[] = allowSkip ? [...options, { label: skipLabel }] : options
  let selected = Math.max(0, Math.min(initialIndex, lines.length - 1))
  const paint = painter(output)
  const mark = style('▸', 'cyan', color)
  const keys = `  ↑/↓ move · Enter choose${allowSkip ? ' · Esc skip' : ''}${canGoBack ? ' · ← back' : ''}`

  const draw = (): void => {
    const { columns, rows } = sizeOf(output)
    const width = columns - 1
    // In a very low window only the lines around the marked one are there.
    const room = Math.max(3, rows - 8)
    const from = Math.max(0, Math.min(selected - Math.floor(room / 2), lines.length - room))
    paint([
      ...wrap(prompt, width - 2).map((row, at) => `${at === 0 ? mark : ' '} ${style(row, 'fg', color)}`),
      cut(style(keys, 'muted', color), width),
      ...lines.slice(from, from + room).flatMap(({ label = '', hint, badge, warning, value }, at) => {
        const isNow = from + at === selected
        const text = `  ${isNow ? style('❯', 'cyan', color) : ' '} ${style(label, isNow ? 'cyan' : value === undefined ? 'muted' : 'fg', color)}${badge === undefined ? '' : ` ${style(`[${badge}]`, 'mint', color)}`}`
        const whole = hint ? `${text} ${style(`— ${hint}`, 'muted', color)}` : text
        // What doesn't fit beside the marked line stands below it.
        const isLong = isNow && hint !== undefined && widthOf(whole) > width
        return [
          cut(isLong ? text : whole, width),
          ...(isLong ? wrap(`      ${hint}`, width).map(row => style(row, 'muted', color)) : []),
          ...(isNow && warning !== undefined ? wrap(`      ! ${warning}`, width).map(row => style(row, 'crimson', color)) : []),
        ]
      }),
    ])
  }
  draw()

  return await readKeys<T | undefined | typeof GO_BACK>(input, output, (_typed, key, done) => {
    const leavesOut = key.name === 'escape' && allowSkip
    if (key.name === 'left' && canGoBack) done(GO_BACK)
    else if (isEnter(key) || leavesOut) {
      const { label = '', value } = lines[leavesOut ? lines.length - 1 : selected] ?? {}
      // The answer stays on the screen, and the list makes room.
      paint([cut(`${mark} ${prompt}: ${style(label.trim(), 'cyan', color)}`, sizeOf(output).columns - 1)])
      done(value)
    } else if (key.name === 'up' || key.name === 'k' || key.name === 'down' || key.name === 'j') {
      selected = (selected + (key.name === 'up' || key.name === 'k' ? -1 : 1) + lines.length) % lines.length
      draw()
    }
  })
}

/** The rows of a question, and how much room there is for the answer. After a long question the answer gets a row of its own. */
function questionRows(output: NodeJS.WritableStream, question: string, needs: number, color: boolean): { readonly rows: readonly string[], readonly last: string, readonly room: number } {
  const width = sizeOf(output).columns - 1
  const rows = wrap(question, width - 2).map((row, at) => `${at === 0 ? style('▸', 'cyan', color) : ' '} ${style(row, 'fg', color)}`)
  const last = rows.at(-1) ?? ''
  const room = width - widthOf(last) - 1
  return room >= needs ? { rows: rows.slice(0, -1), last: `${last} `, room } : { rows, last: '  ', room: width - 2 }
}

/** Yes or no, with the arrow keys, y or n. Esc means no. */
export async function interactiveConfirm(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, question: string, defaultYes = true): Promise<boolean> {
  const color = useAnsiColor(output)
  const paint = painter(output)
  let choice = defaultYes
  const draw = (): void => {
    const { rows, last } = questionRows(output, question, 14, color)
    paint([...rows, `${last}${choice ? style('[ Yes ]', 'mint', color) : style('  Yes  ', 'muted', color)} ${choice ? style('  No  ', 'muted', color) : style('[ No ]', 'amber', color)}`])
  }
  draw()
  return await readKeys<boolean>(input, output, (typed, key, done) => {
    const word = typed.toLowerCase()
    const answer = word === 'y' ? true : word === 'n' || key.name === 'escape' ? false : isEnter(key) ? choice : undefined
    if (answer === undefined && key.name !== 'left' && key.name !== 'right' && key.name !== 'tab') return
    choice = answer ?? !choice
    draw()
    if (answer !== undefined) done(answer)
  })
}

/** A line that shows only dots. It comes back exactly as it was typed, and Esc goes back. */
export async function readMaskedLine(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, prompt: string): Promise<string | typeof GO_BACK> {
  const color = useAnsiColor(output)
  const paint = painter(output)
  let value: readonly string[] = []
  const draw = (): void => {
    const { rows, last, room } = questionRows(output, `${prompt}:`, 16, color)
    paint([...rows, `${last}${style('•'.repeat(Math.min(value.length, room, 40)), 'cyan', color)}`])
  }
  draw()
  return await readKeys<string | typeof GO_BACK>(input, output, (typed, key, done) => {
    if (isEnter(key)) { done(value.join('')); return }
    if (key.name === 'escape') { done(GO_BACK); return }
    if (key.name === 'backspace') value = value.slice(0, -1)
    else if (key.ctrl === true && key.name === 'u') value = []
    else if (typed !== '' && key.ctrl !== true && key.meta !== true && !/\p{Cc}/u.test(typed)) value = [...value, ...typed]
    else return
    draw()
  })
}

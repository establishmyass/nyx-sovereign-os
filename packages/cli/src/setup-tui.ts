/**
 * Zero-dependency ANSI interactive TUI primitives for `nyx setup`.
 * Hermes-inspired modern terminal wizard: progress track, rounded cards,
 * arrow-key selectors, masked secret inputs, inline spinners, and status summaries,
 * with deterministic fallback when stdin/stdout is not a TTY or `NO_COLOR` is set.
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
  readonly initialIndex?: number
  readonly allowSkip?: boolean
  readonly skipLabel?: string
}

export interface SummaryRow {
  readonly label: string
  readonly value: string
  readonly configured: boolean
}

/** 24-bit ANSI palette (cool cyan / mint / crimson / amber / slate). */
export const TUI_COLORS = {
  reset: '\u001B[0m',
  bold: '\u001B[1m',
  dim: '\u001B[2m',
  cyan: '\u001B[38;2;34;211;238m',      // #22D3EE primary accent
  mint: '\u001B[38;2;52;211;153m',      // #34D399 active / ok
  amber: '\u001B[38;2;242;153;74m',     // #F2994A warm highlight
  crimson: '\u001B[38;2;244;63;94m',    // #F43F5E danger / stop
  violet: '\u001B[38;2;167;139;250m',   // #A78BFA reasoning / accent
  fg: '\u001B[38;2;226;232;240m',       // #E2E8F0 primary text
  muted: '\u001B[38;2;139;155;180m',    // #8B9BB4 secondary text
  border: '\u001B[38;2;51;65;85m',      // #334155 subtle frame
} as const

export type TuiTone = 'cyan' | 'mint' | 'amber' | 'crimson' | 'border'

const visibleLen = (text: string): number => stripVTControlCharacters(text).length

export function useAnsiColor(stream: NodeJS.WritableStream): boolean {
  return (stream as NodeJS.WriteStream).isTTY === true && process.env.NO_COLOR === undefined
}

export function style(text: string, color: keyof typeof TUI_COLORS, enabled: boolean): string {
  return enabled ? `${TUI_COLORS[color]}${text}${TUI_COLORS.reset}` : text
}

/** Render a sleek rounded HUD banner. */
export function renderBanner(title: string, subtitle: string, enabled: boolean): string {
  const width = Math.max(visibleLen(title), visibleLen(subtitle), 52) + 4
  const top = `╭${'─'.repeat(width)}╮`
  const bot = `╰${'─'.repeat(width)}╯`
  const row = (raw: string, styled: string): string => {
    const pad = ' '.repeat(Math.max(0, width - 2 - visibleLen(raw)))
    return `${style('│', 'border', enabled)} ${styled}${pad} ${style('│', 'border', enabled)}`
  }
  return [
    '',
    style(top, 'border', enabled),
    row(`◆ ${title}`, `${style('◆', 'cyan', enabled)} ${style(title, 'bold', enabled)}`),
    row(`  ${subtitle}`, `  ${style(subtitle, 'muted', enabled)}`),
    style(bot, 'border', enabled),
    '',
  ].join('\n')
}

/** Render a Hermes-style visual progress bar + step badge (`━━●○○○○  [02/07] OWNER SECURITY`). */
export function renderStepHeader(step: number, total: number, title: string, enabled: boolean): string {
  const safeTotal = Math.max(1, total)
  const safeStep = Math.max(1, Math.min(step, safeTotal))
  const trackParts: string[] = []
  for (let i = 1; i <= safeTotal; i += 1) {
    if (i < safeStep) trackParts.push(style('━━', 'mint', enabled))
    else if (i === safeStep) trackParts.push(style('●', 'cyan', enabled))
    else trackParts.push(style('○', 'border', enabled))
  }
  const track = trackParts.join(style('─', 'border', enabled))
  const badge = `[${String(safeStep).padStart(2, '0')}/${String(safeTotal).padStart(2, '0')}]`
  return `\n${track}  ${style(badge, 'cyan', enabled)} ${style(title, 'bold', enabled)}`
}

/** Render a rounded callout card for instructions, DNS records, or recovery codes. */
export function renderCard(
  title: string,
  lines: readonly string[],
  tone: TuiTone = 'border',
  enabled = true,
): string {
  const innerWidth = Math.max(
    visibleLen(title) + 4,
    ...lines.map(line => visibleLen(line)),
    48,
  )
  const titleLabel = ` ${title} `
  const topFill = Math.max(2, innerWidth + 2 - visibleLen(titleLabel) - 1)
  const top = `╭─${style(titleLabel, tone === 'border' ? 'cyan' : tone, enabled)}${style('─'.repeat(topFill), tone, enabled)}╮`
  const bot = style(`╰${'─'.repeat(innerWidth + 2)}╯`, tone, enabled)
  const body = lines.map((line) => {
    const pad = ' '.repeat(Math.max(0, innerWidth - visibleLen(line)))
    return `${style('│', tone, enabled)} ${line}${pad} ${style('│', tone, enabled)}`
  })
  return ['', style(top, tone, enabled), ...body, bot, ''].join('\n')
}

/** Render a compact status summary card across all setup sections. */
export function renderSummaryBox(rows: readonly SummaryRow[], enabled: boolean): string {
  const labelWidth = Math.max(...rows.map(r => r.label.length), 18) + 2
  const lines = rows.map((row) => {
    const dot = row.configured ? style('●', 'mint', enabled) : style('○', 'muted', enabled)
    const label = style(row.label.padEnd(labelWidth), row.configured ? 'fg' : 'muted', enabled)
    const value = row.configured
      ? style(row.value, 'mint', enabled)
      : style(row.value || 'not set up', 'muted', enabled)
    return `${dot} ${label}${value}`
  })
  return renderCard('Configuration Summary', lines, 'border', enabled)
}

/** Run an async check with a smooth Braille spinner on TTY terminals. */
export async function withSpinner<T>(
  output: NodeJS.WritableStream,
  label: string,
  work: () => Promise<T>,
): Promise<T> {
  const isTty = (output as NodeJS.WriteStream).isTTY === true
  const color = useAnsiColor(output)
  if (!isTty) {
    output.write(`${label}\n`)
    return await work()
  }
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
  let index = 0
  const draw = (): void => {
    const frame = style(frames[index % frames.length]!, 'cyan', color)
    output.write(`\r\u001B[2K  ${frame} ${style(label, 'muted', color)}`)
    index += 1
  }
  draw()
  const timer = setInterval(draw, 80)
  try {
    return await work()
  } finally {
    clearInterval(timer)
    output.write('\r\u001B[2K')
  }
}

/**
 * Interactive arrow-key selector for TTY terminals (`↑/↓` move, `Enter` confirm, `Esc` skip),
 * with deterministic numbered selection when piped or non-interactive.
 */
export async function interactiveSelect<T extends string>(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  prompt: string,
  options: readonly TuiSelectOption<T>[],
  opts: TuiSelectOptions = {},
  fallbackAsk?: (question: string, usual?: string) => Promise<string>,
): Promise<T | undefined> {
  if (options.length === 0) throw new Error('interactiveSelect requires at least one option.')
  const initialIndex = opts.initialIndex ?? 0
  const allowSkip = opts.allowSkip ?? false
  const isTty = (input as NodeJS.ReadStream).isTTY === true && (output as NodeJS.WriteStream).isTTY === true
  const color = useAnsiColor(output)

  if (!isTty) {
    output.write(`\n${prompt}\n`)
    options.forEach((opt, idx) => {
      const hint = opt.hint ? ` — ${opt.hint}` : ''
      output.write(`  ${idx + 1}. ${opt.label}${hint}\n`)
    })
    if (fallbackAsk) {
      const raw = await fallbackAsk(allowSkip ? 'Number (Enter to skip)' : 'Choose a number', allowSkip ? '' : String(initialIndex + 1))
      if (raw === '' && allowSkip) return undefined
      const n = Number.parseInt(raw, 10)
      if (Number.isInteger(n) && n >= 1 && n <= options.length) {
        return options[n - 1]!.value
      }
    }
    return allowSkip ? undefined : options[Math.max(0, Math.min(initialIndex, options.length - 1))]!.value
  }

  const allOptions: readonly (TuiSelectOption<T> & { readonly isSkip?: boolean })[] = allowSkip
    ? [...options, { value: '__skip__' as T, label: opts.skipLabel ?? 'Skip for now', hint: 'Press Esc or Enter here', isSkip: true }]
    : options

  let selected = Math.max(0, Math.min(initialIndex, allOptions.length - 1))
  const readStream = input as NodeJS.ReadStream
  emitKeypressEvents(readStream)
  const wasRaw = readStream.isRaw
  readStream.setRawMode(true)
  readStream.resume()

  let renderedLines = 0
  const draw = (): void => {
    if (renderedLines > 0) {
      output.write(`\u001B[${renderedLines}A\u001B[0J`)
    }
    const keysHint = allowSkip ? '(↑/↓ move · Enter select · Esc skip)' : '(↑/↓ move · Enter select)'
    const lines: string[] = [
      `${style('▸', 'cyan', color)} ${style(prompt, 'fg', color)} ${style(keysHint, 'muted', color)}`,
    ]
    allOptions.forEach((opt, i) => {
      const active = i === selected
      const cursor = active ? style('❯', opt.isSkip ? 'muted' : 'cyan', color) : ' '
      const labelColor = opt.isSkip ? (active ? 'fg' : 'muted') : (active ? 'cyan' : 'fg')
      const badge = opt.badge ? ` ${style(`[${opt.badge}]`, 'mint', color)}` : ''
      const hint = opt.hint ? ` ${style(`— ${opt.hint}`, 'muted', color)}` : ''
      lines.push(`  ${cursor} ${style(opt.label, labelColor, color)}${badge}${hint}`)
      if (active && opt.warning) {
        lines.push(`      ${style(`! ${opt.warning}`, 'crimson', color)}`)
      }
    })
    renderedLines = lines.length
    output.write(`${lines.join('\n')}\n`)
  }

  draw()

  return await new Promise<T | undefined>((resolve, reject) => {
    const cleanup = (): void => {
      readStream.off('keypress', onKey)
      readStream.setRawMode(Boolean(wasRaw))
      readStream.pause()
    }
    const onKey = (_str: string, key: Key): void => {
      if (key.ctrl && key.name === 'c') {
        cleanup()
        reject(new Error('Setup cancelled by user.'))
        return
      }
      if (key.name === 'escape' && allowSkip) {
        cleanup()
        resolve(undefined)
        return
      }
      if (key.name === 'up' || key.name === 'k') {
        selected = (selected - 1 + allOptions.length) % allOptions.length
        draw()
      } else if (key.name === 'down' || key.name === 'j') {
        selected = (selected + 1) % allOptions.length
        draw()
      } else if (key.name === 'return' || key.name === 'enter') {
        cleanup()
        const picked = allOptions[selected]!
        resolve(picked.isSkip ? undefined : picked.value)
      }
    }
    readStream.on('keypress', onKey)
  })
}

/** Interactive Yes/No toggle pills on TTY (`←/→` / `y` / `n` / `Enter`). */
export async function interactiveConfirm(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  question: string,
  defaultYes = true,
): Promise<boolean> {
  const color = useAnsiColor(output)
  let choice = defaultYes
  const readStream = input as NodeJS.ReadStream
  emitKeypressEvents(readStream)
  const wasRaw = readStream.isRaw
  readStream.setRawMode(true)
  readStream.resume()

  const draw = (): void => {
    const yesPill = choice ? style('[ Yes ]', 'mint', color) : style('  Yes  ', 'muted', color)
    const noPill = !choice ? style('[ No ]', 'amber', color) : style('  No  ', 'muted', color)
    output.write(`\r\u001B[2K${style('▸', 'cyan', color)} ${style(question, 'fg', color)}  ${yesPill} ${noPill}`)
  }

  draw()

  return await new Promise<boolean>((resolve, reject) => {
    const cleanup = (): void => {
      readStream.off('keypress', onKey)
      readStream.setRawMode(Boolean(wasRaw))
      readStream.pause()
      output.write('\n')
    }
    const onKey = (str: string, key: Key): void => {
      if (key.ctrl && key.name === 'c') {
        cleanup()
        reject(new Error('Setup cancelled by user.'))
        return
      }
      if (key.name === 'left' || key.name === 'right' || key.name === 'tab') {
        choice = !choice
        draw()
      } else if (str?.toLowerCase() === 'y') {
        choice = true
        cleanup()
        resolve(true)
      } else if (str?.toLowerCase() === 'n') {
        choice = false
        cleanup()
        resolve(false)
      } else if (key.name === 'return' || key.name === 'enter') {
        cleanup()
        resolve(choice)
      }
    }
    readStream.on('keypress', onKey)
  })
}

/** Masked secret reader on TTY showing `•` feedback while keeping the secret off-screen. */
export async function readMaskedLine(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  prompt: string,
): Promise<string> {
  const color = useAnsiColor(output)
  const readStream = input as NodeJS.ReadStream
  emitKeypressEvents(readStream)
  const wasRaw = readStream.isRaw
  readStream.setRawMode(true)
  readStream.resume()

  let value = ''
  const draw = (): void => {
    const dots = value.length > 0 ? style('•'.repeat(Math.min(value.length, 40)), 'cyan', color) : ''
    output.write(`\r\u001B[2K${style('▸', 'cyan', color)} ${style(prompt, 'fg', color)}: ${dots}`)
  }
  draw()

  return await new Promise<string>((resolve, reject) => {
    const cleanup = (): void => {
      readStream.off('keypress', onKey)
      readStream.setRawMode(Boolean(wasRaw))
      readStream.pause()
      output.write('\n')
    }
    const onKey = (str: string, key: Key): void => {
      if (key.ctrl && key.name === 'c') {
        cleanup()
        reject(new Error('Setup cancelled by user.'))
        return
      }
      if (key.name === 'return' || key.name === 'enter') {
        cleanup()
        resolve(value.trim())
        return
      }
      if (key.name === 'backspace') {
        if (value.length > 0) {
          value = value.slice(0, -1)
          draw()
        }
        return
      }
      if (key.name === 'escape') {
        cleanup()
        resolve('')
        return
      }
      if (str && !key.ctrl && !key.meta) {
        value += str
        draw()
      }
    }
    readStream.on('keypress', onKey)
  })
}

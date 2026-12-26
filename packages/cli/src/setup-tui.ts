/**
 * Zero-dependency ANSI interactive TUI primitives for `nyx setup`.
 * Aesthetic: Cyber-Minimalist dark-cool slate (`#0B0E14` / `#22D3EE` / `#34D399` / `#F43F5E` / `#E2E8F0`),
 * with automatic graceful fallback when stdin/stdout is not a TTY or `NO_COLOR` is set.
 * @module @nyx-os/cli/setup-tui
 */

import { emitKeypressEvents, type Key } from 'node:readline'

export interface TuiSelectOption<T extends string = string> {
  readonly value: T
  readonly label: string
  readonly hint?: string
  readonly warning?: string
}

/** Cyber-Minimalist 24-bit ANSI palette (cool cyan / mint / crimson / slate). */
export const TUI_COLORS = {
  reset: '\u001B[0m',
  bold: '\u001B[1m',
  dim: '\u001B[2m',
  cyan: '\u001B[38;2;34;211;238m',      // #22D3EE primary accent
  mint: '\u001B[38;2;52;211;153m',      // #34D399 active / ok
  crimson: '\u001B[38;2;244;63;94m',    // #F43F5E danger / stop
  violet: '\u001B[38;2;167;139;250m',   // #A78BFA reasoning / memory
  fg: '\u001B[38;2;226;232;240m',       // #E2E8F0 primary text
  muted: '\u001B[38;2;139;155;180m',    // #8B9BB4 secondary text
  border: '\u001B[38;2;30;41;59m',      // #1E293B 1px frame
} as const

export function useAnsiColor(stream: NodeJS.WritableStream): boolean {
  return (stream as NodeJS.WriteStream).isTTY === true && process.env.NO_COLOR === undefined
}

export function style(text: string, color: keyof typeof TUI_COLORS, enabled: boolean): string {
  return enabled ? `${TUI_COLORS[color]}${text}${TUI_COLORS.reset}` : text
}

/** Render a crisp Cyber-Minimalist HUD banner with corner brackets. */
export function renderBanner(title: string, subtitle: string, enabled: boolean): string {
  const width = Math.max(title.length, subtitle.length, 44) + 4
  const top = `┌─${'─'.repeat(width)}─┐`
  const bot = `└─${'─'.repeat(width)}─┘`
  const pad = (line: string): string => `│ ${line}${' '.repeat(Math.max(0, width - line.length))} │`
  if (!enabled) {
    return `\n${top}\n${pad(title)}\n${pad(subtitle)}\n${bot}\n`
  }
  return [
    '',
    style(top, 'border', true),
    `${style('│', 'border', true)} ${style(title, 'cyan', true)}${' '.repeat(Math.max(0, width - title.length))} ${style('│', 'border', true)}`,
    `${style('│', 'border', true)} ${style(subtitle, 'muted', true)}${' '.repeat(Math.max(0, width - subtitle.length))} ${style('│', 'border', true)}`,
    style(bot, 'border', true),
    '',
  ].join('\n')
}

/** Render a clean step header like `[02/05] AUTONOMY PROFILE`. */
export function renderStepHeader(step: number, total: number, title: string, enabled: boolean): string {
  const badge = `[${String(step).padStart(2, '0')}/${String(total).padStart(2, '0')}]`
  if (!enabled) return `\n${badge} ${title}`
  return `\n${style(badge, 'cyan', true)} ${style(title, 'bold', true)}`
}

/**
 * Interactive arrow-key selector for TTY terminals, with instant fallback to
 * numbered prompt selection when piped or non-interactive.
 */
export async function interactiveSelect<T extends string>(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  prompt: string,
  options: readonly TuiSelectOption<T>[],
  initialIndex = 0,
  fallbackAsk?: (question: string, usual?: string) => Promise<string>,
): Promise<T> {
  if (options.length === 0) throw new Error('interactiveSelect requires at least one option.')
  const isTty = (input as NodeJS.ReadStream).isTTY === true && (output as NodeJS.WriteStream).isTTY === true
  const color = useAnsiColor(output)

  if (!isTty) {
    output.write(`\n${prompt}\n`)
    options.forEach((opt, idx) => {
      const hint = opt.hint ? ` — ${opt.hint}` : ''
      output.write(`  ${idx + 1}. ${opt.label}${hint}\n`)
    })
    if (fallbackAsk) {
      const raw = await fallbackAsk('Choose a number', String(initialIndex + 1))
      const n = Number.parseInt(raw, 10)
      if (Number.isInteger(n) && n >= 1 && n <= options.length) {
        return options[n - 1]!.value
      }
    }
    return options[Math.max(0, Math.min(initialIndex, options.length - 1))]!.value
  }

  let selected = Math.max(0, Math.min(initialIndex, options.length - 1))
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
    const lines: string[] = [
      `${style('▸', 'cyan', color)} ${style(prompt, 'fg', color)} ${style('(↑/↓ move, Enter confirm)', 'muted', color)}`,
    ]
    options.forEach((opt, i) => {
      const active = i === selected
      const cursor = active ? style('❯', 'cyan', color) : ' '
      const label = active ? style(opt.label, 'cyan', color) : style(opt.label, 'fg', color)
      const hint = opt.hint ? ` ${style(`— ${opt.hint}`, 'muted', color)}` : ''
      lines.push(`  ${cursor} ${label}${hint}`)
      if (active && opt.warning) {
        lines.push(`      ${style(`! ${opt.warning}`, 'crimson', color)}`)
      }
    })
    renderedLines = lines.length
    output.write(`${lines.join('\n')}\n`)
  }

  draw()

  return await new Promise<T>((resolve, reject) => {
    const cleanup = (): void => {
      readStream.off('keypress', onKey)
      readStream.setRawMode(Boolean(wasRaw))
    }
    const onKey = (_str: string, key: Key): void => {
      if (key.ctrl && key.name === 'c') {
        cleanup()
        reject(new Error('Setup cancelled by user.'))
        return
      }
      if (key.name === 'up' || key.name === 'k') {
        selected = (selected - 1 + options.length) % options.length
        draw()
      } else if (key.name === 'down' || key.name === 'j') {
        selected = (selected + 1) % options.length
        draw()
      } else if (key.name === 'return' || key.name === 'enter') {
        cleanup()
        resolve(options[selected]!.value)
      }
    }
    readStream.on('keypress', onKey)
  })
}

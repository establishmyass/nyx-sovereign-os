/**
 * How `nyx setup` asks: with arrow keys and hidden lines in a terminal, and line by line when the answers come through a
 * pipe, as in tests and checks.
 * @module @nyx-os/cli/setup-questions
 */

import { createInterface, type Interface } from 'node:readline'
import { Writable } from 'node:stream'
import {
  GO_BACK,
  interactiveConfirm,
  interactiveSelect,
  readMaskedLine,
  renderCard,
  sizeOf,
  style,
  useAnsiColor,
  widthOf,
  withSpinner,
  wrap,
  type TuiColor,
  type TuiSelectOption,
  type TuiTone,
} from './setup-tui.ts'

/** The owner left before the end. */
export class SetupStopped extends Error {
  constructor() {
    super('Stopped. What worked before is saved.\nGo on at any time with: nyx setup')
  }
}

/** The owner went back to the part before. */
export class WentBack extends Error {}

export class Questions {
  private readonly lines: string[] = []
  private readonly input: NodeJS.ReadableStream
  private readonly output: NodeJS.WritableStream
  private reader: Interface | undefined
  readonly isTerminal: boolean
  readonly color: boolean
  /** Whether there is something to go back to. */
  canGoBack = false
  private waiting: { answer: (line: string) => void, stop: (reason: Error) => void } | undefined
  private isClosed = false
  private isHidden = false

  constructor(input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
    this.input = input
    this.output = output
    this.isTerminal = (input as NodeJS.ReadStream).isTTY === true && (output as NodeJS.WriteStream).isTTY === true
    this.color = useAnsiColor(output)
    if (!this.isTerminal) this.ensureReader()
  }

  get columns(): number { return sizeOf(this.output).columns }

  private ensureReader(): Interface {
    if (this.reader !== undefined) return this.reader
    const screen = new Writable({
      write: (chunk, _encoding, done) => {
        if (!this.isHidden) this.output.write(chunk as Buffer)
        done()
      },
    })
    // Without the width, a long line that is changed at its end is drawn in the wrong place.
    if (this.isTerminal) Object.defineProperty(screen, 'columns', { get: () => this.columns })
    const rl = createInterface({ input: this.input, output: screen, terminal: this.isTerminal, historySize: 0 })
    rl.on('line', (line) => {
      const { waiting } = this
      this.waiting = undefined
      if (waiting === undefined) this.lines.push(line)
      else waiting.answer(line)
    })
    rl.on('close', () => {
      if (this.reader !== rl) return
      this.isClosed = true
      this.waiting?.stop(new SetupStopped())
    })
    this.reader = rl
    return rl
  }

  /** The keys belong to one reader at a time. */
  private async withKeys<T>(work: () => Promise<T>): Promise<T> {
    this.close()
    try {
      return await work()
    } catch (error) {
      throw error instanceof Error && error.message === 'Setup cancelled by user.' ? new SetupStopped() : error
    }
  }

  say(text: string): void { this.output.write(`${text}\n`) }

  /** Words that go on in the next row under their beginning. */
  tell(text: string, tone: TuiColor = 'muted', mark = ''): void {
    const rows = wrap(text, this.columns - 3 - widthOf(mark))
    this.say(rows.map((row, at) => `  ${at === 0 ? mark : ' '.repeat(widthOf(mark))}${style(row, tone, this.color)}`).join('\n'))
  }
  good(text: string): void { this.tell(text, 'mint', style('✓ ', 'mint', this.color)) }
  bad(text: string): void { this.tell(text, 'crimson', style('! ', 'crimson', this.color)) }
  card(title: string, lines: readonly string[], tone: TuiTone = 'border'): void { this.say(renderCard(title, lines, tone, this.color, this.columns)) }

  private next(prompt: string): Promise<string> {
    const ready = this.lines.shift()
    if (ready !== undefined) {
      this.output.write(prompt)
      return Promise.resolve(ready)
    }
    if (this.isClosed) return Promise.reject(new SetupStopped())
    const rl = this.ensureReader()
    return new Promise((answer, stop) => {
      this.waiting = { answer, stop }
      rl.setPrompt(prompt)
      rl.prompt()
    })
  }

  async ask(question: string, usual = ''): Promise<string> {
    const words = `${question}${usual === '' ? '' : ` [${usual}]`}: `
    const mark = this.color ? `${style('▸', 'cyan', true)} ` : ''
    // A long question leaves the row below to the answer.
    const isLong = widthOf(words) + 24 > this.columns
    if (isLong) this.say(wrap(words.trim(), this.columns - 3).map((row, at) => `${at === 0 ? mark : '  '}${row}`).join('\n'))
    const answer = (await this.next(isLong ? '  ' : `${mark}${words}`)).trim()
    if (!this.isTerminal) this.output.write('\n')
    return answer === '' ? usual : answer
  }

  /** Like `ask`, but what the owner types or pastes never appears. It comes back exactly as it was typed. */
  async askHidden(question: string): Promise<string | typeof GO_BACK> {
    if (this.isTerminal) return await this.withKeys(() => readMaskedLine(this.input, this.output, question))
    this.output.write(`${question}: `)
    this.isHidden = true
    try {
      return await this.next('')
    } finally {
      this.isHidden = false
      this.output.write('\n')
    }
  }

  /** A key or a token. Spaces around it come from copying. Empty means back. */
  async askSecret(question: string): Promise<string> {
    const typed = await this.askHidden(question)
    return typed === GO_BACK ? '' : typed.trim()
  }

  async askYes(question: string, usual = true): Promise<boolean> {
    if (this.isTerminal) return await this.withKeys(() => interactiveConfirm(this.input, this.output, question, usual))
    for (;;) {
      const answer = (await this.ask(`${question} [${usual ? 'Y/n' : 'y/N'}]`)).toLowerCase()
      if (answer === '') return usual
      if (answer === 'y' || answer === 'yes') return true
      if (answer === 'n' || answer === 'no') return false
      this.say('Please type y or n.')
    }
  }

  /** One of the options, or nothing when the owner leaves it out. `startsAt` is the line that is marked first. */
  async select<T>(
    options: readonly T[],
    toOption: (option: T, index: number) => Omit<TuiSelectOption, 'value'>,
    question: string,
    { skipLabel, startsAt = 0 }: { readonly skipLabel: string, readonly startsAt?: number | 'skip' },
  ): Promise<T | undefined> {
    if (this.isTerminal) {
      const lines = options.map((option, index) => ({ ...toOption(option, index), value: String(index) }))
      const picked = await this.withKeys(() => interactiveSelect(this.input, this.output, question, lines, { initialIndex: startsAt === 'skip' ? options.length : startsAt, allowSkip: true, skipLabel, canGoBack: this.canGoBack }))
      if (picked === GO_BACK) throw new WentBack()
      return picked === undefined ? undefined : options[Number(picked)]
    }
    this.say(`\n${options.map((option, index) => {
      const { label, badge, hint } = toOption(option, index)
      return `  ${index + 1}. ${label}${badge === undefined ? '' : ` [${badge}]`}${hint ? `  ${hint}` : ''}`
    }).join('\n')}\n`)
    for (;;) {
      const answer = await this.ask(question)
      if (answer === '') return undefined
      const chosen = /^\d+$/.test(answer) ? options[Number(answer) - 1] : undefined
      if (chosen !== undefined) return chosen
      this.say(`Please type a number from 1 to ${options.length}, or press Enter.`)
    }
  }

  spin<T>(label: string, work: () => Promise<T>): Promise<T> {
    // Nobody needs the keys meanwhile. A reader that still has them would keep a Ctrl-C to itself until the next question.
    if (this.isTerminal) this.close()
    return withSpinner(this.output, label, work)
  }

  close(): void {
    const old = this.reader
    this.reader = undefined
    old?.close()
  }
}

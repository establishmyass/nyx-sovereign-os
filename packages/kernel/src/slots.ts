/**
 * A slot is a place that several makers can fill, such as the services that search the web. Every maker keeps to the
 * same small contract. So a better one next month is one new file, and nothing else changes. The contracts stand in
 * `@nyx-os/slots`, and what fills them in `@nyx-os/adapters` or in a plugin.
 * @module @nyx-os/kernel/slots
 */

import type { Disposer } from './kernel.ts'

/** Something that the owner gives, such as the key of a service. */
export interface OwnersKey {
  /** Its name in the vault, such as `EXA_API_KEY`. */
  readonly name: string
  readonly label: string
  /** What the owner gets for it, in a sentence. */
  readonly about?: string
  /** Where they get it. Without a page it is the address of something that they run themselves. */
  readonly page?: string
  /** It costs nothing to begin with, and no card is asked for. */
  readonly isFree?: boolean
}

export interface SlotMaker {
  readonly id: string
  /** As the owner and she read it. */
  readonly name: string
  /** Without it, the maker works by itself. */
  readonly needs?: OwnersKey
  /** It works without anything, and often fails. So it always comes last. */
  readonly isLastResort?: boolean
}

export interface SlotOptions {
  readonly id: string
  readonly secret: (name: string) => string | undefined
  /** The makers that the owner wants first, by their ids. */
  readonly order?: () => readonly string[]
}

export interface FirstAnswer<M extends SlotMaker, T> {
  readonly maker?: M
  readonly answer?: T
  /** Why the ones before it brought nothing, in words for her and the owner. */
  readonly problems: readonly string[]
}

export class Slot<M extends SlotMaker = SlotMaker> {
  readonly id: string
  private readonly options: SlotOptions
  private readonly filled: M[] = []

  constructor(options: SlotOptions, makers: readonly M[] = []) {
    this.id = options.id
    this.options = options
    for (const maker of makers) this.fill(maker)
  }

  fill(maker: M): Disposer {
    if (this.filled.some(item => item.id === maker.id)) throw new Error(`The slot "${this.id}" has a "${maker.id}" already.`)
    this.filled.push(maker)
    return () => { const at = this.filled.indexOf(maker); if (at >= 0) this.filled.splice(at, 1) }
  }

  /** All of them, in the order in which they are asked. */
  get makers(): M[] {
    const wanted = this.options.order?.() ?? []
    const place = ({ id, isLastResort }: M): number => isLastResort === true ? Number.MAX_SAFE_INTEGER : wanted.includes(id) ? wanted.indexOf(id) : wanted.length
    return this.filled.toSorted((a, b) => place(a) - place(b))
  }

  /** What the owner gave for this maker, or nothing. */
  keyOf({ needs }: M): string {
    return needs === undefined ? '' : this.options.secret(needs.name)?.trim() ?? ''
  }

  isReady(maker: M): boolean {
    return maker.needs === undefined || this.keyOf(maker) !== ''
  }

  get ready(): M[] {
    return this.makers.filter(maker => this.isReady(maker))
  }

  /** Ask one after the other, until one of them brings something. `undefined` from `ask` means that it has nothing. */
  async firstOf<T>(ask: (maker: M, key: string) => Promise<T | undefined>, signal?: AbortSignal): Promise<FirstAnswer<M, T>> {
    const problems: string[] = []
    for (const maker of this.ready) {
      try {
        const answer = await ask(maker, this.keyOf(maker))
        if (answer !== undefined) return { maker, answer, problems }
        problems.push(`${maker.name} found nothing.`)
      } catch (error) {
        if (signal?.aborted === true) throw error
        const reason = error instanceof Error ? error.message : String(error)
        problems.push(error instanceof Error && (error.name === 'TimeoutError' || reason === 'fetch failed') ? `${maker.name} can't be reached from your server.` : reason)
      }
    }
    return { problems }
  }
}

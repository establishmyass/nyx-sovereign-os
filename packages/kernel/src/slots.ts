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
  /** The maker works without it too, only with less. */
  readonly isOptional?: boolean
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

/** A service said no in a way that asking again at once can't change. */
export class Refusal extends Error {
  /** How long it wants to be left alone, in milliseconds. 0 when it didn't say. */
  readonly waitMs: number
  /** Only the owner can change it, with another key or with money. */
  readonly isForOwner: boolean
  constructor(words: string, { waitMs = 0, isForOwner = false }: { readonly waitMs?: number, readonly isForOwner?: boolean } = {}) {
    super(words)
    this.waitMs = waitMs
    this.isForOwner = isForOwner
  }
}

/** What went wrong with a maker since it last answered. */
export interface Trouble {
  readonly words: string
  readonly since: number
  readonly at: number
  readonly count: number
  /** Until then it isn't asked again. */
  readonly until: number
  readonly isForOwner: boolean
}

/** One bad minute is no trouble. So often, and for so long, is. */
const FAILS_OFTEN = 3
const FAILS_LONG_MS = 10 * 60_000
/** After a refusal of the key, the next question may go there again so much later. */
const LOOK_AGAIN_MS = 10 * 60_000
const LONGEST_WAIT_MS = 60 * 60_000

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
  /** By maker, with the key that it happened with: another key is a new start. */
  private readonly troubles = new Map<string, Trouble & { readonly key: string }>()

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

  /**
   * All of them, in the order in which they are asked. One that the owner gave a key or an address comes before one that
   * only works because it needs none: whoever set up a search server of their own wants the questions to go there.
   */
  get makers(): M[] {
    const wanted = this.options.order?.() ?? []
    const place = (maker: M): number => maker.isLastResort === true ? Number.MAX_SAFE_INTEGER : wanted.includes(maker.id) ? wanted.indexOf(maker.id) : wanted.length + (maker.needs?.isOptional === true && this.keyOf(maker) === '' ? 1 : 0)
    return this.filled.toSorted((a, b) => place(a) - place(b))
  }

  /** What the owner gave for this maker, or nothing. */
  keyOf({ needs }: M): string {
    return needs === undefined ? '' : this.options.secret(needs.name)?.trim() ?? ''
  }

  isReady(maker: M): boolean {
    return maker.needs === undefined || maker.needs.isOptional === true || this.keyOf(maker) !== ''
  }

  troubleOf(maker: M): Trouble | undefined {
    const trouble = this.troubles.get(maker.id)
    return trouble?.key === this.keyOf(maker) ? trouble : undefined
  }

  /** Trouble that the owner should hear about. One bad minute is none, also of a maker that is seldom asked again. */
  lastingTroubleOf(maker: M): Trouble | undefined {
    const trouble = this.troubleOf(maker)
    return trouble !== undefined && (trouble.isForOwner || (trouble.count >= FAILS_OFTEN && trouble.at - trouble.since >= FAILS_LONG_MS)) ? trouble : undefined
  }

  /** The maker that should answer first, when it keeps failing and others answer in its place. */
  get failing(): { readonly maker: M, readonly trouble: Trouble } | undefined {
    const [maker] = this.ready
    const trouble = maker === undefined || maker.isLastResort === true ? undefined : this.lastingTroubleOf(maker)
    return maker === undefined || trouble === undefined ? undefined : { maker, trouble }
  }

  private noteTrouble(maker: M, key: string, words: string, error: unknown): void {
    const [now, before, refusal] = [Date.now(), this.troubleOf(maker), error instanceof Refusal ? error : undefined]
    const isForOwner = refusal?.isForOwner === true
    const waitMs = Math.min(LONGEST_WAIT_MS, isForOwner ? LOOK_AGAIN_MS : refusal?.waitMs ?? 0)
    this.troubles.set(maker.id, { key, words, since: before?.since ?? now, at: now, count: (before?.count ?? 0) + 1, until: Math.max(before?.until ?? 0, now + waitMs), isForOwner })
  }

  get ready(): M[] {
    return this.makers.filter(maker => this.isReady(maker))
  }

  /**
   * Ask one after the other, until one of them brings something. `undefined` from `ask` means that it has nothing.
   * One that asked for time gets it, as long as another one is there. `isTrial` when the owner wants to know now.
   */
  async firstOf<T>(ask: (maker: M, key: string) => Promise<T | undefined>, signal?: AbortSignal, isTrial = false, eligible?: (maker: M) => boolean): Promise<FirstAnswer<M, T>> {
    const problems: string[] = []
    const ready = eligible ? this.ready.filter(eligible) : this.ready
    const waits = (maker: M): boolean => !isTrial && (this.troubleOf(maker)?.until ?? 0) > Date.now()
    const isAnyFree = ready.some(maker => !waits(maker))
    for (const maker of ready) {
      const key = this.keyOf(maker)
      if ((isAnyFree || eligible) && waits(maker)) { problems.push(this.troubleOf(maker)?.words ?? ''); continue }
      try {
        const answer = await ask(maker, key)
        this.troubles.delete(maker.id)
        if (answer !== undefined) return { maker, answer, problems }
        problems.push(`${maker.name} found nothing.`)
      } catch (error) {
        if (signal?.aborted === true) throw error
        const reason = error instanceof Error ? error.message : String(error)
        const words = error instanceof Error && (error.name === 'TimeoutError' || reason === 'fetch failed') ? `${maker.name} can't be reached from your server.` : reason
        problems.push(words)
        this.noteTrouble(maker, key, words, error)
      }
    }
    return { problems }
  }
}

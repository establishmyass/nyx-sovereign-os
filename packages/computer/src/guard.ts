/**
 * Stands between her and the driver of a computer. A step gets through only while the session runs, while she holds the
 * mouse, on the screen that she saw last, and in an app that the owner allowed.
 * @module @nyx-os/computer/guard
 */

import { answered } from '@nyx-os/kernel'
import type { ActResult, ComputerAct, ComputerNews, ComputerSession, ComputerTarget, Screen, ScreenThing, Spot } from '@nyx-os/slots'
import { isQuietKey } from './words.ts'

const TO_ANSWER_MS = 60_000
const TO_CLOSE_MS = 10_000
/** After so long without a step, another chat may have the computer. */
const IDLE_MS = 600_000
/** So many steps in a row without anything happening are enough. */
const MOST_IN_VAIN = 3
const SECRET_HERE = 'A password or a code belongs there, and only the owner writes it. Use op: hand_over.'

export interface OpenComputer {
  readonly target: ComputerTarget
  readonly apps: readonly string[]
  readonly until: number
  /** The chat that it was opened in. No other one gets a hand on it. */
  readonly sessionId: string
  /** The specific task approved for this live session. Never used to extend the deadline. */
  readonly reason?: string
}

/** What the service hears of a session: that it is over, that hands changed, or that the owner stopped her at the computer itself. */
export type GuardNews = 'over' | 'hands' | 'stopped'

/** What she saw, with a number, so that a step can say which screen it means. */
export interface SeenScreen extends Screen { readonly n: number }

export class ComputerGuard {
  readonly about: OpenComputer
  private readonly session: ComputerSession
  private readonly tell: (news: GuardNews) => void
  private readonly now: () => number
  private readonly timer: NodeJS.Timeout
  private seen: SeenScreen | undefined
  private count = 0
  /** Goes up with each change of hands. What began before it counts for nothing. */
  private hands = 0
  private holder: 'her' | 'owner' = 'her'
  private isClosed = false
  private inVain = 0
  private lastUsed: number

  constructor(session: ComputerSession, about: OpenComputer, tell: (news: GuardNews) => void, now: () => number = Date.now) {
    this.session = session
    this.about = about
    this.tell = tell
    this.now = now
    this.lastUsed = now()
    this.timer = setTimeout(() => { void this.close() }, Math.min(Math.max(0, about.until - now()), 2 ** 31 - 1))
    this.timer.unref()
    session.listen?.((news) => { this.hear(news) })
  }

  /** The owner is at the computer itself. It did what they want already, so here only the books change. */
  private hear(news: ComputerNews): void {
    if (this.isClosed) return
    if (news === 'ended' || news === 'stopped') {
      if (news === 'stopped') this.tell('stopped')
      void this.close()
    // Theirs counts each time: it may come while she gets it back, and has to be the last word.
    } else if (news === 'owner' || this.holder === 'owner') this.pass(news)
  }
  private pass(to: 'her' | 'owner'): void {
    this.hands += 1
    this.seen = undefined
    this.inVain = 0
    this.lastUsed = this.now()
    this.holder = to
    this.tell('hands')
  }

  get isWithOwner(): boolean { return this.holder === 'owner' }
  get isIdle(): boolean { return this.holder === 'her' && this.now() - this.lastUsed > IDLE_MS }
  get screen(): SeenScreen | undefined { return this.seen }

  private needHands(): void {
    if (this.isClosed || this.now() >= this.about.until) throw new Error('This session on the computer is over. Open a new one, if there is more to do.')
    if (this.holder === 'owner') throw new Error('The owner has mouse and keyboard right now. Wait until they give them back, or ask with op: hand_over whether they are done.')
  }

  async look(withPicture: boolean, signal?: AbortSignal, whole = false): Promise<SeenScreen> {
    this.needHands()
    const { hands } = this
    this.lastUsed = this.now()
    const limit = within(signal)
    const screen = await answered(this.session.look({ withPicture, ...(whole ? { whole } : {}) }, limit), limit)
    // The owner may have taken over while the picture was on its way, and what they do there is not for her.
    if (hands !== this.hands || this.isClosed) throw new Error('The owner took over in the meantime, so there is nothing to see.')
    this.needHands()
    this.count += 1
    // Of an app that the owner didn't allow she sees that it is there, and nothing else.
    const { state, app } = screen
    this.seen = this.about.apps.includes(app) ? { ...screen, n: this.count } : { state, app, title: '', things: [], n: this.count }
    return this.seen
  }

  /** The thing that a step means, on the screen that she saw last. */
  thingAt(spot: Spot | undefined): ScreenThing | undefined {
    if (spot === undefined || !('thing' in spot)) return undefined
    return this.seen?.things.find(({ id }) => id === spot.thing)
  }

  /** Why a step can't be done, before anybody is asked about it. `n` is the screen that she means. */
  whyNot(act: ComputerAct, n?: number): string | undefined {
    try { this.needHands() } catch (error) { return error instanceof Error ? error.message : String(error) }
    const { seen, about: { apps } } = this
    if (seen === undefined) return 'Look at the screen first.'
    if (n !== seen.n) return `Say in \`screen\` which one you mean. The last one that you saw is ${seen.n}, and each step makes a new one.`
    if (act.do === 'open') return apps.includes(act.app) ? undefined : `The owner allowed ${apps.join(', ')}, and not ${act.app}.`
    if (!apps.includes(seen.app)) return `"${seen.app}" is in front now, and the owner allowed only ${apps.join(', ')}. Bring one of them to the front with op: open_app.`
    for (const spot of [('at' in act ? act.at : undefined), (act.do === 'drag' ? act.to : undefined)]) {
      if (spot !== undefined && 'thing' in spot && this.thingAt(spot) === undefined) return `There is no "${spot.thing}" on the screen. Look again.`
    }
    if (!seen.things.some(({ takesSecret }) => takesSecret === true)) return undefined
    // Here a field for a password is in reach. Whatever could end up in it needs a place of its own.
    if (act.do === 'keys') return isQuietKey(act.keys) ? undefined : 'There is a field for a password or a code on this screen, so only keys that write nothing work here. Press a button by its id, or use op: hand_over.'
    if ((act.do === 'press' || act.do === 'drag') && ('x' in act.at || (act.do === 'drag' && 'x' in act.to))) return 'Use a named control while a password field is visible, or hand over to the owner.'
    if (act.do !== 'type') return undefined
    if (act.at === undefined || this.thingAt(act.at)?.takesSecret === true) return SECRET_HERE
    if ('x' in act.at) return 'There is a field for a password or a code on this screen, so name the field that you mean by its id.'
    return act.text.includes('\t') ? 'There is a field for a password or a code on this screen, and a tab could lead into it. Write into each field by its id.' : undefined
  }

  async act(act: ComputerAct, n?: number, signal?: AbortSignal): Promise<{ readonly result: ActResult, readonly note: string, readonly screen: SeenScreen }> {
    const why = this.whyNot(act, n)
    if (why !== undefined || this.seen === undefined) throw new Error(why ?? 'Look at the screen first.')
    const { hands } = this
    const { state } = this.seen
    // One screen is good for one step. After it, everything may be somewhere else.
    this.seen = undefined
    const limit = within(signal)
    const { result, note = '' } = await answered(this.session.act(act, state, limit), limit)
    if (hands !== this.hands || this.isClosed) throw new Error('The owner took over during this step. Look again once they give it back.')
    this.inVain = result === 'nothing' ? this.inVain + 1 : 0
    const screen = await this.look(false, signal)
    return { result, note: this.inVain >= MOST_IN_VAIN ? `${note} ${this.inVain} steps in a row changed nothing. Try another way, or hand it over.`.trim() : note, screen }
  }

  /** Mouse and keyboard change hands. Nothing that she saw or began before counts any more, and nobody films the owner. */
  async give(to: 'her' | 'owner'): Promise<void> {
    if (this.isClosed) throw new Error('This session on the computer is over.')
    if (to === 'her' && this.holder === 'her') return
    // First it is theirs, whatever the driver answers.
    if (to === 'owner') this.pass('owner')
    const { hands } = this
    const say = async (who: 'her' | 'owner'): Promise<void> => answered(this.session.give(who), AbortSignal.timeout(TO_CLOSE_MS))
    if (to === 'owner') {
      const [given, film] = await Promise.allSettled([say('owner'), answered(this.session.film?.(false) ?? Promise.resolve(), AbortSignal.timeout(TO_CLOSE_MS))])
      for (const answer of [given, film]) if (answer.status === 'rejected') throw new Error(`The computer did not confirm that control stopped: ${answer.reason instanceof Error ? answer.reason.message : 'It failed.'}`)
      return
    }
    await say('her')
    // The owner took it again in the meantime. The computer heard both, and theirs has to be the last.
    if (hands !== this.hands) { await say('owner'); return }
    this.pass('her')
    await answered(this.session.film?.(true) ?? Promise.resolve(), AbortSignal.timeout(TO_CLOSE_MS)).catch(() => undefined)
  }

  /** It is over at once for her. The computer hears of it, but nothing waits until it answers. */
  async close(): Promise<void> {
    if (this.isClosed) return
    this.isClosed = true
    this.hands += 1
    this.seen = undefined
    clearTimeout(this.timer)
    this.tell('over')
    await answered(Promise.resolve().then(() => this.session.close()), AbortSignal.timeout(TO_CLOSE_MS)).catch(() => undefined)
  }
}

const within = (signal: AbortSignal | undefined): AbortSignal => signal === undefined ? AbortSignal.timeout(TO_ANSWER_MS) : AbortSignal.any([signal, AbortSignal.timeout(TO_ANSWER_MS)])

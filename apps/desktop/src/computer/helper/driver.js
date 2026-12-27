/**
 * A driver whose work is done by two helpers of the system: one with the hands and the eyes, and one that only hears the
 * owner. So nothing that she does can keep the owner's hand from being heard.
 */

import { OVERLAY_TITLE } from '../driver.js'
import { piecesOf } from './pieces.js'
import { startHelper } from './process.js'

/** @typedef {import('../driver.js').Driver} Driver */
/** @typedef {import('../driver.js').Thing} Thing */
/** @typedef {(question: object, signal?: AbortSignal) => Promise<any>} Ask */
/**
 * @typedef {object} System what is different from one system to the next
 * @property {import('./process.js').Command} hands
 * @property {import('./process.js').Command} ears
 * @property {(why: string) => string} words what the owner reads when a helper ends, by what it said last
 * @property {(lacks: string[]) => string} missing the same for what the system doesn't allow yet
 * @property {(ask: Ask, signal: AbortSignal) => Promise<import('../driver.js').Shot>} shoot
 * @property {(app: { name: string, path?: string }, ask: Ask, signal: AbortSignal) => Promise<void>} open
 */

/** So long a helper may take. PowerShell needs some seconds until it answers at all. */
const ANSWER_MS = 20_000
const FIRST_ANSWER_MS = 45_000
/** The ears say each second that they still hear. */
const BEAT_MS = 1000
const MISSED_BEATS = 5
/** A helper that nobody needs ends, and one that looked very often makes room for a new one. */
const IDLE_MS = 60_000
const MOST_LOOKS = 500
const BETWEEN_MOVES_MS = 12

/** What a field says about itself when a code belongs into it. That it hides its letters is something that the system tells. */
const FOR_A_CODE = /\b(?:password|passcode|pass ?phrase|pin|otp|totp|2fa|mfa|cvv|cvc|csc)\b|(?:verification|security|one[- ]time|authentication|confirmation|recovery|backup|login|sign[- ]in) (?:code|key)|\bcard ?(?:number|no)\b|passwort|kennwort|contrase[nñ]a|mot de passe|密码|密碼|验证码|驗證碼|口令|卡号/i
/** What a program in a terminal asks last when it wants one. */
const ASKS_SECRET = /(?:passwor[dt]|pass ?phrase|passcode|\bpin\b|\botp\b|verification code|kennwort|密[码碼]|口令|パスワード)[^\n]{0,80}[:：]\s*$/i
const asksForCode = (/** @type {{ kind: string, name: string, value?: string | undefined }} */ { kind, name, value = '' }) => kind === 'text field' && (FOR_A_CODE.test(name) || ASKS_SECRET.test(value.trimEnd()))

/** @param {System} system @returns {Driver} */
export function helpedDriver(system) {
  /** @type {{ helper: import('./process.js').Helper, isAwake: boolean, waiting: Map<number, { done: (value: any) => void, fail: (error: Error) => void, timer: ReturnType<typeof setTimeout> }> } | undefined} */
  let hands
  let [count, looks, hasAsked] = [0, 0, false]
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let idle
  /** What she saw last. @type {import('../driver.js').View | undefined} */
  let view
  /** Where the button of the mouse is held. @type {import('../driver.js').Point | undefined} */
  let held
  /** Where the apps lie, by name. @type {Map<string, string | undefined>} */
  let known = new Map()

  function begin() {
    /** @type {NonNullable<typeof hands>['waiting']} */
    const waiting = new Map()
    const mine = { waiting, isAwake: false, helper: startHelper(system.hands, ({ id, ok, error }) => {
      mine.isAwake = true
      const one = waiting.get(id)
      if (one === undefined) return
      waiting.delete(id)
      clearTimeout(one.timer)
      if (error === undefined) one.done(ok)
      else one.fail(new Error(error))
    }, (why) => {
      if (hands === mine) hands = undefined
      for (const { fail, timer } of waiting.values()) { clearTimeout(timer); fail(new Error(why === '' ? 'The app in front doesn\'t answer.' : system.words(why))) }
      waiting.clear()
    }) }
    return mine
  }
  /** The next question gets a new helper. */
  function rest() {
    clearTimeout(idle)
    if (hands === undefined || hands.waiting.size > 0) return
    hands.helper.stop()
    ;[hands, looks] = [undefined, 0]
  }
  /** @type {Ask} */
  const ask = (question, signal) => new Promise((done, fail) => {
    signal?.throwIfAborted()
    const mine = hands ??= begin()
    const id = count += 1
    // Whatever hangs there hangs for the next question too.
    const timer = setTimeout(() => { mine.helper.end('') }, mine.isAwake ? ANSWER_MS : FIRST_ANSWER_MS)
    mine.waiting.set(id, { done, fail, timer })
    mine.helper.say({ ...question, id })
    clearTimeout(idle)
    idle = setTimeout(rest, IDLE_MS)
    idle.unref()
  })
  async function findApps() {
    /** @type {{ name: string, path?: string }[]} */
    const apps = await ask({ do: 'apps' })
    known = new Map(apps.toReversed().map(({ name, path }) => [name, path]))
    return [...new Set(apps.map(({ name }) => name))]
  }

  return {
    async missing() {
      try {
        const lacks = await ask({ do: 'missing', isFirst: !hasAsked })
        if (lacks.length === 0) return ''
        hasAsked = true
        // What the owner allows now counts for a helper that starts afterwards.
        rest()
        return system.missing(lacks)
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    },
    apps: findApps,
    listen: ears => new Promise((done, fail) => {
      let [isReady, missed] = [false, 0]
      const helper = startHelper(system.ears, (said) => {
        missed = 0
        if (said.isReady === true && !isReady) { isReady = true; done(stop) }
        if (said.hand !== undefined) ears.hand(said.hand)
      }, (why) => {
        clearInterval(pulse)
        const words = why === '' ? 'Nyx can\'t hear mouse and keyboard any more.' : system.words(why)
        if (isReady) ears.deaf(words)
        else fail(new Error(words))
      })
      const stop = () => { clearInterval(pulse); helper.stop() }
      // It counts beats and not the time, because this process may have been busy itself.
      const pulse = setInterval(() => { missed += 1; if (missed > (isReady ? MISSED_BEATS : FIRST_ANSWER_MS / BEAT_MS)) helper.end('') }, BEAT_MS)
      pulse.unref()
    }),
    async look(apps, signal) {
      if (looks >= MOST_LOOKS) rest()
      looks += 1
      const seen = await ask({ do: 'look', apps, overlay: OVERLAY_TITLE }, signal)
      const things = seen.things.map((/** @type {Thing} */ { value, ...thing }) => thing.takesSecret === true || asksForCode({ ...thing, value }) ? { ...thing, takesSecret: true } : { ...thing, ...(value === undefined ? {} : { value }) })
      view = { ...seen, things }
      return { ...seen, things }
    },
    async front(signal) {
      const { app, focus, takesSecret } = await ask({ do: 'front' }, signal)
      return { app, takesSecret: takesSecret === true || (focus !== undefined && asksForCode(focus)) }
    },
    shoot: signal => system.shoot(ask, signal),
    async act(step, signal) {
      if (step.do === 'open') {
        if (!known.has(step.app)) await findApps()
        if (!known.has(step.app)) throw new Error(`There is no app "${step.app}" on this computer.`)
        const path = known.get(step.app)
        await system.open({ name: step.app, ...(path === undefined ? {} : { path }) }, ask, signal)
        return
      }
      for (const piece of piecesOf(step, view)) {
        signal.throwIfAborted()
        if (piece.do === 'mouse') held = piece.what === 'up' ? undefined : piece.at
        await ask(piece, signal)
        if (piece.do === 'mouse') await new Promise((done) => { setTimeout(done, BETWEEN_MOVES_MS) })
      }
    },
    async letGo() {
      const at = held
      held = undefined
      if (at !== undefined) await ask({ do: 'mouse', what: 'up', at })
    },
    async close() {
      clearTimeout(idle)
      hands?.helper.stop()
      hands = undefined
    },
  }
}

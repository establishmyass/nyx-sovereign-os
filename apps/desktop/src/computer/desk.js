/**
 * What keeps the owner safe on this very computer, whatever the server says. A step gets through only while a session
 * runs that has a time and a list of apps, while she has the hands, and on the screen that she saw last. The owner's own
 * mouse or keyboard takes over at once, Escape twice ends everything, and so do the time and a lost line.
 */

import { createHash } from 'node:crypto'
import { isQuiet, leavesApp, readKeys } from './keys.js'
import { LIMITS } from './messages.js'
import { changedPart, cut, onlyAllowed, readPng, shrink, writePng } from './picture.js'

/** @typedef {import('./driver.js').Driver} Driver */
/** @typedef {import('./driver.js').Thing} Thing */
/** @typedef {import('./driver.js').View} View */
/** @typedef {import('./driver.js').Point} Point */
/** @typedef {import('./driver.js').Area} Area */
/** @typedef {import('./messages.js').Question} Question */
/** @typedef {import('./messages.js').Act} Act */
/** @typedef {import('./messages.js').Spot} Spot */
/** @typedef {{ result: 'done' | 'partly' | 'unclear' | 'nothing' | 'refused', note?: string }} Outcome */
/** @typedef {{ apps: readonly string[], until: number, isWithOwner: boolean, doing: string, at?: Area }} Shown what the owner sees of her while a session runs */
/** @typedef {{ app: string, title: string, state: string, things: Map<string, Thing>, windows?: View['windows'] }} Seen */
/**
 * @typedef {object} Session
 * @property {string} id
 * @property {readonly string[]} apps
 * @property {number} until
 * @property {boolean} isWithOwner
 * @property {AbortController} step ends what she is doing now
 * @property {ReturnType<typeof setTimeout>} timer
 * @property {() => void} stopHearing
 * @property {Map<string, string>} ids the short name of each thing, by the driver's key for it
 * @property {number} calmUntil until then a mouse that only moves takes nothing over
 * @property {string} doing
 * @property {Seen} [seen]
 * @property {{ all: import('./picture.js').Picture, area: Area, part: Area, state: string }} [shot] the last picture, and the part of it that she got
 */

const DOUBLE_ESCAPE_MS = 600
/** A mouse on a table trembles. Within half a second it has to go this far. */
const TREMBLE = 5
/** The owner's hand is still on the mouse when they press "Give back" or "Yes" on this computer. */
const CALM_MS = 1500
/** So long a step may take to show on the screen. An app may need longer to open. */
const SETTLE_MS = 1500
const TO_OPEN_MS = 15_000
const LOOK_AGAIN_MS = 120
/** The longer side of a picture. More than that a model doesn't see. */
const MOST_PIXELS = 1280
/** Letters that go out before she looks again whether they still go to the right place. */
const LETTERS = 40

const OVER = 'This session on the computer is over.'
const THEIRS = 'The owner has mouse and keyboard right now.'
const CHANGED = 'The screen has changed. Look again.'
const SECRET = 'A password or a code belongs there, and only the owner writes it.'

/** @param {string} note @returns {Outcome} */
const refused = note => ({ result: 'refused', note })
const words = (/** @type {unknown} */ error) => error instanceof Error ? error.message : String(error)
/** A clock or a percentage on the screen goes on by itself, and that changes nothing for a step. */
const calm = (text = '') => text.replace(/\b\d{1,2}(?::\d{2}){1,2}\b|\b\d{1,3} ?%/g, '#')
const isIn = (/** @type {Area | undefined} */ area, /** @type {Point} */ { x, y }) => area !== undefined && x >= area.x && y >= area.y && x < area.x + area.width && y < area.y + area.height
/** @param {number} ms @param {AbortSignal} signal */
const pause = (ms, signal) => within(new Promise((done) => { setTimeout(done, ms) }), signal)
/** Nobody waits for a driver that doesn't hear the signal. @template T @param {Promise<T>} work @param {AbortSignal} signal @returns {Promise<T>} */
function within(work, signal) {
  return new Promise((done, fail) => {
    const stop = () => { fail(signal.reason) }
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    work.then(done, fail).finally(() => { signal.removeEventListener('abort', stop) })
  })
}

/**
 * @param {object} parts
 * @param {Driver} parts.driver
 * @param {(event: { event: 'hands', session: string, to: 'her' | 'owner' } | { event: 'over', session: string, why: 'stopped' | 'ended' }) => void} parts.tell the server hears what happens here
 * @param {(shown: Shown | undefined) => void} [parts.show] for the frame around the screen. Without anything, no session runs.
 * @param {<T>(work: () => Promise<T>) => Promise<T>} [parts.unseen] takes the frame away while a picture is taken
 * @param {string} [parts.platform]
 * @param {() => number} [parts.now]
 */
export function openDesk({ driver, tell, show = () => undefined, unseen = work => work(), platform = process.platform, now = Date.now }) {
  /** @type {Session | undefined} */
  let session
  /** Goes up whenever something ends, so that a session that opens too late doesn't begin. */
  let turn = 0
  let [lastEscape, lastMove, moved] = [-Infinity, -Infinity, 0]

  // ── The owner's hands ──

  function showNow(/** @type {string} */ doing = '', /** @type {Area | undefined} */ at = undefined) {
    if (session === undefined) { show(undefined); return }
    session.doing = doing
    show({ apps: session.apps, until: session.until, isWithOwner: session.isWithOwner, doing, ...(at === undefined ? {} : { at }) })
  }
  const letGo = () => { void Promise.resolve().then(() => driver.letGo()).catch(() => undefined) }

  /** @param {'stopped' | 'ended'} why `stopped` when the owner wanted it here @param {boolean} [isKnown] the server knows it already */
  function end(why, isKnown = false) {
    turn += 1
    const over = session
    if (over === undefined) return
    session = undefined
    clearTimeout(over.timer)
    over.step.abort(new Error(OVER))
    over.stopHearing()
    letGo()
    showNow()
    if (!isKnown) tell({ event: 'over', session: over.id, why })
  }
  /** Mouse and keyboard are the owner's at once. @param {boolean} [isKnown] */
  function take(isKnown = false) {
    if (session === undefined || session.isWithOwner) return
    session.isWithOwner = true
    forget(session)
    session.step.abort(new Error(`${THEIRS} They took over during this step.`))
    letGo()
    showNow()
    if (!isKnown) tell({ event: 'hands', session: session.id, to: 'owner' })
  }
  /** Only the owner does this: here in the menu, or in one of Nyx's apps. @param {boolean} [isKnown] */
  function giveBack(isKnown = false) {
    if (session === undefined || !session.isWithOwner) return
    session.isWithOwner = false
    session.step = new AbortController()
    session.calmUntil = now() + CALM_MS
    moved = 0
    showNow()
    if (!isKnown) tell({ event: 'hands', session: session.id, to: 'her' })
  }
  /** What she saw before counts for nothing any more. @param {Session} mine */
  function forget(mine) { delete mine.seen; delete mine.shot }

  /** @param {Parameters<import('./driver.js').Ears['hand']>[0]} what */
  function hand(what) {
    const at = now()
    if (what.kind === 'key') {
      if (what.isEscape && at - lastEscape <= DOUBLE_ESCAPE_MS) { lastEscape = -Infinity; end('stopped'); return }
      lastEscape = what.isEscape ? at : -Infinity
    }
    if (what.kind === 'move') {
      if (session !== undefined && at < session.calmUntil) return
      if (at - lastMove > 500) moved = 0
      lastMove = at
      moved += Math.abs(what.by)
      if (moved < TREMBLE) return
    }
    take()
  }

  // ── A session ──

  /** @param {string} id @returns {Session} */
  function need(id) {
    if (session !== undefined && now() >= session.until) end('ended')
    if (session === undefined || session.id !== id) throw new Error(OVER)
    if (session.isWithOwner) throw new Error(THEIRS)
    return session
  }

  /** @param {{ session: string, apps: string[], forMs: number }} question @param {AbortSignal} signal */
  async function open({ session: id, apps, forMs }, signal) {
    end('ended')
    const mine = turn
    const missing = await within(driver.missing(), signal)
    if (missing !== '') throw new Error(missing)
    /** @type {Session | undefined} */
    let next
    const hearing = driver.listen({
      hand: (what) => { if (next !== undefined && session === next) hand(what) },
      // Without ears, nobody could take over. So she stops.
      deaf: () => { if (next !== undefined && session === next) end('ended'); else turn += 1 },
    })
    const stopHearing = await within(hearing, signal).catch((error) => { hearing.then(stop => stop(), () => undefined); throw error })
    if (mine !== turn) { stopHearing(); throw new Error('It was stopped before it was open.') }
    const lasts = Math.max(1, Math.min(forMs, LIMITS.sessionMs))
    const timer = setTimeout(() => { if (session === next) end('ended') }, lasts)
    timer.unref()
    next = { id, apps: [...apps], until: now() + lasts, isWithOwner: false, step: new AbortController(), timer, stopHearing, ids: new Map(), calmUntil: now() + CALM_MS, doing: '' }
    ;[session, moved, lastEscape] = [next, 0, -Infinity]
    showNow()
  }

  // ── What she sees ──

  /** @param {Session} mine @param {AbortSignal} signal @returns {Promise<Seen>} */
  async function read(mine, signal) {
    const { app, title, things: all, windows } = await within(driver.look(mine.apps, signal), signal)
    // Of an app that wasn't allowed nothing but its name leaves this function.
    const isAllowed = mine.apps.includes(app)
    /** @type {Map<string, Thing>} */
    const things = new Map()
    for (const { value, ...thing } of isAllowed ? all.slice(0, LIMITS.things) : []) {
      const id = mine.ids.get(thing.key) ?? `${/^[a-z]/i.exec(thing.kind)?.[0].toLowerCase() ?? 't'}${mine.ids.size + 1}`
      mine.ids.set(thing.key, id)
      things.set(id, { ...thing, name: thing.name.slice(0, LIMITS.nameLetters), ...(thing.takesSecret === true || value === undefined ? {} : { value: value.slice(0, LIMITS.valueLetters) }) })
    }
    const state = createHash('sha256').update(JSON.stringify([app, isAllowed ? calm(title) : '', [...things].map(([id, { kind, name, value, takesSecret }]) => [id, kind, calm(name), calm(value), takesSecret === true])])).digest('base64url').slice(0, 22)
    return { app, title: isAllowed ? title.slice(0, LIMITS.nameLetters) : '', state, things, ...(windows === undefined ? {} : { windows: windows.filter(({ isOverlay }) => isOverlay !== true) }) }
  }

  /** A picture of the allowed windows, and what stood there at that moment. @param {Session} mine @param {Seen} before @param {AbortSignal} signal */
  async function photograph(mine, before, signal) {
    const shoot = driver.shoot?.bind(driver)
    if (shoot === undefined) throw new Error('This computer gives no pictures of its screen. What stands there as text still works.')
    for (let seen = before, tries = 0; tries < 3; tries += 1) {
      const shot = await within(unseen(() => shoot(signal)), signal)
      const after = await read(mine, signal)
      // A message of another app may have come up in between. Then nobody knows what the picture shows.
      const isStill = after.app === seen.app && JSON.stringify(after.windows) === JSON.stringify(seen.windows)
      seen = after
      if (!mine.apps.includes(after.app)) return { seen }
      if (!isStill) continue
      // Many a field for a password can show its letters, so in a picture it is as black as a window of nobody.
      const secrets = [...after.things.values()].flatMap(({ takesSecret, area }) => takesSecret === true && area !== undefined ? [{ app: '', area }] : [])
      const cutOut = onlyAllowed('png' in shot ? readPng(shot.png) : shot, shot.area, [...secrets, ...(after.windows ?? [{ app: after.app, area: shot.area }])], mine.apps)
      if (cutOut === undefined) return { seen }
      return { seen, all: shrink(cutOut.picture, MOST_PIXELS), area: cutOut.area }
    }
    throw new Error('Too much moves on the screen for a picture. Try again, or go by the text.')
  }

  /** @param {{ session: string, picture: boolean, whole: boolean }} question @param {AbortSignal} outer */
  async function look({ session: id, picture, whole }, outer) {
    const mine = need(id)
    const signal = AbortSignal.any([outer, mine.step.signal])
    let seen = await read(mine, signal)
    /** @type {{ isPart: boolean, png: Buffer } | undefined} */
    let sent
    let isPictureSame = false
    if (picture && mine.apps.includes(seen.app)) {
      const taken = await photograph(mine, seen, signal)
      seen = taken.seen
      if (taken.all !== undefined) {
        const { all, area } = taken
        const { shot: last } = mine
        const everything = { x: 0, y: 0, width: all.width, height: all.height }
        const fits = !whole && last !== undefined && last.all.width === all.width && last.all.height === all.height && JSON.stringify(last.area) === JSON.stringify(area)
        const changed = fits ? changedPart(last.all, all) : everything
        const part = changed === undefined ? last?.part ?? everything : roomFor(changed, all)
        isPictureSame = changed === undefined
        if (!isPictureSame) sent = { isPart: part.width < all.width || part.height < all.height, png: writePng(cut(all, part)) }
        mine.shot = { all, area, part, state: seen.state }
      }
    }
    if (need(id) !== mine) throw new Error(OVER)
    mine.seen = seen
    const things = [...seen.things].map(([name, { kind, name: stands, value, takesSecret }]) => ({ id: name, kind, name: stands, ...(value === undefined ? {} : { value }), ...(takesSecret === true ? { takesSecret } : {}) }))
    return {
      ok: { screen: { state: seen.state, app: seen.app, title: seen.title, things }, ...(sent === undefined ? {} : { picture: { mimeType: 'image/png', ...(sent.isPart ? { isPart: true } : {}) } }), ...(isPictureSame ? { isPictureSame } : {}) },
      ...(sent === undefined ? {} : { picture: sent.png }),
    }
  }

  // ── What she does ──

  /** Whether something else than these apps lies there. @param {readonly string[]} apps @param {Seen} seen @param {Point} point */
  const isCovered = (apps, { windows = [] }, point) => { const top = windows.find(({ area }) => isIn(area, point)); return windows.length > 0 && (top === undefined || !apps.includes(top.app)) }

  /**
   * Where a step goes on the real screen, or why it can't.
   * @param {Session} mine @param {Seen} seen @param {Spot} spot @param {AbortSignal} signal
   * @returns {Promise<string | { thing?: Thing, point?: Point, at: Area | undefined }>}
   */
  async function place(mine, seen, spot, signal) {
    if ('thing' in spot) {
      const thing = seen.things.get(spot.thing)
      if (thing === undefined) return `There is no "${spot.thing}" on the screen any more. Look again.`
      const { area } = thing
      const middle = area === undefined ? undefined : { x: Math.floor(area.x + area.width / 2), y: Math.floor(area.y + area.height / 2) }
      // With something else over it, only the thing itself can still be told. Another app that was allowed is something else too.
      return { thing, at: area, ...(middle === undefined || isCovered([seen.app], seen, middle) ? {} : { point: middle }) }
    }
    const { shot } = mine
    if (shot === undefined || shot.state !== seen.state) return 'A point counts only in a picture of this very screen. Look with a picture first.'
    if (spot.x < 0 || spot.y < 0 || spot.x >= shot.part.width || spot.y >= shot.part.height) return 'This point lies outside of the last picture.'
    const { all, area } = shot
    const on = { x: shot.part.x + spot.x, y: shot.part.y + spot.y }
    const point = { x: Math.floor(area.x + (on.x + 0.5) * area.width / all.width), y: Math.floor(area.y + (on.y + 0.5) * area.height / all.height) }
    if (isCovered(mine.apps, seen, point)) return 'Something of another app lies there now.'
    const again = await photograph(mine, seen, signal)
    if (again.all === undefined || again.all.width !== all.width || again.all.height !== all.height || !looksSame(all, again.all, on)) return 'It looks different there now. Look again with a picture.'
    // What the point hits counts as well: the smallest thing around it.
    const [thing] = [...seen.things.values()].filter(item => isIn(item.area, point)).sort((a, b) => sizeOf(a.area) - sizeOf(b.area))
    return { point, at: { x: point.x, y: point.y, width: 1, height: 1 }, ...(thing === undefined ? {} : { thing }) }
  }

  /** @param {{ session: string, state: string, act: Act }} question @param {AbortSignal} outer @returns {Promise<Outcome>} */
  async function act({ session: id, state, act: step }, outer) {
    const mine = need(id)
    const signal = AbortSignal.any([outer, mine.step.signal])
    if (mine.seen?.state !== state) return refused(CHANGED)
    // One screen is good for one step.
    delete mine.seen
    const before = await read(mine, signal)
    if (before.state !== state) return refused(CHANGED)
    if (step.do === 'open' && !mine.apps.includes(step.app)) return refused(`The owner didn't allow ${step.app}.`)
    if (step.do !== 'open' && !mine.apps.includes(before.app)) return refused(`${before.app} is in front, and the owner didn't allow it.`)
    const at = 'at' in step && step.at !== undefined ? await place(mine, before, step.at, signal) : undefined
    if (typeof at === 'string') return refused(at)
    const to = step.do === 'drag' ? await place(mine, before, step.to, signal) : undefined
    if (typeof to === 'string') return refused(to)
    // The last moment to say no. From here on the driver has it.
    need(id)
    showNow(inWords(step, at?.thing), at?.at)
    let isBegun = false
    /** @param {import('./driver.js').Step} what */
    const run = async (what) => { signal.throwIfAborted(); need(id); await within(driver.act(what, signal), signal); isBegun = true }
    /** The keyboard was on such a field when she looked, such as a terminal that asks for a password. */
    const wasSecret = at === undefined && [...before.things.values()].some(({ hasKeyboard, takesSecret }) => hasKeyboard === true && takesSecret === true)
    /** Whatever is typed goes to the app that she saw, and never where a password belongs. */
    const mayType = async () => {
      const front = await within(driver.front(signal), signal)
      return front.app !== before.app ? `${mine.apps.includes(front.app) ? front.app : 'Another app'} came to the front.` : front.takesSecret || (wasSecret && !isBegun) ? SECRET : ''
    }
    try {
      switch (step.do) {
        case 'press':
          await run({ do: 'press', ...without(at), button: step.button, times: step.times })
          break
        case 'scroll':
          if (at?.at !== undefined && at.point === undefined) return refused('Something else lies over it, so nothing can be scrolled there.')
          await run({ do: 'scroll', ...without(at), by: step.by })
          break
        case 'drag': {
          if (at?.point === undefined || to?.point === undefined) return refused('Something else lies over it, so it can\'t be dragged.')
          if (to.thing?.takesSecret === true) return refused(SECRET)
          await run({ do: 'drag', from: at.point, to: to.point })
          break
        }
        case 'open':
          await run({ do: 'open', app: step.app })
          break
        case 'keys': {
          const presses = readKeys(step.keys)
          if (presses.some(press => leavesApp(press, platform))) return refused('These keys belong to the system and lead out of the apps that the owner allowed.')
          for (const press of presses) {
            const why = await mayType()
            if (why !== '' && !(why === SECRET && isQuiet(press))) return isBegun ? { result: 'partly', note: why } : refused(why)
            await run({ do: 'keys', ...press })
          }
          break
        }
        case 'type': {
          if (at?.thing?.takesSecret === true || (step.text.includes('\t') && [...before.things.values()].some(({ takesSecret }) => takesSecret === true))) return refused(SECRET)
          if (at !== undefined) await run(at.thing === undefined ? { do: 'press', ...without(at), button: 'left', times: 1 } : { do: 'focus', thing: at.thing, ...without(at) })
          isBegun = false
          const letters = [...step.text]
          for (let from = 0; from < letters.length; from += LETTERS) {
            const why = await mayType()
            if (why !== '') return isBegun ? { result: 'partly', note: `${why} ${from} of ${letters.length} letters are written.` } : refused(why)
            await run({ do: 'type', text: letters.slice(from, from + LETTERS).join('') })
          }
        }
      }
    } catch (error) {
      if (signal.aborted) throw signal.reason
      return isBegun ? { result: 'partly', note: words(error) } : refused(words(error))
    }
    const came = await outcome(mine, step, at?.thing?.key, before, signal)
    showNow()
    return came
  }

  /** Look what came of it, until something shows. @param {Session} mine @param {Act} step @param {string | undefined} key @param {Seen} before @param {AbortSignal} signal @returns {Promise<Outcome>} */
  async function outcome(mine, step, key, before, signal) {
    const until = now() + (step.do === 'open' ? TO_OPEN_MS : SETTLE_MS)
    for (;;) {
      await pause(LOOK_AGAIN_MS, signal)
      const after = await read(mine, signal)
      const isLast = now() >= until
      if (step.do === 'open') {
        if (after.app === step.app) return { result: 'done' }
        if (isLast) return { result: 'nothing', note: `${step.app} didn't come to the front.` }
      } else if (step.do === 'type') {
        const field = [...after.things.values()].find(thing => key === undefined ? thing.hasKeyboard === true : thing.key === key)
        const flat = (/** @type {string} */ text) => text.replace(/\s+/g, ' ').trim()
        if (field?.value !== undefined && flat(field.value).includes(flat(step.text).slice(0, LIMITS.valueLetters / 2))) return { result: 'done' }
        if (isLast) return after.state === before.state && field?.value !== undefined ? { result: 'nothing' } : { result: 'unclear' }
      } else {
        if (after.state !== before.state) return { result: 'done' }
        if (isLast) return { result: step.do === 'press' || step.do === 'drag' ? 'nothing' : 'unclear' }
      }
    }
  }

  // ── What the server asks ──

  /** One after the other, so that no step begins while another one still looks. */
  let line = Promise.resolve()
  /** @template T @param {() => Promise<T>} work @returns {Promise<T>} */
  function inLine(work) {
    const next = line.then(work)
    line = next.then(() => undefined, () => undefined)
    return next
  }

  /** @param {Question} question @param {AbortSignal} signal @returns {Promise<{ ok: object, picture?: Buffer }>} */
  async function answer(question, signal) {
    switch (question.do) {
      case 'developer': throw new Error('No project has been granted.')
      case 'apps': return { ok: { apps: await driver.apps() } }
      case 'open': await inLine(() => open(question, signal)); return { ok: {} }
      case 'look': return inLine(() => look(question, signal))
      case 'act': return { ok: await inLine(() => act(question, signal)) }
      case 'give':
        if (session?.id !== question.session) throw new Error(OVER)
        if (question.to === 'owner') take(true)
        else giveBack(true)
        return { ok: {} }
      default:
        if (session?.id === question.session) end('ended', true)
        return { ok: {} }
    }
  }

  return {
    answer,
    /** The line to the server is gone, or the screen is locked. */
    end: () => { end('ended') },
    /** The owner stops her, here at the computer. */
    stop: () => { end('stopped') },
    giveBack: () => { giveBack() },
    /** @returns {'none' | 'her' | 'owner'} who has the hands now */
    get hands() { return session === undefined ? 'none' : session.isWithOwner ? 'owner' : 'her' },
  }
}

const sizeOf = (/** @type {Area | undefined} */ area) => area === undefined ? Infinity : area.width * area.height
/** @param {{ thing?: Thing, point?: Point } | undefined} at */
const without = at => ({ ...(at?.thing === undefined ? {} : { thing: at.thing }), ...(at?.point === undefined ? {} : { point: at.point }) })

/** A little of what is around it, so that she knows where the part belongs. @param {Area} part @param {{ width: number, height: number }} all @returns {Area} */
function roomFor({ x, y, width, height }, all) {
  const [left, top] = [Math.max(0, x - 24), Math.max(0, y - 24)]
  const part = { x: left, y: top, width: Math.min(all.width, x + width + 24) - left, height: Math.min(all.height, y + height + 24) - top }
  return part.width * part.height > all.width * all.height * 0.7 ? { x: 0, y: 0, width: all.width, height: all.height } : part
}

/** Whether two pictures show the same around a point. A blinking line in a field may differ. @param {import('./picture.js').Picture} a @param {import('./picture.js').Picture} b @param {Point} point */
function looksSame(a, b, { x, y }) {
  const area = { x: Math.max(0, x - 24), y: Math.max(0, y - 24), width: 0, height: 0 }
  area.width = Math.min(a.width, x + 24) - area.x
  area.height = Math.min(a.height, y + 24) - area.y
  const [one, two] = [cut(a, area).pixels, cut(b, area).pixels]
  let different = 0
  for (let i = 0; i < one.length; i += 4) if (one.readUInt32BE(i) !== two.readUInt32BE(i)) different += 1
  return different <= one.length / 4 * 0.05
}

/** What the frame around the screen says. What she types isn't in it. @param {Act} step @param {Thing | undefined} thing */
function inWords(step, thing) {
  const name = thing === undefined || thing.name.trim() === '' ? '' : ` "${thing.name.trim().slice(0, 60)}"`
  switch (step.do) {
    case 'press': return `Pressing${name}`
    case 'type': return name === '' ? 'Typing' : `Typing into${name}`
    case 'keys': return `Pressing the keys ${step.keys}`
    case 'scroll': return 'Scrolling'
    case 'drag': return `Dragging${name}`
    default: return `Opening ${step.app}`
  }
}

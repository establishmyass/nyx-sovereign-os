/**
 * Her tool for a whole computer. The owner says yes to the machine, the apps and the time. Within that she works alone,
 * except for steps that send something, sign in or cost money, and for those where nobody can tell what they do.
 * @module @nyx-os/computer/tools
 */

import { stricter, type Effect } from '@nyx-os/browser'
import { defineTool, type NyxTool, type NyxToolCallContext } from '@nyx-os/kernel'
import type { ComputerAct, ScreenThing, Spot } from '@nyx-os/slots'
import type { ComputerGuard, SeenScreen } from './guard.ts'
import type { NyxComputerService } from './index.ts'
import { effectHere, isField, isQuietKey, saysNothing } from './words.ts'

type Args = Readonly<Record<string, unknown>>
const words = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
/** For a question to the owner: nothing in it may look like another line of it. */
const oneLine = (value: string, most = 300): string => { const line = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim(); return line.length > most ? `${line.slice(0, most)}…` : line }
const EFFECTS: Readonly<Record<string, Effect | undefined>> = { sends: 'messages', account: 'accounts', pays: 'money' }
const ACTS = ['press', 'type', 'keys', 'scroll', 'drag', 'open_app'] as const
const isAct = (op: string): boolean => (ACTS as readonly string[]).includes(op)
const MOST_MINUTES = 60
const minutesIn = (args: Args): number => Math.max(1, Math.min(MOST_MINUTES, Math.round(Number(args.minutes) || 15)))
const appsIn = (args: Args): readonly string[] => Array.isArray(args.apps) ? [...new Set(args.apps.map(String))] : []

function spotIn(value: unknown): Spot | undefined {
  const said = words(value)
  if (said === '') return undefined
  const [, x, y] = /^(\d{1,5}),\s*(\d{1,5})$/.exec(said) ?? []
  return x === undefined || y === undefined ? { thing: said } : { x: Number(x), y: Number(y) }
}

function actIn(args: Args): ComputerAct {
  const at = spotIn(args.target)
  const need = (): Spot => { if (at === undefined) throw new Error('Say in target where.'); return at }
  switch (args.op) {
    case 'press': return { do: 'press', at: need(), ...(args.button === 'right' ? { button: 'right' } : {}), ...(args.twice === true ? { times: 2 } : {}) }
    case 'type': return { do: 'type', text: String(args.text ?? ''), ...(at === undefined ? {} : { at }) }
    case 'keys': return { do: 'keys', keys: words(args.text) }
    case 'scroll': return { do: 'scroll', by: Number(args.amount) || 1, ...(at === undefined ? {} : { at }) }
    case 'drag': { const to = spotIn(args.to); if (to === undefined) throw new Error('Say in `to` where to.'); return { do: 'drag', at: need(), to } }
    default: return { do: 'open', app: words(args.app) }
  }
}

const show = ({ n, app, title, things }: SeenScreen, isAllowed: boolean): string => [
  `Screen ${n}, ${app}: ${isAllowed ? `"${title}"` : 'the owner didn\'t allow this app, so nothing of it is shown.'}`,
  ...things.map(({ id, kind, name, value, takesSecret }) => `[${id} ${kind} "${name}"]${takesSecret === true ? ' (only for the owner)' : value === undefined || value === '' ? '' : ` ${value}`}`),
].join('\n').slice(0, 20_000)

/** What a step does to others, going by what stands there and by what she says herself. */
interface Judged {
  readonly effect: Effect | undefined
  /** Nobody can tell. */
  readonly isBlind: boolean
}

export function createComputerTools(computer: NyxComputerService): NyxTool[] {
  // Pin the exact live session through the policy check. A stop while we wait
  // must never turn a refresh into a newly opened, unapproved session.
  const opening = new WeakMap<Args, { readonly revision: number, readonly prior: ComputerGuard | undefined }>()
  const sameScope = (guard: ComputerGuard, args: Args, sessionId: string): boolean => {
    const apps = appsIn(args)
    const scope = guard.about
    return scope.sessionId === sessionId && scope.target.id === words(args.computer)
      && scope.reason === words(args.reason) && scope.apps.length === apps.length && apps.every(app => scope.apps.includes(app))
  }
  const wrongTarget = (args: Args, { sessionId, toolTarget }: Pick<NyxToolCallContext, 'sessionId' | 'toolTarget'>): string | undefined => {
    if (toolTarget?.tool !== 'computer') return undefined
    const live = computer.peek(sessionId)
    if (toolTarget.pairedAt !== undefined && !computer.stillPaired(toolTarget.id, toolTarget.pairedAt)) return 'The computer pairing changed. Select it again.'
    const current = live?.about.target.id
    if ((words(args.op) === 'open' && words(args.computer) !== toolTarget.id) || (current !== undefined && current !== toolTarget.id)) {
      return 'Only the computer selected for this call is available.'
    }
    if (toolTarget.app !== undefined && words(args.op) !== 'list') {
      const apps = words(args.op) === 'open' ? appsIn(args) : live?.about.apps
      if ((apps && (apps.length !== 1 || apps[0] !== toolTarget.app)) ||
        (words(args.op) === 'open_app' && words(args.app) !== toolTarget.app)) return 'Only the selected app is available. Use op: list for its exact name.'
    }
    return undefined
  }
  const thingIn = (value: unknown, sessionId: string): ScreenThing | undefined => computer.peek(sessionId)?.thingAt(spotIn(value))
  const judge = (args: Args, sessionId: string): Judged => {
    const said = EFFECTS[words(args.effect)]
    const [op, thing] = [words(args.op), thingIn(args.target, sessionId)]
    const press = (at: ScreenThing | undefined): Judged => ({ effect: stricter(said, at === undefined ? undefined : effectHere(at.name)), isBlind: at === undefined || saysNothing(at.name) })
    switch (op) {
      case 'press': return press(thing)
      case 'type': {
        // Into a field, words are only words. Anywhere else, and at a point in a picture, writing begins with a press there.
        const into = thing !== undefined && isField(thing.kind) ? { effect: said, isBlind: false } : press(thing)
        // A new line in them is a press on Enter, and a tab leads on to something else.
        return { ...into, isBlind: into.isBlind || /\p{Cc}/u.test(String(args.text ?? '')) }
      }
      case 'keys': return { effect: said, isBlind: !isQuietKey(words(args.text)) }
      case 'drag': return { effect: stricter(press(thing).effect, press(thingIn(args.to, sessionId)).effect), isBlind: true }
      default: return { effect: said, isBlind: false }
    }
  }
  const screenFor = (sessionId: string, screen: SeenScreen): string => show(screen, computer.peek(sessionId)?.about.apps.includes(screen.app) === true)

  return [
    defineTool({
      name: 'computer',
      description: 'Use the apps on a computer that the owner connected, with mouse and keyboard. Only where nothing else reaches: a tool or the browser is faster and safer. Use `list` to find exact app names. `open` asks for a computer, apps and time. While open, use `look` to resume. Repeating the same open reuses its remaining time. Each answer shows the screen as text, with a number for the screen and an id at each thing, such as [b4 button "Save"]. The id is the `target`. A point such as "640,300" works too, after a `look` with `picture`. One step for each screen.',
      parameters: {
        op: { type: 'string', required: true, enum: ['list', 'open', 'look', ...ACTS, 'hand_over', 'close'], description: 'list: the computers and their apps. hand_over: the owner does something there, such as a password. close: when you are done.' },
        computer: { type: 'string', description: 'For open: its id.' },
        apps: { type: 'array', items: { type: 'string' }, description: 'For open: only the ones that you need.' },
        minutes: { type: 'integer', description: `For open: 15 without it, ${MOST_MINUTES} at most.` },
        reason: { type: 'string', description: 'For open: what you want to do there. For hand_over: what the owner should do.' },
        screen: { type: 'integer', description: 'For every step: the number of the screen that you saw last.' },
        target: { type: 'string', description: 'An id from the screen, or a point.' },
        to: { type: 'string', description: 'For drag: where to.' },
        text: { type: 'string', description: 'For type: what to write. For keys: such as Enter or Control+S.' },
        app: { type: 'string', description: 'For open_app.' },
        amount: { type: 'number', description: 'For scroll: screens, less than 0 for up.' },
        twice: { type: 'boolean' },
        button: { type: 'string', enum: ['left', 'right'] },
        picture: { type: 'boolean', description: 'For look: a picture too. After the first one it shows only what changed.' },
        whole: { type: 'boolean', description: 'For look with picture: all of it again.' },
        effect: { type: 'string', enum: ['none', 'sends', 'account', 'pays'], description: 'What this step does to others. Say it whenever it does something.' },
      },
      touches: ['outside-text', 'private-data'],
      isOneByOne: true,
      // Distinct identity even when two callers submit the same argument object.
      stepOf: args => words(args.op) === 'open' ? { name: 'computer', args: { ...args, apps: appsIn(args) } } : undefined,
      missing: async (args = {}, about) => {
        const none = (about === undefined ? undefined : wrongTarget(args, about)) ?? computer.missing()
        if (none !== undefined || about === undefined) return none
        if (words(args.op) === 'open') {
          try {
            const { revision } = computer
            const blocked = await computer.preflight(words(args.computer), appsIn(args), about.sessionId)
            if (blocked !== undefined) return blocked
            const current = computer.peek(about.sessionId)
            opening.set(args, { revision, prior: current && sameScope(current, args, about.sessionId) ? current : undefined })
            return undefined
          } catch (error) { return error instanceof Error ? error.message : String(error) }
        }
        if (!isAct(words(args.op))) return undefined
        const guard = computer.peek(about.sessionId)
        if (guard === undefined) return 'No computer is open in this chat. Begin with op: open.'
        // A step that can't work anyway is no question for the owner.
        try { return guard.whyNot(actIn(args), Number(args.screen)) } catch (error) { return error instanceof Error ? error.message : String(error) }
      },
      groupOf: (args, { sessionId }) => {
        const op = words(args.op)
        if (op === 'open') return opening.get(args)?.prior ? undefined : { group: 'devices', site: words(args.computer), isOnce: true }
        if (!isAct(op)) return undefined
        const guard = computer.peek(sessionId)
        // A yes for half an hour counts for the app that it was given in. Enter in a terminal is something else than Enter in a letter.
        const site = guard === undefined ? '' : `${guard.about.target.id}/${(guard.screen?.app ?? '').replace(/\s+/g, '_')}`
        const { effect, isBlind } = judge(args, sessionId)
        if (effect !== undefined) return { group: effect, site, isOnce: true }
        // Half an hour of trust counts where nothing much can happen. With "Pay" on the screen, a press somewhere may be on that.
        const isRisky = guard?.screen?.things.some(({ name }) => effectHere(name) !== undefined) === true
        return isBlind ? { group: 'devices', site, ...(isRisky ? { isOnce: true } : {}) } : undefined
      },
      // What she writes there leaves this server, also one sign at a time.
      handsTo: (args, { sessionId }) => args.op === 'type' || (args.op === 'keys' && !isQuietKey(words(args.text))) ? { site: computer.peek(sessionId)?.about.target.id ?? 'computer', text: String(args.text ?? '') } : undefined,
      needsYes: args => words(args.op) === 'open' && !opening.get(args)?.prior ? `Nyx wants to use ${oneLine(appsIn(args).join(', '))} on ${oneLine(computer.nameOf(words(args.computer)), 80)}.` : undefined,
      describe: (args, about) => {
        const op = words(args.op)
        const sessionId = about?.sessionId ?? ''
        if (op === 'open') return `On: ${oneLine(computer.nameOf(words(args.computer)), 80)}\nApps: ${oneLine(appsIn(args).join(', '))}\nFor: ${minutesIn(args)} minutes\nTo do: ${oneLine(words(args.reason)) || 'No reason given.'}`
        if (!isAct(op)) return undefined
        const guard = computer.peek(sessionId)
        const at = (value: unknown): string => { const name = oneLine(thingIn(value, sessionId)?.name ?? '', 100); return name === '' ? `at ${oneLine(words(value), 40)}` : `"${name}"` }
        const place = words(args.target) === '' ? '' : ` ${at(args.target)}`
        const press = args.button === 'right' ? 'Press with the right button' : args.twice === true ? 'Press twice' : 'Press'
        const what: Readonly<Record<string, () => string>> = {
          press: () => `${press}${place}`,
          // At a point it begins with a press, so the question says that first.
          type: () => `${place.startsWith(' at ') ? `Press${place} and type` : `Type${place === '' ? '' : ` into${place}`}`}: ${oneLine(String(args.text ?? ''), 2000)}`,
          keys: () => `Press the keys ${oneLine(words(args.text), 100)}`,
          drag: () => `Drag${place} to ${at(args.to)}`,
          scroll: () => 'Scroll',
          open_app: () => `Open ${oneLine(words(args.app), 80)}`,
        }
        return `${what[op]?.() ?? op}\nIn: ${oneLine(guard?.screen?.app ?? 'an app', 80)}, on ${guard?.about.target.name ?? 'a computer'}`
      },
      execute: async (args, ctx) => {
        // Check again after approval in case the session or arguments changed while waiting.
        const blocked = wrongTarget(args, ctx)
        if (blocked !== undefined) throw new Error(blocked)
        const { sessionId, signal, toolTarget } = ctx
        const op = words(args.op)
        if (op === 'list') {
          const selected = toolTarget?.tool === 'computer' ? toolTarget : undefined
          const targets = await computer.targets(selected?.id)
          const changed = wrongTarget(args, ctx)
          if (changed !== undefined) throw new Error(changed)
          if (selected?.app === undefined) return { computers: targets }
          return { computers: targets.map(pc => ({ ...pc, apps: pc.apps.filter(app => app === selected.app) })) }
        }
        if (op === 'close') { await computer.close(sessionId); return { closed: true } }
        if (op === 'open') {
          const request = opening.get(args)
          const prior = request?.prior
          opening.delete(args)
          if (request?.revision !== computer.revision || (prior && (computer.peek(sessionId) !== prior || !sameScope(prior, args, sessionId)))) throw new Error('The computer session changed. List the computer again.')
          const guard = prior ?? await computer.begin(words(args.computer), appsIn(args), minutesIn(args), sessionId, words(args.reason), toolTarget?.pairedAt)
          const opened = { ...(prior ? { resumed: true } : {}), until: new Date(guard.about.until).toISOString() }
          const first = await guard.look(false, signal)
          // A person picked this app in the client and approved opening it.
          // Bring it forward without requiring a second model call. Never do so
          // on a retry, on an inferred app, or after a change of hands.
          if (!prior && toolTarget?.app && first.app !== toolTarget.app) {
            const changed = wrongTarget(args, ctx)
            if (changed !== undefined) throw new Error(changed)
            const { result, note, screen } = await guard.act({ do: 'open', app: toolTarget.app }, first.n, signal)
            return { ...opened, result, note, screen: screenFor(sessionId, screen) }
          }
          return { ...opened, screen: screenFor(sessionId, first) }
        }
        const guard = computer.of(sessionId)
        if (op === 'hand_over') {
          if (!await computer.handOver(sessionId, words(args.reason), signal)) return { ownerIsDone: false, note: 'They still have mouse and keyboard. Do something else, and ask again with op: hand_over when it matters.' }
          return { ownerIsDone: true, screen: screenFor(sessionId, await guard.look(false, signal)) }
        }
        if (op === 'look') {
          const screen = await guard.look(args.picture === true, signal, args.whole === true)
          const about = screen.isPictureSame === true ? { picture: 'Nothing changed since the last picture.' } : screen.picture?.isPart === true ? { picture: 'Only the part that changed. Points count from the top left of this new picture.' } : {}
          return screen.picture === undefined ? { screen: screenFor(sessionId, screen), ...about } : { screen: screenFor(sessionId, screen), ...about, __nyxAttachments: [{ kind: 'image', mimeType: screen.picture.mimeType, dataBase64: screen.picture.bytes.toString('base64') }] }
        }
        const { result, note, screen } = await guard.act(actIn(args), Number(args.screen), signal)
        return { result, ...(note === '' ? {} : { note }), screen: screenFor(sessionId, screen) }
      },
    }),
  ]
}

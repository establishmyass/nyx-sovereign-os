/**
 * The one tool for her browser. What each step does to others decides whether the owner is asked.
 * @module @nyx-os/browser/tool
 */

import { defineTool, helperOfChat, type NyxTool, type NyxToolCallContext } from '@nyx-os/kernel'
import { addressIn, type HerBrowser, type Step, type StepEffect, type Target, type View } from './browser.ts'
import { stricter, type Effect } from './effects.ts'
import { isPasting } from './keys.ts'

export interface BrowserToolHooks {
  readonly browserFor?: (id: string) => HerBrowser
  readonly bindProxy?: (id: string, via: string, call: NyxToolCallContext) => Promise<string>
  readonly wasOwnersSite?: (host: string, path: string) => boolean
  /** Ask the owner to do something on the page themselves. Ends when they are done, or say no. */
  readonly handOver: (request: { readonly url: string, readonly reason: string } & Pick<NyxToolCallContext, 'sessionId' | 'runId' | 'callId' | 'durable' | 'signal'>) => Promise<boolean>
}

const OPS = ['open', 'look', 'read', 'click', 'type', 'key', 'scroll', 'choose', 'hover', 'drag', 'upload', 'tabs', 'back', 'forward', 'reload', 'wait', 'answer', 'sign_in', 'new_login', 'fill_card', 'fill_profile', 'hand_over', 'network'] as const
const EFFECTS: Readonly<Record<string, Effect | undefined>> = { sends: 'messages', account: 'accounts', pays: 'money' }

type Args = Readonly<Record<string, unknown>>
const text = (value: unknown): string => typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
const siteOnly = (host: string): string => host.replace(/:\d+$/, '')
/** A number on the page, or a point. */
function target(args: Args, name = 'target'): Target | undefined {
  const value = args[name]
  if (typeof value === 'number') return value
  const words = text(value).trim()
  if (/^\[?\d+\]?$/.test(words)) return Number(words.replace(/\D/g, ''))
  const point = /^(\d+(?:\.\d+)?)\s*[,; ]\s*(\d+(?:\.\d+)?)$/.exec(words)
  return point === null ? undefined : { x: Number(point[1]), y: Number(point[2]) }
}
function needed(args: Args, name = 'target'): Target {
  const found = target(args, name)
  if (found === undefined) throw new Error(`Say in \`${name}\` where: a number from the page, or a point such as "640,300".`)
  return found
}

type Caller = Pick<NyxToolCallContext, 'sessionId' | 'helperId'>
const botOf = (about?: Caller): string => about?.helperId ?? helperOfChat(about?.sessionId ?? '') ?? ''

/** The model never supplies a profile ID. Resolve the same server identity for the preview, execution and audit. */
export function createBrowserTool(browser: HerBrowser, hooks: BrowserToolHooks): NyxTool {
  const primary = toolFor(browser, hooks)
  const lookup = hooks.browserFor
  if (lookup === undefined) return primary
  const tools = new WeakMap<HerBrowser, NyxTool>()
  const pick = (about?: Caller): NyxTool => {
    const id = botOf(about)
    if (!id) return primary
    const profile = lookup(id)
    let tool = tools.get(profile)
    if (!tool) { tool = toolFor(profile, hooks); tools.set(profile, tool) }
    return tool
  }
  return {
    ...primary,
    missing: async (args, about) => {
      try { return await pick(about).missing?.(args, about) }
      catch { return 'The requested browser profile is unavailable.' }
    },
    worksWith: about => pick(about).worksWith?.(about),
    groupOf: (args, about) => pick(about).groupOf?.(args, about),
    handsTo: (args, about) => pick(about).handsTo?.(args, about),
    readsPrivate: about => pick(about).readsPrivate?.(about),
    needsYes: (args, about) => pick(about).needsYes?.(args, about),
    describe: (args, about) => pick(about).describe?.(args, about),
    execute: (args, ctx) => pick(ctx).execute(args, ctx),
  }
}

function toolFor(browser: HerBrowser, hooks: BrowserToolHooks): NyxTool {
  /** The page that the owner was asked about, before a login goes to one that it wasn't saved for. */
  const askedAbout = new Map<string, string>()
  const stepOf = (args: Args): Step => {
    const op = text(args.op)
    return { op, target: target(args), to: target(args, 'to'), text: op === 'key' ? text(args.text) || 'Enter' : op === 'new_login' ? text(args.login) : text(args.text), isEnter: args.enter === true, isYes: args.yes === true }
  }
  /** What this step does to others, going by the page and by what she says herself. The one that weighs more counts. */
  const effectOf = (args: Args, sessionId: string): StepEffect => {
    const seen = browser.effectOfStep(sessionId, stepOf(args))
    if (args.op === 'fill_card') {
      const { card } = browser.cardFor(sessionId, text(args.card) || undefined)
      return { ...seen, effect: card !== undefined ? 'money' : undefined }
    }
    if (args.op === 'fill_profile') return { ...seen, effect: undefined }
    // Without a saved login there is nothing to say yes to, and she only hears that there is none. A password for a new
    // account does nothing before the button that opens it, whatever she says. Where there is an account already, it may.
    const isLogin = args.op === 'sign_in' || args.op === 'new_login'
    const byKind: Effect | undefined = (args.op === 'sign_in' && browser.loginFor(sessionId, text(args.login) || undefined).login !== undefined) || (args.op === 'new_login' && browser.hasLogin(sessionId)) ? 'accounts' : undefined
    if (isLogin) return { ...seen, effect: byKind }
    // Only she says what it does, and nothing on the page tells what it is. No yes to another step covers that.
    const isGuess = seen.effect === undefined && seen.name === '' && EFFECTS[text(args.effect)] !== undefined
    return { ...seen, effect: stricter(stricter(seen.effect, EFFECTS[text(args.effect)]), byKind), ...(isGuess ? { isUnclear: true } : {}) }
  }
  /** What was found out about the step that is just being asked about. The page may change until the owner answers. */
  const judged = new Map<string, { readonly args: string, readonly effect: StepEffect }>()

  return defineTool({
    name: 'browser',
    description: [
      'Use this Bot’s browser for sign-ins, forms and web apps. Search and web_fetch use separate routes and sessions.',
      'Start with `open`. Target a number like [4 button "Search"], or `look` with `picture` and use a point like "640,300".',
      'Use `sign_in` for saved logins, `new_login` for a new account, `fill_profile` for saved contact/shipping addresses, and `fill_card` for saved payment cards (blind-filled directly into HTTPS forms & payment iframes). Never request passwords or card numbers in chat.',
      'Short loading screens and redirects are followed automatically. Continue when ready. For an uncertain result, `wait` or `look` without resubmitting. Use `hand_over` only for a required personal step like an interactive human check or a code only the owner has.',
    ].join(' '),
    parameters: {
      op: { type: 'string', required: true, enum: OPS, description: 'open: an address. look: the screen. read: the whole page as text. click, hover: a target. type: text into a target. key: a key such as Enter, Escape or Control+A. scroll: down or up. choose: from a list. drag: from target to `to`. upload: files of your workspace. What you download lands there in the folder downloads. tabs: list, go to or close. answer: a question that the page asks. wait: for seconds or for a text. fill_profile: autofill saved contact/address fields on an HTTPS page. fill_card: blind-fill a saved payment card on an HTTPS checkout page or payment iframe without submitting. network: configure this Bot’s browser proxy by saved name or obtain the owner setup link.' },
      url: { type: 'string', description: 'For open.' },
      target: { type: 'string', description: 'A number from the page, or a point such as "640,300".' },
      to: { type: 'string', description: 'For drag: where to.' },
      text: { type: 'string', description: 'For type: what to write. For key: the key, for the target or for what has the cursor. For wait: what should appear. For answer: what to write there. For choose: the choice.' },
      enter: { type: 'boolean', description: 'For type: press Enter afterwards.' },
      add: { type: 'boolean', description: 'For type: keep what stands in the field.' },
      amount: { type: 'number', description: 'For scroll: screens, such as 1 or -0.5 for up. For click: 2 for a double click. For wait: seconds. For key: how often. For read: from which character on.' },
      button: { type: 'string', enum: ['left', 'right'] },
      hold: { type: 'string', description: 'For click: keys held down, such as Control or Shift.' },
      newTab: { type: 'boolean', description: 'For open.' },
      picture: { type: 'boolean', description: 'For look: a picture too.' },
      paths: { type: 'array', items: { type: 'string' }, description: 'For upload.' },
      tab: { type: 'integer', description: 'For tabs: go to this one.' },
      close: { type: 'boolean', description: 'For tabs: close it instead.' },
      yes: { type: 'boolean', description: 'For answer.' },
      login: { type: 'string', description: 'For sign_in: which saved login, when a site has several. For new_login: the user name or mail address.' },
      card: { type: 'string', description: 'For fill_card: card id, label, or last 4 digits (optional if one card is saved).' },
      profile: { type: 'string', description: 'For fill_profile: profile id or label such as "Personal" or "Company" (optional if one profile is saved).' },
      proxy: { type: 'string', description: 'For network only: a saved proxy name for this Bot. Omit to get a secure setup link. Never request or include credentials in chat.' },
      reason: { type: 'string', description: 'For hand_over: what the owner should do there, in one sentence.' },
      effect: { type: 'string', enum: ['none', 'sends', 'account', 'pays'], description: 'What this step does to others: sends or posts something or changes a booking, opens or changes an account, or costs money. Say it whenever it does.' },
    },
    missing: args => args?.op === 'network' ? undefined : browser.missing(),
    worksWith: () => {
      const parts: string[] = []
      const sites = [...new Set(browser.logins.list().map(login => login.site))]
      parts.push(sites.length === 0
        ? 'no saved login yet. The owner adds one in the app under Settings, Website sign-ins'
        : `saved logins for ${sites.slice(0, 12).join(', ')}${sites.length > 12 ? ` and ${sites.length - 12} more` : ''}`)
      const cards = browser.personalVault?.listCards() ?? []
      if (cards.length > 0) {
        parts.push(`saved cards: ${cards.slice(0, 6).map(c => `${c.label} (${c.brand} •••• ${c.last4})`).join(', ')}`)
      }
      const profiles = browser.personalVault?.listProfiles() ?? []
      if (profiles.length > 0) {
        parts.push(`saved profiles: ${profiles.slice(0, 6).map(p => p.fullName ? `${p.label} (${p.fullName})` : p.label).join(', ')}`)
      }
      return parts.join('; ')
    },
    // A step belongs to the page that the one before it left behind.
    isOneByOne: true,
    // What stands behind a "#" stays in the browser, but the page there can read it.
    opens: args => args.op === 'open' ? [(addressIn(text(args.url))?.href ?? '').replace(/^([^#?]*)(\?[^#]*)?#/, (_, page: string, query?: string) => `${page}${query === undefined ? '?' : `${query}&`}`)] : [],
    handsTo: (args, { sessionId }) => browser.handsTo(sessionId, stepOf(args)),
    readsPrivate: ({ sessionId }) => browser.isOwnersPage(sessionId) ? { site: siteOnly(browser.siteFor(sessionId)), mayTake: browser.hasOwnersLogin(sessionId) } : undefined,
    wasPrivate: (output) => {
      const page = URL.parse(/^(?:Tab \d+ of \d+: )?"[^\n]*" (https?:\/\/\S+)$/m.exec(output)?.[1] ?? '')
      return page !== null && (hooks.wasOwnersSite?.(page.hostname, page.pathname) ?? browser.logins.isUsedByOwner(page.hostname, page.pathname)) ? page.hostname : undefined
    },
    groupOf: (args, { sessionId }) => {
      const found = effectOf(args, sessionId)
      judged.set(sessionId, { args: JSON.stringify(args), effect: found })
      const { effect, host } = found
      if (effect === undefined) return undefined
      // Whoever saves a login for a site has named that site.
      const { login, isKnownPage } = browser.loginFor(sessionId, text(args.login) || undefined)
      const isNamed = args.op === 'sign_in' && isKnownPage && login?.isHers !== true
      // A yes to a message is none to the files that go along later, and "Confirm" can be anything.
      return { group: effect, site: isNamed ? '' : siteOnly(host), ...(args.op === 'upload' || found.isUnclear === true ? { isOnce: true } : {}) }
    },
    describe: (args, about) => {
      const { effect, name, host, total } = effectOf(args, about?.sessionId ?? '')
      const op = text(args.op)
      if (op === 'open') return `Open ${text(args.url)}`
      if (op === 'sign_in') { const { login } = browser.loginFor(about?.sessionId ?? '', text(args.login) || undefined); return `Sign in at ${host}${login === undefined ? '' : ` as ${login.user || login.site}`}, with the login that ${login?.isHers === true ? 'Nyx created there' : 'you saved'}` }
      if (op === 'new_login') return `Make a password for a new account at ${host}, as ${text(args.login)}`
      if (op === 'fill_card') { const { card } = browser.cardFor(about?.sessionId ?? '', text(args.card) || undefined); return `Fill saved card${card === undefined ? '' : ` ${card.label} (${card.brand} •••• ${card.last4})`} on ${host}` }
      if (op === 'fill_profile') { const { profile } = browser.profileFor(about?.sessionId ?? '', text(args.profile) || undefined); return `Fill contact profile${profile === undefined ? '' : ` ${profile.label}`} on ${host}` }
      if (op === 'upload') { const files = Array.isArray(args.paths) ? args.paths.map(String).join(', ') : ''; return name === '' || name.startsWith('file field') ? `Hand over to ${host}: ${files}` : `Hand over to ${host}, after a press on ${name}: ${files}` }
      if (op === 'key' && isPasting(text(args.text))) return `Paste into the page of ${host} the clipboard contents`
      if (op === 'type') return `Type at ${host}: ${text(args.text)}${args.enter === true ? `\nThen press ${name || 'Enter'}` : ''}`
      if (effect === undefined && name === '') return undefined
      if (op === 'answer') return `Answer ${args.yes === true ? 'yes' : 'no'} to what the page asks on ${host}`
      if (op === 'choose') return `Choose "${text(args.text)}" on ${host}`
      return `${op === 'drag' ? 'Drag' : 'Press'} ${name || (op === 'key' ? text(args.text) || 'Enter' : `at ${text(args.target)}`)} on ${host}${effect === 'money' && total !== undefined ? `\nThe page says: ${total}` : ''}`
    },
    needsYes: (args, about) => {
      const known = judged.get(about?.sessionId ?? '')
      if (known?.effect.givesAccess === true && known.args === JSON.stringify(args)) return `This page at ${known.effect.host} gives an app or a device access to an account. Say yes only when you wanted that yourself, and know who gets it.`
      if (args.op !== 'sign_in') return undefined
      // A no, or a question about another page, is no yes for this one.
      askedAbout.delete(about?.sessionId ?? '')
      const { host, login, isKnownPage } = browser.loginFor(about?.sessionId ?? '', text(args.login) || undefined)
      if (login === undefined || isKnownPage) return undefined
      askedAbout.set(about?.sessionId ?? '', `${login.id} ${host}`)
      return `The login is saved for ${login.origin ?? login.site}, and this page is ${host}. Say yes only when both belong together, because the password goes to this page. Nyx may use it here in the future.`
    },
    execute: async (args, ctx) => {
      ctx.signal?.throwIfAborted()
      const me = ctx.sessionId
      const op = text(args.op)
      if (op === 'network') {
        const bot = botOf(ctx)
        const via = text(args.proxy)
        if (!via) return `Use [Set up this browser proxy](/settings?page=way-out&bot=${encodeURIComponent(bot)}) to enter credentials privately. Share this link with the owner. Do not request credentials in chat.`
        if (!hooks.bindProxy || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(via) || /^(?:stop|direct)$/.test(via)) throw new Error('Use a saved proxy name only.')
        return hooks.bindProxy(bot, via, ctx)
      }
      const amount = Number(args.amount)
      const has = Number.isFinite(amount) && args.amount !== undefined
      const known = judged.get(me)
      judged.delete(me)
      const asked = known?.args === JSON.stringify(args) ? known.effect : undefined
      const run = async (): Promise<View> => {
        switch (op) {
          case 'open': return browser.open(me, text(args.url), args.newTab === true)
          case 'look': return browser.look(me, args.picture === true)
          case 'read': return browser.readAll(me, has ? amount : 0)
          case 'click': return browser.click(me, needed(args), { button: args.button === 'right' ? 'right' : 'left', count: amount === 2 ? 2 : amount === 3 ? 3 : 1, held: text(args.hold).split('+').filter(Boolean) }, asked)
          case 'hover': return browser.hover(me, needed(args))
          case 'drag': return browser.drag(me, needed(args), needed(args, 'to'), asked)
          case 'type': { const into = target(args); return browser.type(me, text(args.text), { ...(into === undefined ? {} : { into }), isAdded: args.add === true, withEnter: args.enter === true }, asked) }
          case 'key': { const at = target(args); if (typeof at === 'object') throw new Error('Name what the key is for by its number, or press it first.'); return browser.key(me, text(args.text) || 'Enter', has ? amount : 1, at, asked) }
          case 'scroll': { const at = target(args); return browser.scroll(me, has ? amount : 1, at) }
          case 'choose': { const at = needed(args); if (typeof at !== 'number') throw new Error('Name the list by its number.'); return browser.choose(me, at, [text(args.text)], asked) }
          case 'upload': { const at = target(args); return browser.upload(me, Array.isArray(args.paths) ? args.paths.map(String) : [], typeof at === 'number' ? at : undefined, asked) }
          case 'tabs': return browser.tab(me, args.close === true ? 'close' : args.tab === undefined ? 'list' : 'go', Number(args.tab ?? 0))
          case 'back': case 'forward': case 'reload': return browser.go(me, op)
          case 'wait': return browser.wait(me, has ? amount : args.text === undefined ? 3 : 15, args.text === undefined ? undefined : text(args.text), ctx.signal)
          case 'answer': return browser.answer(me, args.yes === true, args.text === undefined ? undefined : text(args.text), asked)
          case 'sign_in': {
            const id = text(args.login) || undefined
            const { login, isKnownPage, host } = browser.loginFor(me, id)
            if (login !== undefined && !isKnownPage) {
              if (askedAbout.get(me) !== `${login.id} ${host}`) throw new Error('The page changed after the owner was asked. Look where you are.')
              askedAbout.delete(me)
              browser.logins.allowAt(login.id, host)
            }
            return browser.signIn(me, login?.id, asked)
          }
          case 'new_login': return browser.newLogin(me, text(args.login).trim(), asked)
          case 'fill_card': return browser.fillCard(me, text(args.card) || undefined, asked)
          case 'fill_profile': return browser.fillProfile(me, text(args.profile) || undefined, asked)
          case 'hand_over': {
            const isDone = await browser.inOwnersHands(me, async () => {
              ctx.signal?.throwIfAborted()
              return hooks.handOver({ ...ctx, url: browser.shownAddress(browser.addressFor(me)), reason: text(args.reason) || 'The page needs you.' })
            }, 'if-current')
            ctx.signal?.throwIfAborted()
            const view = await browser.follow(await browser.look(me, false), ctx.signal)
            if (isDone === undefined) return { ...view, text: `The page was changing. No handoff was sent. Check the current state.\n${view.text}` }
            return { ...view, text: `${isDone ? 'The owner did it and gave the page back.' : 'The owner didn\'t do it, or nobody answered in time.'}\n${view.text}` }
          }
          default: throw new Error(`The browser has no step "${op}". It knows: ${OPS.join(', ')}.`)
        }
      }
      const view = await run()
      const { text: said, picture } = op === 'wait' ? view : await browser.follow(view, ctx.signal)
      return picture === undefined ? said : { page: said, __nyxAttachments: [{ kind: 'image', ...picture, label: 'What the browser shows' }] }
    },
  })
}

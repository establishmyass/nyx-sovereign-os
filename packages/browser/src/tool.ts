/**
 * The one tool for her browser. What each step does to others decides whether the owner is asked.
 * @module @nyx-os/browser/tool
 */

import { defineTool, type NyxTool } from '@nyx-os/kernel'
import type { HerBrowser, Target, View } from './browser.ts'
import { stricter, type Effect } from './effects.ts'

export interface BrowserToolHooks {
  /** Ask the owner to do something on the page themselves. Ends when they are done, or say no. */
  readonly handOver: (request: { readonly url: string, readonly reason: string, readonly sessionId: string, readonly signal?: AbortSignal | undefined }) => Promise<boolean>
}

const OPS = ['open', 'look', 'read', 'click', 'type', 'key', 'scroll', 'choose', 'hover', 'drag', 'upload', 'tabs', 'back', 'forward', 'reload', 'wait', 'answer', 'sign_in', 'new_login', 'hand_over'] as const
/** Steps that change nothing for anybody. */
export const LOOKING_OPS: ReadonlySet<string> = new Set(['look', 'read', 'scroll', 'hover', 'tabs', 'back', 'forward', 'reload', 'wait'])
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

export function createBrowserTool(browser: HerBrowser, hooks: BrowserToolHooks): NyxTool {
  /** The page that the owner was asked about, before a login goes to one that it wasn't saved for. */
  const askedAbout = new Map<string, string>()
  /** What this step does to others, going by the page and by what she says herself. The one that weighs more counts. */
  const effectOf = (args: Args, sessionId: string): { readonly effect: Effect | undefined, readonly name: string, readonly host: string } => {
    const op = text(args.op)
    const said = EFFECTS[text(args.effect)]
    const at = target(args)
    const seen = op === 'click' ? browser.effectOfPress(sessionId, at)
      : op === 'type' && args.enter === true ? browser.effectOfEnter(sessionId, at)
      : op === 'key' ? browser.effectOfKey(sessionId, text(args.text), at)
      // Without a field, what is typed goes to where the keyboard is, and a space there may press a button.
      : op === 'type' && at === undefined && /\s/.test(text(args.text)) ? browser.effectOfKey(sessionId, 'Space', undefined)
      : op === 'answer' && args.yes === true ? browser.effectOfYes(sessionId)
        : { effect: undefined, name: '', host: browser.siteFor(sessionId) }
    const byKind: Effect | undefined = op === 'sign_in' || op === 'new_login' ? 'accounts' : op === 'upload' ? 'messages' : undefined
    return { ...seen, effect: stricter(stricter(seen.effect, said), byKind) }
  }

  return defineTool({
    name: 'browser',
    description: [
      'Your own browser, with mouse and keyboard: for forms, sign-ins, new accounts, shops, maps and web apps. To only read a page, web_fetch is faster.',
      'Start with `open`. Each answer shows the screen as text, with a number at each thing that you can press or fill, such as [4 button "Search"]. Take the newest number as `target`. Where the text isn\'t enough, `look` with `picture` and press at a point such as "640,300".',
      '`sign_in` fills in a saved login, and `new_login` makes a password for a new account, which you open only where the owner wants one. You never see passwords, and never ask for them. For a check for humans, a payment or a code that only the owner has, `hand_over` gives them the page on their phone.',
    ].join(' '),
    parameters: {
      op: { type: 'string', required: true, enum: OPS, description: 'open: an address. look: the screen. read: the whole page as text. click, hover: a target. type: text into a target. key: a key such as Enter, Escape or Control+A. scroll: down or up. choose: from a list. drag: from target to `to`. upload: files of your workspace. What you download lands there in the folder downloads. tabs: list, go to or close. answer: a question that the page asks. wait: for seconds or for a text.' },
      url: { type: 'string', description: 'For open.' },
      target: { type: 'string', description: 'A number from the page, or a point such as "640,300".' },
      to: { type: 'string', description: 'For drag: where to.' },
      text: { type: 'string', description: 'For type: what to write. For key: the key. For wait: what should appear. For answer: what to write there. For choose: the choice.' },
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
      reason: { type: 'string', description: 'For hand_over: what the owner should do there, in one sentence.' },
      effect: { type: 'string', enum: ['none', 'sends', 'account', 'pays'], description: 'What this step does to others: sends or posts something, opens or changes an account, or costs money. Say it whenever it does.' },
    },
    missing: () => browser.missing(),
    worksWith: () => {
      const sites = [...new Set(browser.logins.list().map(login => login.site))]
      return sites.length === 0 ? 'no saved login yet. The owner adds one in the app under Settings, Website sign-ins' : `saved logins for ${sites.slice(0, 12).join(', ')}${sites.length > 12 ? ` and ${sites.length - 12} more` : ''}`
    },
    handsTo: (args, { sessionId }) => {
      const op = text(args.op)
      if (op === 'upload') return { site: siteOnly(browser.siteOfTarget(sessionId, target(args))), text: undefined }
      return op === 'type' || op === 'answer' || op === 'choose' ? { site: siteOnly(browser.siteOfTarget(sessionId, target(args))), text: text(args.text) } : undefined
    },
    readsPrivate: ({ sessionId }) => browser.isOwnersPage(sessionId) ? siteOnly(browser.siteFor(sessionId)) : undefined,
    groupOf: (args, { sessionId }) => {
      const { effect, host } = effectOf(args, sessionId)
      if (effect === undefined) return undefined
      // Whoever saves a login for a site has named that site.
      const isNamed = args.op === 'sign_in' && browser.loginFor(sessionId, text(args.login) || undefined).isKnownPage
      return { group: effect, site: isNamed ? '' : siteOnly(host) }
    },
    describe: (args, about) => {
      const { effect, name, host } = effectOf(args, about?.sessionId ?? '')
      const op = text(args.op)
      if (op === 'open') return `Open ${text(args.url)}`
      if (op === 'sign_in') { const { login } = browser.loginFor(about?.sessionId ?? '', text(args.login) || undefined); return `Sign in at ${host}${login === undefined ? '' : ` as ${login.user || login.site}`}, with the login that you saved` }
      if (op === 'new_login') return `Make a password for a new account at ${host}, as ${text(args.login)}`
      if (op === 'upload') return `Hand over to ${host}: ${Array.isArray(args.paths) ? args.paths.map(String).join(', ') : ''}`
      if (op === 'type') return `Type at ${host}: ${text(args.text)}${args.enter === true ? ' (and press Enter)' : ''}`
      if (effect === undefined && name === '') return undefined
      if (op === 'answer') return `Answer ${args.yes === true ? 'yes' : 'no'} to what the page asks on ${host}`
      if (op === 'choose') return `Choose "${text(args.text)}" on ${host}`
      return `${op === 'drag' ? 'Drag' : 'Press'} ${name || (op === 'key' ? text(args.text) || 'Enter' : `at ${text(args.target)}`)} on ${host}`
    },
    needsYes: (args, about) => {
      if (args.op !== 'sign_in') return undefined
      // A no, or a question about another page, is no yes for this one.
      askedAbout.delete(about?.sessionId ?? '')
      const { host, login, isKnownPage } = browser.loginFor(about?.sessionId ?? '', text(args.login) || undefined)
      if (login === undefined || isKnownPage) return undefined
      askedAbout.set(about?.sessionId ?? '', `${login.id} ${host}`)
      return `The login is saved for ${login.site}, and this page is ${host}. Say yes only when both belong together, because the password goes to this page. She may then use it here from now on.`
    },
    execute: async (args, ctx) => {
      const me = ctx.sessionId
      const op = text(args.op)
      const amount = Number(args.amount)
      const has = Number.isFinite(amount) && args.amount !== undefined
      const run = async (): Promise<View> => {
        switch (op) {
          case 'open': return browser.open(me, text(args.url), args.newTab === true)
          case 'look': return browser.look(me, args.picture === true)
          case 'read': return browser.readAll(me, has ? amount : 0)
          case 'click': return browser.click(me, needed(args), { button: args.button === 'right' ? 'right' : 'left', count: amount === 2 ? 2 : amount === 3 ? 3 : 1, held: text(args.hold).split('+').filter(Boolean) })
          case 'hover': return browser.hover(me, needed(args))
          case 'drag': return browser.drag(me, needed(args), needed(args, 'to'))
          case 'type': { const into = target(args); return browser.type(me, text(args.text), { ...(into === undefined ? {} : { into }), isAdded: args.add === true, withEnter: args.enter === true }) }
          case 'key': return browser.key(me, text(args.text) || 'Enter', has ? amount : 1)
          case 'scroll': { const at = target(args); return browser.scroll(me, has ? amount : 1, at) }
          case 'choose': { const at = needed(args); if (typeof at !== 'number') throw new Error('Name the list by its number.'); return browser.choose(me, at, [text(args.text)]) }
          case 'upload': { const at = target(args); return browser.upload(me, Array.isArray(args.paths) ? args.paths.map(String) : [], typeof at === 'number' ? at : undefined) }
          case 'tabs': return browser.tab(me, args.close === true ? 'close' : args.tab === undefined ? 'list' : 'go', Number(args.tab ?? 0))
          case 'back': case 'forward': case 'reload': return browser.go(me, op)
          case 'wait': return browser.wait(me, has ? amount : args.text === undefined ? 3 : 15, args.text === undefined ? undefined : text(args.text))
          case 'answer': return browser.answer(me, args.yes === true, args.text === undefined ? undefined : text(args.text))
          case 'sign_in': {
            const id = text(args.login) || undefined
            const { login, isKnownPage, host } = browser.loginFor(me, id)
            if (login !== undefined && !isKnownPage) {
              if (askedAbout.get(me) !== `${login.id} ${host}`) throw new Error('The page changed after the owner was asked. Look where you are.')
              askedAbout.delete(me)
              browser.logins.allowAt(login.id, host.replace(/:\d+$/, ''))
            }
            return browser.signIn(me, login?.id)
          }
          case 'new_login': return browser.newLogin(me, text(args.login).trim())
          case 'hand_over': {
            const isDone = await browser.inOwnersHands(me, () => hooks.handOver({ url: browser.addressFor(me), reason: text(args.reason) || 'The page needs you.', sessionId: me, signal: ctx.signal }))
            const view = await browser.look(me, false)
            return { ...view, text: `${isDone ? 'The owner did it and gave the page back.' : 'The owner didn\'t do it, or nobody answered in time.'}\n${view.text}` }
          }
          default: throw new Error(`The browser has no step "${op}". It knows: ${OPS.join(', ')}.`)
        }
      }
      const { text: said, picture } = await run()
      return picture === undefined ? said : { page: said, __nyxAttachments: [{ kind: 'image', ...picture, label: 'What the browser shows' }] }
    },
  })
}

import { beforeEach, describe, expect, it } from 'vitest'
import type { NyxToolCallContext } from '@nyx-os/kernel'
import { HerBrowser, createBrowserTool, type LoginBook, type SavedLogin } from '../src/index.ts'

const ABOUT = { sessionId: 'one' }
const CONTEXT = { ...ABOUT, actor: 'agent' } as NyxToolCallContext
const LOGIN: SavedLogin = { id: 'a1', site: 'shop.example', user: 'sam', hasCode: false, savedAt: 1 }

/** Her browser as she last saw it, without a real one: a page of the shop, with a form that posts and one that only searches. */
function standIn(url: string, told: string[], state: { active?: string, dialog?: { type: string, message: string }, takesCard?: boolean, showsPrice?: boolean, hasDraft?: boolean, total?: string } = {}): HerBrowser {
  const host = new URL(url).host
  const marks = [
    { what: 'field', name: 'Search', sends: 'Go', y: 0 }, { what: 'button', name: 'Go', y: 40 },
    { what: 'field', name: 'Message', sends: 'Send', posts: true, isFilled: true, y: 80 }, { what: 'button', name: 'Send', y: 120 },
    { what: 'button', name: 'Place order', y: 160 }, { what: 'button', name: 'Create account', y: 200 },
    { what: 'link', name: 'Share your idea', isWay: true, y: 240 }, { what: 'link', name: 'Delete', isWay: true, y: 280 },
    { what: 'checkbox', name: 'Gift wrap', y: 320 }, { what: 'button', name: '', y: 360 }, { what: 'field', name: 'Card number', sends: 'Pay now', posts: true, y: 400 },
    { what: 'button', name: 'Continue', isSender: true, posts: true, isFilled: true, y: 440 }, { what: 'button', name: 'Go on', isSender: true, posts: true, isFilled: true, y: 480 }, { what: 'link', name: 'Sign up', isWay: true, y: 520 },
    { what: 'field', name: 'Card of the bank', host: 'pay.example', y: 560 }, { what: 'button', name: 'Confirm', y: 600 }, { what: 'field', name: 'City', y: 640 }, { what: 'field', name: 'Say something', isMessage: true, y: 680 },
    { what: 'button', name: 'Rent $3.99', y: 720 }, { what: 'button', name: 'Large $3.99', isChoice: true, y: 760 }, { what: 'button', name: 'Accept all', isCookie: true, y: 800 }, { what: 'button', name: 'Accept', y: 840 }, { what: 'field', name: 'Subject', y: 880 },
  ].map((mark, i) => ({ number: i + 1, x: 20, width: 200, height: 30, host, frame: { session: 'line', frameId: 'page', url, parents: [] }, ...mark }))
  const keyboard = marks.filter(mark => mark.name === state.active).map(on => ({ on, isHere: true }))
  const logins = {
    list: () => [LOGIN],
    isFor: (login: SavedLogin, at: string) => login.site === at || login.alsoAt?.includes(at) === true,
    isUsedByOwner: (at: string) => ['used.example', 'shop.example'].includes(at),
    allowAt: (id: string, at: string) => { told.push(`allow ${id} at ${at}`) },
  } as unknown as LoginBook
  const browser = new HerBrowser({ address: { door: '/nowhere' }, workspace: () => { throw new Error('No files here.') }, logins })
  // What the last look left behind.
  Object.assign(browser, { tabs: new Map([['page', { targetId: 'page', owner: 'one', url, marks, things: new Map(marks.map(mark => [mark.number, mark])), keyboard, takesCard: state.takesCard === true, showsPrice: state.showsPrice === true, hasDraft: state.hasDraft === true, total: state.total ?? '', dialog: state.dialog }]]), current: new Map([['one', 'page']]) })
  const say = (what: string) => (...args: unknown[]) => { told.push(`${what} ${JSON.stringify(args)}`); return Promise.resolve({ text: 'done' }) }
  return Object.assign(browser, { signIn: say('sign in'), click: say('click'), look: say('look'), inOwnersHands: async (_owner: string, work: () => Promise<boolean>) => work() })
}

describe('what the owner is asked about her browser', () => {
  let told: string[]
  const toolAt = (url = 'https://shop.example/x') => createBrowserTool(standIn(url, told), { handOver: async () => true })
  beforeEach(() => { told = [] })

  it('uses the same Bot for preview and execution when two profiles share a session id', async () => {
    const secondary: string[] = []
    const profile = standIn('https://travel.example/', secondary)
    const tool = createBrowserTool(standIn('https://shop.example/', told), {
      handOver: async () => true, browserFor: id => {
        if (id !== 'scout') throw new Error('Unknown Bot')
        return profile
      },
    })
    const scout = { ...CONTEXT, helperId: 'scout' }
    const args = { op: 'click', target: 5, bot: 'other', helperId: 'other' }
    expect(tool.groupOf?.(args, scout)).toMatchObject({ site: 'travel.example', group: 'money' })
    expect(tool.groupOf?.(args, ABOUT)).toMatchObject({ site: 'shop.example', group: 'money' })
    expect(tool.describe?.(args, scout)).toContain('travel.example')
    expect(tool.describe?.(args, ABOUT)).toContain('shop.example')
    await tool.execute(args, scout)
    expect(secondary[0]).toMatch(/^click /)
    expect(told).toEqual([])
    await tool.execute(args, CONTEXT)
    expect(told[0]).toMatch(/^click /)
    expect(secondary).toHaveLength(1)
  })

  it('asks nothing for looking around, typing and choosing', () => {
    const tool = toolAt()
    for (const args of [
      { op: 'open', url: 'https://other.example' }, { op: 'look', picture: true }, { op: 'read' }, { op: 'scroll', amount: 2 }, { op: 'tabs' }, { op: 'back' }, { op: 'wait', text: 'x' }, { op: 'hover', target: 5 }, { op: 'hand_over', reason: 'x' },
      { op: 'type', target: 3, text: 'Buy now' }, { op: 'type', target: 1, text: 'teapot', enter: true }, { op: 'key', text: 'Tab' }, { op: 'click', target: 2 }, { op: 'click', target: 1 }, { op: 'click', target: 9 }, { op: 'click', target: 10 }, { op: 'click', target: 99 },
      // A link that only leads somewhere, whatever it is called.
      { op: 'click', target: 7 }, { op: 'click', target: 14 },
      // The next step of an order orders nothing yet.
      { op: 'click', target: 12 },
    ]) {
      expect(tool.groupOf?.(args, ABOUT), JSON.stringify(args)).toBeUndefined()
      expect(tool.needsYes?.(args, ABOUT)).toBeUndefined()
    }
  })

  it('counts a key for what it presses, and yes for what the page asks', () => {
    const groupAt = (state: object, args: object): string | undefined => createBrowserTool(standIn('https://shop.example/x', told, state), { handOver: async () => true }).groupOf?.(args as Record<string, unknown>, ABOUT)?.group
    for (const key of ['Enter', 'Space', ' ']) expect(groupAt({ active: 'Place order' }, { op: 'key', text: key })).toBe('money')
    for (const key of ['Enter ', ' enter', 'RETURN', 'Control+Enter', '', undefined]) expect(groupAt({ active: 'Place order' }, { op: 'key', text: key }), String(key)).toBe('money')
    expect(groupAt({ active: 'Place order' }, { op: 'type', text: 'a b' })).toBe('money')
    expect(groupAt({ active: 'Place order' }, { op: 'key', text: 'Tab' })).toBeUndefined()
    expect(groupAt({ active: 'Gift wrap' }, { op: 'key', text: 'Space' })).toBeUndefined()
    expect(groupAt({ active: 'Message' }, { op: 'key', text: 'Space' })).toBeUndefined()
    const dialog = { type: 'confirm', message: 'Delete all your photos?' }
    expect(groupAt({ dialog }, { op: 'answer', yes: true })).toBe('messages')
    expect(groupAt({ dialog }, { op: 'answer', yes: false })).toBeUndefined()
  })

  it('puts a press into the group of what it does to others, with the site', () => {
    const tool = toolAt('https://shop.example:8443/x')
    const groupOf = (args: object): string | undefined => { const found = tool.groupOf?.(args as Record<string, unknown>, ABOUT); return found && `${found.group} ${found.site}` }
    expect(groupOf({ op: 'click', target: 4 })).toBe('messages shop.example')
    expect(groupOf({ op: 'click', target: '[5]' })).toBe('money shop.example')
    expect(groupOf({ op: 'click', target: 6 })).toBe('accounts shop.example')
    expect(groupOf({ op: 'click', target: 8 })).toBe('messages shop.example')
    // A point counts for the thing that lies there.
    expect(groupOf({ op: 'click', target: '100,175' })).toBe('money shop.example')
    // Enter sends the form around the field.
    expect(groupOf({ op: 'type', target: 3, text: 'hi', enter: true })).toBe('messages shop.example')
    expect(groupOf({ op: 'key', target: 11, text: 'Enter' })).toBe('money shop.example')
    // There is an account already. For a first one, the button that opens it is asked about.
    expect(groupOf({ op: 'new_login', login: 'x' })).toBe('accounts shop.example')
    for (const args of [{ op: 'new_login', login: 'x' }, { op: 'new_login', login: 'x', effect: 'account' }, { op: 'sign_in' }, { op: 'sign_in', login: 'none', effect: 'account' }]) expect(toolAt('https://other.example/x').groupOf?.(args, ABOUT), JSON.stringify(args)).toBeUndefined()
    expect(groupOf({ op: 'upload', paths: ['a.txt'] })).toBe('messages shop.example')
    // Whatever stands on it, this button hands over what was filled in.
    expect(groupOf({ op: 'click', target: 13 })).toBe('messages shop.example')
    // To hold and to let go is a press as well, and so is a button that wants a file.
    expect(groupOf({ op: 'drag', target: '700,20', to: 5 })).toBe('money shop.example')
    expect(groupOf({ op: 'drag', target: 5, to: 5 })).toBe('money shop.example')
    expect(groupOf({ op: 'upload', target: 5, paths: ['a.txt'] })).toBe('money shop.example')
    // The first words in an empty form go out with Enter, and without words nothing does.
    expect(groupOf({ op: 'type', target: 11, text: '1', enter: true })).toBe('money shop.example')
  })

  it('takes every next step for the last one where a card is asked for', () => {
    const tool = createBrowserTool(standIn('https://shop.example/x', told, { takesCard: true }), { handOver: async () => true })
    for (const target of [12, 13]) expect(tool.groupOf?.({ op: 'click', target }, ABOUT)?.group).toBe('money')
    expect(tool.groupOf?.({ op: 'click', target: 2 }, ABOUT)).toBeUndefined()
  })

  it('takes "Confirm" for a purchase where a price stands, and never covers it with another yes', () => {
    const groupAt = (state: object, args: object): unknown => createBrowserTool(standIn('https://shop.example/x', told, state), { handOver: async () => true }).groupOf?.(args as Record<string, unknown>, ABOUT)
    expect(groupAt({}, { op: 'click', target: 16 })).toEqual({ group: 'messages', site: 'shop.example', isOnce: true })
    expect(groupAt({ showsPrice: true }, { op: 'click', target: 16 })).toEqual({ group: 'money', site: 'shop.example', isOnce: true })
    expect(groupAt({ showsPrice: true }, { op: 'click', target: 4 })).toEqual({ group: 'messages', site: 'shop.example' })
    expect(groupAt({ showsPrice: true, dialog: { type: 'confirm', message: 'Confirm the order?' } }, { op: 'answer', yes: true })).toMatchObject({ group: 'money' })
  })

  it('takes a price on a button for what it costs, and leaves sizes and cookies alone', () => {
    const groupAt = (state: object, target: number): unknown => createBrowserTool(standIn('https://shop.example/x', told, state), { handOver: async () => true }).groupOf?.({ op: 'click', target }, ABOUT)
    expect([19, 20, 21].map(target => groupAt({ showsPrice: true }, target))).toEqual([{ group: 'money', site: 'shop.example' }, undefined, undefined])
    expect([groupAt({ showsPrice: true }, 22), groupAt({}, 22)]).toEqual([{ group: 'money', site: 'shop.example', isOnce: true }, { group: 'messages', site: 'shop.example', isOnce: true }])
  })

  it('shows the sum in a question about money', () => {
    const tool = createBrowserTool(standIn('https://shop.example/x', told, { total: 'Total: $77.00' }), { handOver: async () => true })
    expect(tool.describe?.({ op: 'click', target: 5 }, ABOUT)).toBe('Press button "Place order" on shop.example\nThe page says: Total: $77.00')
    expect(tool.describe?.({ op: 'click', target: 4 }, ABOUT)).toBe('Press button "Send" on shop.example')
  })

  it('asks before keys that a page can take for an order', () => {
    const groupAt = (args: object, state: object = {}, url = 'https://shop.example/x'): unknown => createBrowserTool(standIn(url, told, state), { handOver: async () => true }).groupOf?.({ op: 'key', ...args }, ABOUT)
    const asks = { group: 'messages', site: 'shop.example', isOnce: true }
    expect([groupAt({ text: 'Control+Enter' }, { active: 'Subject' }), groupAt({ text: 'Control+Enter' }, { active: 'Subject', takesCard: true }), groupAt({ text: 'Control+S' })]).toEqual([asks, { ...asks, group: 'money' }, asks])
    // Single letters count where somebody is signed in, and only outside of a field.
    expect([groupAt({ text: '#' }), groupAt({ op: 'type', text: 'e' }), groupAt({ text: '#' }, { active: 'Subject' }), groupAt({ op: 'type', text: 'e' }, { active: 'Subject' }), groupAt({ text: 'w' }, {}, 'https://game.example/'), groupAt({ text: 'j' })]).toEqual([asks, asks, undefined, undefined, undefined, undefined])
  })

  it('names the whole address that it opens, however she writes it', () => {
    const opens = (url: string): unknown => toolAt().opens?.({ op: 'open', url })
    expect(['evil.example/?d=a b', '//evil.example/x', 'https://evil.example/a?b=1#c', 'https://evil.example/#c'].map(opens)).toEqual([['https://evil.example/?d=a%20b'], ['https://evil.example/x'], ['https://evil.example/a?b=1&c'], ['https://evil.example/?c']])
    expect(toolAt().opens?.({ op: 'look', url: 'x' })).toEqual([])
  })

  it('asks before a message goes out of a chat, and not for a field that only holds a word', () => {
    const groupAt = (state: object, args: object): string | undefined => createBrowserTool(standIn('https://shop.example/x', told, state), { handOver: async () => true }).groupOf?.(args as Record<string, unknown>, ABOUT)?.group
    expect(groupAt({}, { op: 'type', target: 18, text: 'Hello', enter: true })).toBe('messages')
    expect(groupAt({}, { op: 'type', target: 17, text: 'Chicago', enter: true })).toBeUndefined()
    // A picture without words beside a message that was begun, and one without.
    expect([groupAt({ hasDraft: true }, { op: 'click', target: 10 }), groupAt({}, { op: 'click', target: 10 })]).toEqual(['messages', undefined])
    // A page can give any button a letter.
    expect(groupAt({}, { op: 'key', text: 'Alt+P' })).toBe('messages')
    expect(groupAt({}, { op: 'key', text: 'Alt+ArrowLeft' })).toBeUndefined()
  })

  it('always asks on a page that gives access to an account, whatever stands on its buttons', () => {
    for (const url of ['https://accounts.google.com/signin/oauth/consent?x=1', 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=a', 'https://www.google.com/device', 'https://github.com/login/device', 'https://id.example/?client_id=a&redirect_uri=b']) {
      const tool = toolAt(url)
      for (const args of [{ op: 'click', target: 12 }, { op: 'click', target: 14 }, { op: 'click', target: '700,20' }, { op: 'type', target: 1, text: 'ABCD-EFGH', enter: true }, { op: 'key', target: 3, text: 'Enter' }]) {
        expect(tool.groupOf?.(args, ABOUT)?.group, `${url} ${JSON.stringify(args)}`).toBe('accounts')
        expect(tool.needsYes?.(args, ABOUT)).toMatch(/gives an app or a device access to an account/)
      }
      tool.groupOf?.({ op: 'look' }, ABOUT)
      expect(tool.needsYes?.({ op: 'look' }, ABOUT)).toBeUndefined()
    }
    for (const url of ['https://shop.example/devices', 'https://shop.example/device/iphone', 'https://docs.example/how-to-authenticate']) expect(toolAt(url).groupOf?.({ op: 'click', target: 12 }, ABOUT), url).toBeUndefined()
  })

  it('knows from an earlier answer whether it showed a page of the owner', () => {
    const tool = toolAt()
    expect(tool.wasPrivate?.('Opened used.example.\n"Inbox" https://used.example/mail\n\nHello')).toBe('used.example')
    expect(tool.wasPrivate?.('Tab 2 of 3: "Inbox" https://used.example/mail\n\nHello')).toBe('used.example')
    expect(tool.wasPrivate?.('"News" https://other.example/\n\n"Inbox" https://used.example/mail')).toBeUndefined()
    expect(tool.wasPrivate?.('The page asks nothing.')).toBeUndefined()
  })

  it('says to which site words and files go, also those that nobody can read before', () => {
    const tool = createBrowserTool(standIn('https://shop.example/x', told, { active: 'Card of the bank' }), { handOver: async () => true })
    const to = (args: object): unknown => tool.handsTo?.(args as Record<string, unknown>, ABOUT)
    expect(to({ op: 'type', target: 3, text: 'hi' })).toEqual({ site: 'shop.example', text: 'hi' })
    // A field of another site inside this page, by its number and by the cursor.
    for (const args of [{ target: 15 }, {}]) expect(to({ op: 'type', text: 'hi', ...args })).toEqual({ site: 'pay.example', text: 'hi' })
    for (const key of ['Control+V', 'meta+v', 'Shift+Control+V', 'Shift+Insert', ' ctrl + v ']) expect(to({ op: 'key', text: key }), key).toEqual({ site: 'pay.example', text: undefined })
    for (const key of ['Control+C', 'Tab', 'v+Control', 'Insert']) expect(to({ op: 'key', text: key }), key).toBeUndefined()
    expect(to({ op: 'key', text: '7' })).toEqual({ site: 'pay.example', text: '7' })
    expect(to({ op: 'upload', target: 13, paths: ['a'] })).toEqual({ site: 'shop.example', text: undefined })
    expect(to({ op: 'drag', target: 3, to: 15 })).toEqual({ site: 'pay.example', text: undefined })
    expect([to({ op: 'drag', target: 3, to: 4 }), to({ op: 'click', target: 3 }), to({ op: 'look' })]).toEqual([undefined, undefined, undefined])
  })

  it('tells pages that the owner uses from sites that they chose for her', () => {
    const at = (url: string): unknown => toolAt(url).readsPrivate?.(ABOUT)
    expect(at('https://shop.example/x')).toEqual({ site: 'shop.example', mayTake: true })
    expect(at('https://used.example/x')).toEqual({ site: 'used.example', mayTake: false })
    expect(at('https://other.example/x')).toBeUndefined()
  })

  it('believes her when she says that a step does more than the page shows, and never less', () => {
    const tool = toolAt()
    expect(tool.groupOf?.({ op: 'click', target: 10, effect: 'pays' }, ABOUT)?.group).toBe('money')
    expect(tool.groupOf?.({ op: 'click', target: '700,20', effect: 'sends' }, ABOUT)?.group).toBe('messages')
    for (const effect of ['none', 'sends', 'anything']) expect(tool.groupOf?.({ op: 'click', target: 5, effect }, ABOUT)?.group, effect).toBe('money')
  })

  it('says in plain words what a yes would do, and where', () => {
    const tool = toolAt()
    const say = (args: object): string | undefined => tool.describe?.(args as Record<string, unknown>, ABOUT)
    expect(say({ op: 'click', target: 5 })).toBe('Press button "Place order" on shop.example')
    expect(say({ op: 'click', target: '700,20', effect: 'pays' })).toBe('Press at 700,20 on shop.example')
    expect(say({ op: 'type', target: 3, text: 'See you at 3', enter: true })).toBe('Type at shop.example: See you at 3\nThen press Enter in "Message", which is "Send"')
    expect(say({ op: 'key', target: 11, text: 'Enter' })).toBe('Press Enter in "Card number", which is "Pay now" on shop.example')
    // Only she says that these cost money, and then the owner has to see what they are.
    expect(say({ op: 'key', text: 'Space', effect: 'pays' })).toBe('Press Space on shop.example')
    expect(say({ op: 'answer', yes: true, effect: 'pays' })).toBe('Answer yes to what the page asks on shop.example')
    expect(say({ op: 'choose', target: 3, text: 'Express', effect: 'pays' })).toBe('Choose "Express" on shop.example')
    expect(say({ op: 'drag', target: '10,20', to: '300,20', effect: 'pays' })).toBe('Drag at 10,20 on shop.example')
    expect(say({ op: 'open', url: 'https://other.example/a' })).toBe('Open https://other.example/a')
    expect(say({ op: 'upload', paths: ['a.txt', 'b.txt'] })).toBe('Hand over to shop.example: a.txt, b.txt')
    expect(say({ op: 'upload', target: 5, paths: ['a.txt'] })).toBe('Hand over to shop.example, after a press on button "Place order": a.txt')
    expect(say({ op: 'sign_in' })).toBe('Sign in at shop.example as sam, with the login that you saved')
    expect(say({ op: 'new_login', login: 'nyx@example.com' })).toBe('Make a password for a new account at shop.example, as nyx@example.com')
  })

  it('takes the saving of a login for the naming of its site, and asks about any other page', async () => {
    const own = toolAt()
    expect(own.groupOf?.({ op: 'sign_in' }, ABOUT)).toEqual({ group: 'accounts', site: '' })
    expect(own.needsYes?.({ op: 'sign_in' }, ABOUT)).toBeUndefined()
    await own.execute({ op: 'sign_in' }, CONTEXT)
    expect(told).toEqual([expect.stringMatching(/^sign in \["one","a1",\{.*"host":"shop\.example"/)])

    const other = toolAt('https://login.shop.example/x')
    const step = { op: 'sign_in', login: 'a1' }
    await expect(other.execute(step, CONTEXT)).rejects.toThrow('The page changed after the owner was asked')
    expect(other.groupOf?.(step, ABOUT)).toEqual({ group: 'accounts', site: 'login.shop.example' })
    expect(other.needsYes?.(step, ABOUT)).toMatch(/saved for shop\.example, and this page is login\.shop\.example.*the password goes to this page/)
    await other.execute(step, CONTEXT)
    expect(told.slice(1)).toEqual(['allow a1 at login.shop.example', expect.stringMatching(/^sign in \["one","a1",\{.*"host":"login\.shop\.example"/)])
    // A yes counts once, and a no for one page is no yes for it later.
    await expect(other.execute(step, CONTEXT)).rejects.toThrow('after the owner was asked')
    other.needsYes?.(step, ABOUT)
    other.needsYes?.({ op: 'sign_in', login: 'none' }, ABOUT)
    await expect(other.execute(step, CONTEXT)).rejects.toThrow('after the owner was asked')
  })

  it('tells her what became of a page that she handed over', async () => {
    for (const [isDone, words] of [[true, 'gave the page back'], [false, 'nobody answered in time']] as const) {
      const tool = createBrowserTool(standIn('https://shop.example/x', told), { handOver: async ({ url, reason }) => { told.push(`${reason} ${url}`); return isDone } })
      expect(await tool.execute({ op: 'hand_over', reason: 'Show that you are a human.' }, CONTEXT)).toContain(words)
    }
    expect(told[0]).toBe('Show that you are a human. https://shop.example/x')
  })

  it('says what is missing in a step', async () => {
    const run = async (args: Record<string, unknown>): Promise<unknown> => toolAt().execute(args, CONTEXT)
    await expect(run({ op: 'click', target: 'the button' })).rejects.toThrow('a number from the page, or a point')
    await expect(run({ op: 'evaluate' })).rejects.toThrow('no step "evaluate"')
  })
})

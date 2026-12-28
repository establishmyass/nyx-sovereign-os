import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { NyxKernel, SettingsStore } from '@nyx-os/kernel'
import { createBrowserTool, HerBrowser, type BrowserAddress, type LoginBook } from '../src/index.ts'
import { startBrowserStandin, type BrowserStandin } from './support/browser-standin.ts'

const SHOP = 'https://shop.example/'

/** What a real page does with all of this is tried in scripts/check-browser. */
describe('her browser', () => {
  const folder = mkdtempSync(join(tmpdir(), 'nyx-her-browser-'))
  let standin: BrowserStandin | undefined
  let browser: HerBrowser | undefined
  const connect = (address: BrowserAddress, settings?: SettingsStore): HerBrowser => browser = new HerBrowser({ address, ...(settings === undefined ? {} : { settings: () => settings }), workspace: () => { throw new Error('No files here.') }, logins: { noteUse: () => undefined, isPassword: (words: string) => words === 'quiet moon', maskPasswords: (text: string) => text } as unknown as LoginBook })

  afterEach(async () => {
    browser?.close()
    await standin?.close()
    standin = undefined
    rmSync(folder, { recursive: true, force: true })
  })

  it.each(['its door', 'the debugging port of a browser on this computer'])('reads, presses and types through %s', async (way) => {
    const door = way === 'its door' ? join(folder, 'door') : undefined
    standin = await startBrowserStandin(door, { [SHOP]: { text: `# Teapots\n${'A blue one. '.repeat(400)}\n[1 field "Search"] [2 button "Go"]`, marks: [{ what: 'field', name: 'Search' }, { name: 'Go', x: 300 }] } })
    const her = connect(door === undefined ? { url: standin.address } : { door })
    expect((await her.open('one', 'shop.example')).text).toMatch(/^Opened shop\.example\.\n"The page" https:\/\/shop\.example\/\n\n# Teapots\nA blue one/)
    expect((await her.click('one', 2)).text).toContain('Pressed the button "Go".')
    expect(standin.hand).toContainEqual(expect.objectContaining({ type: 'mousePressed', x: 400, y: 55, button: 'left', clickCount: 1 }))
    await her.key('one', 'Control+A')
    expect(standin.hand).toContainEqual(expect.objectContaining({ type: 'rawKeyDown', key: 'A', commands: ['selectAll'] }))
    expect((await her.go('one', 'back')).text).toContain('about:blank')
    await expect(her.go('one', 'back')).rejects.toThrow('no page to go back to')
    await expect(her.click('one', 7)).rejects.toThrow('There is no number 7')
  }, 15_000)

  it('observes a transition without holding the mouse or asking for a handoff on a stale view', async () => {
    const done = SHOP + 'done'
    standin = await startBrowserStandin(join(folder, 'door'), { [SHOP]: { text: 'Loading…' }, [done]: { text: 'Done', marks: [{ name: 'Records' }] } })
    const her = connect({ door: join(folder, 'door') })
    const tool = createBrowserTool(her, { handOver: async () => { throw new Error('Unexpected handoff') } })
    const pending = await her.open('one', SHOP)
    const watching = her.follow(pending)
    expect((await her.tab('two', 'list')).text).toContain('No page')
    standin.move(done)
    expect((await watching).text).toContain('Opened shop.example.\n"The page" https://shop.example/done\n\nDone')
    standin.move(SHOP)
    await her.look('one', false)
    standin.move(done)
    const answer = await tool.execute({ op: 'hand_over' }, { sessionId: 'one', actor: 'agent', kernel: new NyxKernel() })
    expect(answer).toContain('No handoff was sent')
    expect(answer).toContain('Done')
    expect(standin.hand).toHaveLength(0)
    expect(standin.told.filter(step => step.startsWith('Page.navigate'))).toHaveLength(1)
    expect(standin.told.some(step => step.startsWith('Page.reload'))).toBe(false)
  })

  it('cancels passive observation and discards old reads even after the owner gives control back', async () => {
    standin = await startBrowserStandin(join(folder, 'door'), { [SHOP]: { text: '正在加载…' } })
    const her = connect({ door: join(folder, 'door') })
    const pending = await her.open('one', SHOP)
    const stop = new AbortController()
    const first = her.follow(pending, stop.signal)
    stop.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    const watching = her.follow(await her.look('one', false))
    await her.inOwnersHands('one', async () => {
      await expect(her.frame(undefined, 'other')).rejects.toThrow('no longer active')
    })
    await expect(her.frame(undefined, 'one')).rejects.toThrow('no longer active')
    await expect(watching).rejects.toThrow('Control of the page changed')
    expect(standin.hand).toHaveLength(0)
  })

  it('stops observing at a real dialog without answering or replaying input', async () => {
    standin = await startBrowserStandin(join(folder, 'door'), { [SHOP]: { text: 'Please wait' } })
    const her = connect({ door: join(folder, 'door') })
    const watching = her.follow(await her.open('one', SHOP))
    standin.tell('Page.javascriptDialogOpening', { type: 'confirm', message: 'Submit order?' })
    expect((await watching).text).toContain('The page asks: "Submit order?"')
    expect(standin.told.every(step => !step.startsWith('Page.handleJavaScriptDialog'))).toBe(true)
  })

  it('leaves the outcome unknown after a passive timeout and resumes on the next observation', async () => {
    const done = SHOP + 'done'
    standin = await startBrowserStandin(join(folder, 'door'), { [SHOP]: { text: 'Redirecting…' }, [done]: { text: 'Report ready' } })
    const her = connect({ door: join(folder, 'door') })
    const tool = createBrowserTool(her, { handOver: async () => { throw new Error('Unexpected handoff') } })
    const ctx = { sessionId: 'one', actor: 'agent', kernel: new NyxKernel() }
    const answer = await tool.execute({ op: 'open', url: SHOP }, ctx)
    expect(answer).toContain('Opened shop.example.')
    expect(answer).toContain('outcome is unknown')
    expect(standin.hand).toHaveLength(0)
    standin.move(done)
    expect(await tool.execute({ op: 'look' }, ctx)).toContain('Report ready')
    expect(standin.told.filter(step => step.startsWith('Page.navigate'))).toHaveLength(1)
  }, 15_000)

  it('keeps explicit waits cancellable and releases the mouse for other chats', async () => {
    standin = await startBrowserStandin(join(folder, 'door'))
    const her = connect({ door: join(folder, 'door') })
    await her.open('one', SHOP)
    const stop = new AbortController()
    const waiting = her.wait('one', 30, 'no such text', stop.signal)
    const aborted = expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    try { expect((await her.tab('two', 'list')).text).toContain('No page') } finally { stop.abort() }
    await aborted
  })

  it('rechecks handoffs even when only the text changes on the same form', async () => {
    const page = { text: 'Form', marks: [{ name: 'Continue' }] }
    standin = await startBrowserStandin(join(folder, 'door'), { [SHOP]: page })
    const her = connect({ door: join(folder, 'door') })
    const tool = createBrowserTool(her, { handOver: async () => { throw new Error('Unexpected handoff') } })
    await her.open('one', SHOP)
    page.text = 'Your report is ready'
    const answer = await tool.execute({ op: 'hand_over' }, { sessionId: 'one', actor: 'agent', kernel: new NyxKernel() })
    expect(answer).toContain('No handoff was sent')
    expect(answer).toContain(page.text)
  })

  it('waits for an answer when the page asks something', async () => {
    standin = await startBrowserStandin(join(folder, 'door'))
    const her = connect({ door: join(folder, 'door') })
    await her.open('one', SHOP)
    standin.tell('Page.javascriptDialogOpening', { type: 'confirm', message: 'Really delete it?' })
    await expect.poll(async () => (await her.look('one', false)).text).toContain('The page asks: "Really delete it?"')
    await expect(her.scroll('one', 1)).rejects.toThrow('waits for an answer to: "Really delete it?"')
    expect(await her.frame()).toMatchObject({ dataBase64: '', dialog: { type: 'confirm', message: 'Really delete it?' } })
    expect((await her.answer('one', false)).text).toContain('Answered no.')
    expect(standin.told).toContain('Page.handleJavaScriptDialog {"accept":false}')
  })

  it('gets away from a page that asks over and over', async () => {
    standin = await startBrowserStandin(join(folder, 'door'))
    const her = connect({ door: join(folder, 'door') })
    await her.open('one', SHOP)
    const asks = (): void => { standin?.tell('Page.javascriptDialogOpening', { type: 'confirm', message: 'Stay here?' }) }
    asks()
    await expect.poll(async () => (await her.look('one', false)).text).toContain('Stay here?')
    // It asks once more at every no.
    let times = 0
    standin.onTold((step) => { if (step.startsWith('Page.handleJavaScriptDialog') && times < 3) { times += 1; asks() } })
    expect((await her.open('one', 'other.example')).text).toContain('Opened other.example.')
    expect(standin.told.filter(step => step === 'Page.handleJavaScriptDialog {"accept":false}').length).toBeGreaterThan(1)
    asks()
    await expect.poll(async () => (await her.look('one', false)).text).toContain('Stay here?')
    expect(await her.inOwnersHands('one', async () => 'here')).toBe('here')
    expect((await her.tab('one', 'close')).text).toContain('No page is open any more')
  })

  it('types on when another tab asks something, and stops when its own does', async () => {
    standin = await startBrowserStandin(join(folder, 'door'), { [SHOP]: { marks: [{ what: 'field', name: 'Note' }] } })
    const her = connect({ door: join(folder, 'door') })
    await her.open('one', SHOP)
    let letters = 0
    standin.onKey(() => { letters += 1; if (letters === 5) standin?.tell('Page.javascriptDialogOpening', { type: 'confirm', message: 'Really?' }) })
    expect((await her.type('one', 'a'.repeat(300), { into: 1, withEnter: true })).text).toContain('The page asks: "Really?"')
    await pause(100)
    expect(letters).toBeLessThan(100)
    expect(standin.hand.filter(item => item.key === 'Enter')).toEqual([])
  })

  it('goes on after the browser started again, and after a break in the line', async () => {
    const door = join(folder, 'door')
    standin = await startBrowserStandin(door)
    const her = connect({ door })
    await her.open('one', SHOP)
    standin.cut()
    await pause(50)
    expect((await her.look('one', false)).text).toContain(SHOP)
    expect((await her.tab('one', 'list')).text).toContain('(you are here)')

    await standin.close()
    await pause(50)
    await expect(her.look('one', false)).rejects.toThrow('isn\'t there')
    standin = await startBrowserStandin(door)
    await expect(her.look('one', false)).rejects.toThrow('no page open here')
    expect((await her.open('one', SHOP)).text).toContain('Opened shop.example.')
  }, 15_000)

  it('keeps its hands off the page that the owner has, and only off that one', async () => {
    standin = await startBrowserStandin(join(folder, 'door'))
    const her = connect({ door: join(folder, 'door') })
    await her.open('one', SHOP)
    await her.inOwnersHands('one', async () => {
      await expect(her.look('one', false)).rejects.toThrow('The owner is using this page right now.')
      // Another chat is not refused. It only has no page yet.
      await expect(her.look('two', false)).rejects.toThrow('no page open here')
    })
    expect((await her.look('one', false)).text).toContain(SHOP)
  })

  it('finds the page of a chat again after a restart of Nyx, and leaves the other chats without one', async () => {
    standin = await startBrowserStandin(join(folder, 'door'))
    const settings = new SettingsStore(join(folder, 'settings.json'))
    await connect({ door: join(folder, 'door') }, settings).open('one', SHOP)
    browser?.close()
    const her = connect({ door: join(folder, 'door') }, new SettingsStore(join(folder, 'settings.json')))
    expect((await her.look('one', false)).text).toContain(SHOP)
    await expect(her.look('two', false)).rejects.toThrow('no page open here')
    // It takes the owner's hand there, as before.
    expect(await her.inOwnersHands('one', async () => (await her.frame()).url)).toBe(SHOP)
    browser?.close()
    // After a restart of the browser too, that page is gone, and nobody gets another one for it.
    await standin.close()
    standin = await startBrowserStandin(join(folder, 'door'))
    await expect(connect({ door: join(folder, 'door') }, new SettingsStore(join(folder, 'settings.json'))).look('one', false)).rejects.toThrow('no page open here')
  }, 15_000)

  it('shows no password that a page put into its address', async () => {
    standin = await startBrowserStandin(join(folder, 'door'))
    const her = connect({ door: join(folder, 'door') })
    const said = (await her.open('one', 'https://shop.example/login?user=sam&password=loud+sun&x=quiet+moon&next=%2Fhome#token=abc')).text
    expect(said).toContain('https://shop.example/login?user=sam&password=•••&x=•••&next=%2Fhome#token=•••')
    expect((await her.tab('one', 'list')).text).not.toMatch(/loud|quiet|abc/)
    expect(her.addressFor('one')).toContain('loud+sun')
  })

  it('opens web pages only', async () => {
    standin = await startBrowserStandin(join(folder, 'door'))
    const her = connect({ door: join(folder, 'door') })
    for (const address of ['file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'data:text/html,x', '']) await expect(her.open('one', address), address).rejects.toThrow('Only web addresses')
    expect(standin.told.filter(step => step.startsWith('Page.navigate'))).toEqual([])
  })

  it('says how to get one when there is none, and follows no link to another program', async () => {
    expect((await connect({ door: join(folder, 'nobody') }).status()).why).toMatch(/nyx browser on.*4 GB.*nyx logs browser-vault/)
    expect((await connect({ url: 'http://127.0.0.1:9' }).status()).why).toContain('nothing answers at 127.0.0.1:9')
    standin = await startBrowserStandin(join(folder, 'door'))
    mkdirSync(join(folder, 'other'), { recursive: true })
    symlinkSync(join(folder, 'door/browser.sock'), join(folder, 'other/browser.sock'))
    expect(await connect({ door: join(folder, 'other') }).status()).toMatchObject({ isThere: false })
    expect(await connect({ door: join(folder, 'door') }).status()).toEqual({ isThere: true, why: '' })
  })
})

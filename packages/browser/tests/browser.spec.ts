import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { HerBrowser, type BrowserAddress, type LoginBook } from '../src/index.ts'
import { startBrowserStandin, type BrowserStandin } from './support/browser-standin.ts'

const SHOP = 'https://shop.example/'

/** What a real page does with all of this is tried in scripts/check-browser. */
describe('her browser', () => {
  const folder = mkdtempSync(join(tmpdir(), 'nyx-her-browser-'))
  let standin: BrowserStandin | undefined
  let browser: HerBrowser | undefined
  const connect = (address: BrowserAddress): HerBrowser => browser = new HerBrowser({ address, workspace: () => { throw new Error('No files here.') }, logins: {} as LoginBook })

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
    await expect(her.click('one', 7)).rejects.toThrow('Look at the page first')
  }, 15_000)

  it('waits for an answer when the page asks something', async () => {
    standin = await startBrowserStandin(join(folder, 'door'))
    const her = connect({ door: join(folder, 'door') })
    await her.open('one', SHOP)
    standin.tell('Page.javascriptDialogOpening', { type: 'confirm', message: 'Really delete it?' })
    await expect.poll(() => her.look('one', false).then(() => '', (error: Error) => error.message)).toContain('waits for an answer to: "Really delete it?"')
    expect(await her.frame()).toMatchObject({ dataBase64: '', dialog: { type: 'confirm', message: 'Really delete it?' } })
    expect((await her.answer('one', false)).text).toContain('Answered no.')
    expect(standin.told).toContain('Page.handleJavaScriptDialog {"accept":false}')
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

  it('opens web pages only', async () => {
    standin = await startBrowserStandin(join(folder, 'door'))
    const her = connect({ door: join(folder, 'door') })
    for (const address of ['file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'data:text/html,x', '']) await expect(her.open('one', address), address).rejects.toThrow('Only web addresses')
    expect(standin.told.filter(step => step.startsWith('Page.navigate'))).toEqual([])
  })

  it('says how to get one when there is none, and follows no link to another program', async () => {
    expect((await connect({ door: join(folder, 'nobody') }).status()).why).toMatch(/isn't running.*4 GB of memory/)
    expect((await connect({ url: 'http://127.0.0.1:9' }).status()).why).toContain('nothing answers at 127.0.0.1:9')
    standin = await startBrowserStandin(join(folder, 'door'))
    mkdirSync(join(folder, 'other'), { recursive: true })
    symlinkSync(join(folder, 'door/browser.sock'), join(folder, 'other/browser.sock'))
    expect(await connect({ door: join(folder, 'other') }).status()).toMatchObject({ isThere: false })
    expect(await connect({ door: join(folder, 'door') }).status()).toEqual({ isThere: true, why: '' })
  })
})

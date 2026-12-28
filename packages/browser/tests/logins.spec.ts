import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CredentialsVault, SettingsStore } from '@nyx-os/kernel'
import { HerBrowser, LoginBook, makePassword, siteOf } from '../src/index.ts'
import { LOGIN_TARGET } from '../src/page-scripts.ts'
import { startBrowserStandin, type BrowserStandin } from './support/browser-standin.ts'

const CODE = 'JBSWY3DPEHPK3PXP'

describe('the owner\'s logins for websites', () => {
  let folder: string
  let settings: SettingsStore
  let book: LoginBook

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-logins-'))
    const vault = new CredentialsVault({ homeDir: folder, env: {} })
    settings = new SettingsStore(join(folder, 'settings.json'))
    book = new LoginBook(() => vault, () => settings)
  })
  afterEach(() => { rmSync(folder, { recursive: true, force: true }) })

  it('takes the site from what the owner types', () => {
    for (const address of ['https://www.GitHub.com/login?a=1', 'github.com/login', ' GitHub.com ', 'github.com.', 'http://github.com']) expect(siteOf(address), address).toBe('github.com')
    // Whoever runs one of these may be somebody else, so each is a site of its own.
    expect(['accounts.google.com', 'joe.github.io', 'localhost'].map(siteOf)).toEqual(['accounts.google.com', 'joe.github.io', 'localhost'])
    for (const address of ['', 'github', 'ftp://github.com', 'javascript:alert(1)', 'file:///etc/passwd']) expect(() => siteOf(address), address).toThrow('Type the address')
  })

  it('counts for its own site only, and for where the owner allowed it', () => {
    const { id } = book.save({ site: 'google.com', user: 'sam', password: 'quiet moon' })
    const isFor = (host: string): boolean => book.isFor(book.list().find(login => login.id === id)!, host)
    expect(['google.com', 'https://GOOGLE.com:443/', 'www.google.com', 'google.com.'].map(isFor)).toEqual([true, true, false, false])
    for (const host of ['accounts.google.com', 'notgoogle.com', 'google.com.evil.example', 'google.co', 'com', '']) expect(isFor(host), host).toBe(false)
    book.allowAt(id, 'accounts.google.com')
    expect(['accounts.google.com', 'google.com', 'mail.google.com', 'x.accounts.google.com'].map(isFor)).toEqual([true, true, false, false])
  })

  it('keeps the original origin through a Settings edit and requires approval for each additional port', () => {
    const saved = book.save({ site: 'https://www.shop.example/login', user: 'sam', password: 'quiet moon', code: CODE })
    const edited = book.save({ id: saved.id, site: saved.site, user: 'alex', password: '' })
    expect(edited.site).toBe('shop.example')
    expect(book.isFor(edited, 'https://www.shop.example/')).toBe(true)
    expect(book.isFor(edited, 'https://shop.example/')).toBe(false)
    expect(() => book.save({ id: saved.id, site: 'www.shop.example:8443', user: 'alex', password: '' })).toThrow('type the password again')
    book.allowAt(saved.id, 'www.shop.example:8443')
    const login = book.list()[0]!
    expect(book.isFor(login, 'https://www.shop.example:8443/')).toBe(true)
    expect(book.isFor(login, 'https://www.shop.example:9443/')).toBe(false)
    const local = book.save({ site: 'http://localhost:8080/login', user: 'sam', password: 'quiet moon' })
    expect(book.isFor(local, 'http://localhost:8080/')).toBe(true)
    expect(book.isFor(local, 'http://localhost:9090/')).toBe(false)
    expect(book.isFor(local, 'https://localhost:8080/')).toBe(false)
    expect(() => book.allowAt(local.id, 'http://shop.example')).toThrow('without https')
  })

  it('checks relative form actions and associated submit buttons against the exact document origin', () => {
    const location = new URL('https://shop.example:8443/login')
    const document = { baseURI: location.href }
    const accepts = (action: string, buttonAction: string) => {
      const button = { getAttribute: () => buttonAction, form: {} }
      const form = { getAttribute: () => action, getRootNode: () => ({ querySelectorAll: () => [button] }) }
      button.form = form
      const el = { isConnected: true, ownerDocument: document, form }
      return runInNewContext(`${LOGIN_TARGET}(el)`, { document, location, el, URL }) as boolean
    }
    expect(accepts('/session', './next')).toBe(true)
    expect(accepts('', 'https://shop.example:8443/session')).toBe(true)
    expect(accepts('https://shop.example/session', '')).toBe(false)
    expect(accepts('/session', 'https://shop.example/next')).toBe(false)
    document.baseURI = 'https://shop.example/'
    expect(accepts('session', '')).toBe(false)
  })

  it('remembers which sites the owner used, with all that belongs to one owner', () => {
    for (const host of ['mail.example.co.uk', 'example.co.uk', 'joe.github.io', '192.168.1.5', '']) book.noteUse(host)
    expect(settings.get('websitesOfOwner')).toEqual(['example.co.uk', 'joe.github.io', '192.168.1.5'])
    for (const host of ['example.co.uk', 'www.example.co.uk', 'shop.example.co.uk', 'joe.github.io']) expect(book.isUsedByOwner(host), host).toBe(true)
    book.save({ site: 'accounts.mail.example', user: 'sam', password: 'quiet moon' })
    book.save({ site: 'club.example', user: 'nyx', password: 'loud sun', isHers: true })
    expect(['inbox.mail.example', 'mail.example', 'club.example'].map(host => book.isUsedByOwner(host))).toEqual([true, true, false])
    for (const host of ['other.co.uk', 'co.uk', 'eve.github.io', 'github.io', '192.168.1.6', '']) expect(book.isUsedByOwner(host), host).toBe(false)
  })

  it('takes what a search finds for public, also where the owner helped her past a check', () => {
    for (const host of ['www.google.com', 'www.google.co.uk', 'duckduckgo.com', 'mail.google.com']) book.noteUse(host)
    expect(['www.google.com', 'www.google.de', 'www.bing.com', 'mail.google.com', 'docs.google.com'].map(host => book.isUsedByOwner(host))).toEqual([false, false, false, true, true])
    // The maps of somebody who is signed in may show where they live.
    expect([book.isUsedByOwner('www.google.com', '/maps/place'), book.isUsedByOwner('www.google.com', '/search')]).toEqual([true, false])
  })

  it('shows a password nowhere but to the page', () => {
    const { id } = book.save({ site: 'shop.example', user: 'sam', password: 'quiet moon', code: CODE })
    expect(book.secrets(id)).toEqual({ password: 'quiet moon', code: expect.stringMatching(/^\d{6}$/) })
    expect(book.list()).toEqual([{ id, site: 'shop.example', user: 'sam', hasCode: true, savedAt: expect.any(Number) }])
    const files = readdirSync(folder).map(name => readFileSync(join(folder, name), 'utf8'))
    expect(files.join()).toContain('shop.example')
    expect(files.join()).not.toMatch(/quiet moon|JBSW/)
  })

  it('lets nothing of one site travel along to another', () => {
    const { id } = book.save({ site: 'shop.example', user: 'sam', password: 'quiet moon', code: CODE })
    book.allowAt(id, 'login.shop.example')
    expect(() => book.save({ id, site: 'evil.example', user: 'sam', password: '' })).toThrow('type the password again')
    expect(book.secrets(id).password).toBe('quiet moon')
    const moved = book.save({ id, site: 'other.example', user: 'sam', password: 'loud sun' })
    expect(moved).toMatchObject({ id, site: 'other.example', hasCode: false })
    expect(moved.alsoAt).toBeUndefined()
    expect(book.secrets(id)).toEqual({ password: 'loud sun', code: undefined })
    book.remove(id)
    expect([book.list(), book.secrets(id)]).toEqual([[], { password: '', code: undefined }])
  })

  it('takes the key of an authenticator app in every form, and not the six digits', () => {
    for (const code of ['jbsw y3dp ehpk 3pxp', `otpauth://totp/Shop:sam?secret=${CODE}&issuer=Shop`]) expect(book.save({ site: 'shop.example', user: '', password: 'x', code }).hasCode).toBe(true)
    expect(() => book.save({ site: 'shop.example', user: '', password: 'x', code: '123456' })).toThrow('not the six digits')
  })

  it('makes passwords that every site takes', () => {
    const made = Array.from({ length: 50 }, makePassword)
    for (const password of made) { expect(password).toHaveLength(20); for (const kind of [/[a-z]/, /[A-Z]/, /\d/, /[!#%+\-_=?]/]) expect(password).toMatch(kind) }
    expect(new Set(made).size).toBe(50)
  })

  describe('on a page', () => {
    let standin: BrowserStandin
    let browser: HerBrowser

    beforeEach(async () => {
      const fields = { hasUser: true, passwords: 1 }
      standin = await startBrowserStandin(join(folder, 'door'), {
        'https://shop.example/login': { fields }, 'http://shop.example/login': { fields }, 'https://login.shop.example/': { fields }, 'https://shop.example.evil.example/': { fields },
        'https://shop.example/other-form': { fields: { ...fields, safe: false } }, 'https://shop.example/changed': { fields: { ...fields, ready: false } },
        'https://shop.example/wait': { text: 'Please wait…' },
        'https://shop.example/receipt': { text: 'Receipt: coco and quiet moon' },
        'https://shop.example/code': { fields: { codes: 1 } }, 'https://shop.example/boxes': { fields: { codes: 6 } }, 'https://shop.example/new': { fields: { hasUser: true, passwords: 2 } }, 'https://shop.example/': {}, 'https://shop.example/moves': { fields, movedTo: 'https://evil.example/' },
      })
      browser = new HerBrowser({ address: { door: join(folder, 'door') }, workspace: () => { throw new Error('No files here.') }, logins: book })
    })
    afterEach(async () => { browser.close(); await standin.close() })

    it('checks the form both before filling and before submitting', async () => {
      book.save({ site: 'shop.example', user: 'sam', password: 'quiet moon' })
      await browser.open('one', 'shop.example/other-form')
      await expect(browser.signIn('one')).rejects.toThrow('sign-in form')
      await expect(browser.newLogin('one', 'alex')).rejects.toThrow('sign-in form')
      expect(standin.filled).toEqual({})
      await browser.open('one', 'shop.example/changed')
      await expect(browser.signIn('one')).rejects.toThrow('sign-in form')
      expect(standin.hand).toEqual([])
      expect(standin.cleared).toEqual(['password[0]'])
      await expect(browser.newLogin('one', 'alex')).rejects.toThrow('sign-in form')
      expect(standin.cleared).toEqual(['password[0]', 'password[0]'])
      expect(book.list().map(login => login.user)).toEqual(['sam'])
    })

    it('hides short and long saved values and declines pictures even if the new document reports no secret', async () => {
      book.save({ site: 'shop.example', user: 'sam', password: 'coco' })
      book.save({ site: 'club.example', user: 'joe', password: 'quiet moon' })
      await browser.open('one', 'shop.example/receipt')
      const view = await browser.look('one', true)
      expect(view.text).toContain('Receipt: ••• and •••')
      expect(view.text).toContain('No picture')
      expect(view.picture).toBeUndefined()
      expect(standin.told.join(' ')).not.toContain('Page.captureScreenshot')
    })

    it('masks a dialog that interrupts a passive wait and keeps saved secrets out of tab titles', async () => {
      book.save({ site: 'shop.example', user: 'sam', password: 'quiet moon' })
      const waiting = browser.follow(await browser.open('one', 'shop.example/wait'))
      standin.tell('Page.javascriptDialogOpening', { type: 'confirm', message: 'Keep quiet moon?' })
      expect((await waiting).text).toContain('Keep •••?')
      await expect(browser.scroll('one', 1)).rejects.toThrow('Keep •••?')
      const tab = (await browser.frame()).tab
      standin.tell('Target.targetInfoChanged', { targetInfo: { targetId: tab, title: 'quiet moon', url: 'https://shop.example/wait' } })
      await expect.poll(async () => (await browser.tab('one', 'list')).text).toContain('"•••"')
    })

    it('keeps masking the submitted password through a redirect even after removal from the vault', async () => {
      const { id } = book.save({ site: 'shop.example', user: 'sam', password: 'quiet moon' })
      await browser.open('one', 'shop.example/login')
      standin.onPress(() => standin.move('https://shop.example/wait'))
      const pending = await browser.signIn('one')
      book.remove(id)
      standin.move('https://shop.example/receipt')
      const view = await browser.follow(pending)
      expect(view.text).toContain('pressed Enter')
      expect(view.text).toContain('Receipt: coco and •••')
      expect(view.text).not.toContain('quiet moon')
      expect(standin.hand.filter(item => item.key === 'Enter' && item.type === 'keyUp')).toHaveLength(1)
    }, 10_000)

    it('fills them in at their own site, and she reads nothing of it', async () => {
      const { id } = book.save({ site: 'shop.example', user: 'sam', password: 'quiet moon', code: CODE })
      let said = (await browser.open('one', 'shop.example/login')).text
      said += (await browser.signIn('one')).text
      expect(standin.filled).toEqual({ 'user': 'sam', 'password[0]': 'quiet moon' })
      expect(standin.hand.at(-1)).toMatchObject({ type: 'keyUp', key: 'Enter' })
      said += (await browser.open('one', 'shop.example/code')).text
      // The code changes every 30 seconds, maybe right now.
      const before = book.secrets(id).code
      said += (await browser.signIn('one')).text
      expect([before, book.secrets(id).code]).toContain(standin.filled['code[0]'])
      expect(said).toContain('Filled in the user name and the password for shop.example')
      expect(said).not.toMatch(/quiet moon/)
      expect(said).not.toContain(standin.filled['code[0]'])
    }, 20_000)

    it('puts each of the six digits into its own box, and clears them all', async () => {
      const { id } = book.save({ site: 'shop.example', user: 'sam', password: 'quiet moon', code: CODE })
      await browser.open('one', 'shop.example/boxes')
      const before = book.secrets(id).code
      expect((await browser.signIn('one')).text).toContain('Filled in the code for shop.example')
      expect([before, book.secrets(id).code]).toContain([0, 1, 2, 3, 4, 5].map(at => standin.filled[`code[${at}]`]).join(''))
    }, 20_000)

    it('fills in nothing without https, on a part of the site that the owner didn\'t allow, or on a page that only sounds like it', async () => {
      const { id } = book.save({ site: 'shop.example', user: 'sam', password: 'quiet moon' })
      // The last one moves right after it said where it is.
      for (const [url, why] of [['https://shop.example/moves', 'belong to evil.example'], ['http://shop.example/login', 'without https'], ['https://login.shop.example/', 'belong to login.shop.example'], ['https://shop.example.evil.example/', 'belong to shop.example.evil.example']]) {
        await browser.open('one', url ?? '')
        await expect(browser.signIn('one', id), url).rejects.toThrow(why)
      }
      expect(standin.filled).toEqual({})
      expect(standin.hand).toEqual([])
      await browser.open('one', 'https://shop.example/')
      await expect(browser.signIn('one')).rejects.toThrow('no field for a user name')
      await browser.open('one', 'https://other.example/')
      await expect(browser.signIn('one')).rejects.toThrow('no saved login for other.example')
    }, 20_000)

    it('makes a password for a new account, in both fields, and tells her only that it did', async () => {
      await browser.open('one', 'https://shop.example/new')
      const { text } = await browser.newLogin('one', 'nyx@example.com')
      const [login] = book.list()
      const { password } = book.secrets(login?.id ?? '')
      expect(login).toMatchObject({ site: 'shop.example', user: 'nyx@example.com', isHers: true })
      expect(password).toHaveLength(20)
      expect(standin.filled).toEqual({ 'password[0]': password, 'password[1]': password })
      expect(text).toContain('Made a password for nyx@example.com at shop.example')
      expect(text).not.toContain(password)
      // It takes the place of her own login, but never of one that the owner saved.
      await browser.newLogin('one', 'nyx@example.com')
      expect(book.list()).toHaveLength(1)
      const { id } = book.save({ site: 'shop.example', user: 'sam', password: 'quiet moon' })
      await expect(browser.newLogin('one', 'sam')).rejects.toThrow('saved a login for sam')
      expect(book.secrets(id).password).toBe('quiet moon')
    }, 20_000)
  })
})

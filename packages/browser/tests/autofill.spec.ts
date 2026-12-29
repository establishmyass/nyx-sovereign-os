import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import { CredentialsVault, PersonalVault, SettingsStore } from '@nyx-os/kernel'
import { CARD_FIELDS, PROFILE_FIELDS, SET_VAULT_FIELD } from '../src/page-scripts.ts'
import { HerBrowser, LoginBook } from '../src/index.ts'
import { startBrowserStandin } from './support/browser-standin.ts'

const dirs: string[] = []
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nyx-autofill-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

class MockInputElement {
  localName: 'input' | 'select' | 'textarea'
  type: string
  name: string
  id: string
  autocomplete: string
  placeholder: string
  maxLength: number
  disabled = false
  readOnly = false
  isConnected = true
  ownerDocument: unknown
  labels: { innerText: string }[]
  options: { value: string; label: string }[]
  events: string[] = []
  private _value = ''

  constructor(spec: {
    localName?: 'input' | 'select' | 'textarea'
    type?: string
    name?: string
    id?: string
    autocomplete?: string
    placeholder?: string
    label?: string
    maxLength?: number
    options?: { value: string; label: string }[]
    ownerDocument: unknown
  }) {
    this.localName = spec.localName ?? 'input'
    this.type = spec.type ?? 'text'
    this.name = spec.name ?? ''
    this.id = spec.id ?? ''
    this.autocomplete = spec.autocomplete ?? ''
    this.placeholder = spec.placeholder ?? ''
    this.maxLength = spec.maxLength ?? -1
    this.labels = spec.label ? [{ innerText: spec.label }] : []
    this.options = spec.options ?? []
    this.ownerDocument = spec.ownerDocument
  }

  get value(): string { return this._value }
  set value(v: string) { this._value = v }
  getAttribute(name: string): string | null { return name === 'aria-label' ? this.labels[0]?.innerText ?? null : null }
  checkVisibility(): boolean { return true }
  getBoundingClientRect(): { width: number; height: number } { return { width: 120, height: 32 } }
  dispatchEvent(ev: { type: string }): boolean { this.events.push(ev.type); return true }
}

function makeSandbox(elements: MockInputElement[], doc: object) {
  class FakeEvent {
    type: string
    constructor(type: string) { this.type = type }
  }
  const valueDescriptor = Object.getOwnPropertyDescriptor(MockInputElement.prototype, 'value')!
  const HTMLInputElement = { prototype: {} }
  const HTMLTextAreaElement = { prototype: {} }
  Object.defineProperty(HTMLInputElement.prototype, 'value', valueDescriptor)
  Object.defineProperty(HTMLTextAreaElement.prototype, 'value', valueDescriptor)
  const sandbox: Record<string, unknown> = {
    document: Object.assign(doc, { querySelectorAll: () => elements }),
    location: { href: 'https://checkout.example/pay', origin: 'https://checkout.example' },
    HTMLInputElement,
    HTMLTextAreaElement,
    Event: FakeEvent,
    WeakSet,
    WeakMap,
  }
  sandbox.globalThis = sandbox
  return sandbox
}

describe('browser vault autofill page scripts & HTTPS guards', () => {
  it('detects and fills card inputs & select dropdowns while recording secret fields in __nyxFilled', () => {
    const doc = {}
    const numberEl = new MockInputElement({ name: 'cardnumber', autocomplete: 'cc-number', ownerDocument: doc })
    const expEl = new MockInputElement({ name: 'exp', autocomplete: 'cc-exp', placeholder: 'MM / YY', ownerDocument: doc })
    const cvcEl = new MockInputElement({ name: 'cvc', autocomplete: 'cc-csc', ownerDocument: doc })
    const holderEl = new MockInputElement({ name: 'holder', autocomplete: 'cc-name', ownerDocument: doc })
    const zipEl = new MockInputElement({ name: 'postal', autocomplete: 'billing postal-code', ownerDocument: doc })
    const sandbox = makeSandbox([numberEl, expEl, cvcEl, holderEl, zipEl], doc)

    const detected = runInNewContext(`(${CARD_FIELDS})()`, sandbox) as { keys: string[] }
    expect(detected.keys.sort()).toEqual(['cvc', 'exp', 'holder', 'number', 'zip'])

    const setFn = runInNewContext(`(${SET_VAULT_FIELD})`, sandbox) as (value: string, isSecret: boolean, alts: string[]) => boolean
    expect(setFn.call(numberEl, '4242424242424242', true, [])).toBe(true)
    expect(setFn.call(cvcEl, '789', true, [])).toBe(true)
    expect(setFn.call(expEl, '08/29', false, [])).toBe(true)
    expect(setFn.call(holderEl, 'Alex Chen', false, [])).toBe(true)
    expect(setFn.call(zipEl, '94107', false, [])).toBe(true)

    expect(numberEl.value).toBe('4242424242424242')
    expect(cvcEl.value).toBe('789')
    expect(expEl.value).toBe('08/29')
    expect(holderEl.value).toBe('Alex Chen')
    expect(zipEl.value).toBe('94107')
    expect(numberEl.events).toEqual(['input', 'change'])
    const filledSet = sandbox.__nyxFilled as WeakSet<object>
    expect(filledSet.has(numberEl)).toBe(true)
    expect(filledSet.has(cvcEl)).toBe(true)
    expect(filledSet.has(holderEl)).toBe(false)
  })

  it('detects and fills contact/shipping profile fields and select options without touching passwords or card inputs', () => {
    const doc = {}
    const pwdEl = new MockInputElement({ type: 'password', name: 'password', ownerDocument: doc })
    const cardEl = new MockInputElement({ name: 'card_number', autocomplete: 'cc-number', ownerDocument: doc })
    const firstEl = new MockInputElement({ name: 'first_name', autocomplete: 'given-name', ownerDocument: doc })
    const lastEl = new MockInputElement({ name: 'last_name', autocomplete: 'family-name', ownerDocument: doc })
    const emailEl = new MockInputElement({ type: 'email', name: 'email', ownerDocument: doc })
    const phoneEl = new MockInputElement({ type: 'tel', name: 'phone', ownerDocument: doc })
    const addr1El = new MockInputElement({ name: 'street', autocomplete: 'address-line1', ownerDocument: doc })
    const cityEl = new MockInputElement({ name: 'city', autocomplete: 'address-level2', ownerDocument: doc })
    const countryEl = new MockInputElement({
      localName: 'select',
      name: 'country',
      autocomplete: 'country',
      options: [{ value: 'CA', label: 'Canada' }, { value: 'US', label: 'United States' }],
      ownerDocument: doc,
    })
    const sandbox = makeSandbox([pwdEl, cardEl, firstEl, lastEl, emailEl, phoneEl, addr1El, cityEl, countryEl], doc)

    const detected = runInNewContext(`(${PROFILE_FIELDS})()`, sandbox) as { keys: string[] }
    expect(detected.keys.sort()).toEqual(['address1', 'city', 'country', 'email', 'firstName', 'lastName', 'phone'])

    const setFn = runInNewContext(`(${SET_VAULT_FIELD})`, sandbox) as (value: string, isSecret: boolean, alts: string[]) => boolean
    expect(setFn.call(countryEl, 'United States', false, [])).toBe(true)
    expect(countryEl.value).toBe('US')
    expect(pwdEl.value).toBe('')
    expect(cardEl.value).toBe('')
  })

  it('refuses payment card and profile autofill on plain HTTP pages and scrubs card PAN from page snapshots', async () => {
    const folder = makeDir()
    const vault = new CredentialsVault({ homeDir: folder, env: {} })
    const settings = new SettingsStore(join(folder, 'settings.json'))
    const logins = new LoginBook(() => vault, () => settings)
    const personalVault = new PersonalVault(() => vault, () => settings)
    personalVault.saveCard({
      label: 'Test Visa',
      holder: 'Sam Rivera',
      number: '4242 4242 4242 4242',
      expMonth: '09',
      expYear: '2029',
      cvc: '321',
    })
    personalVault.saveProfile({ label: 'Personal', fullName: 'Sam Rivera', email: 'sam@example.test' })

    const standin = await startBrowserStandin(join(folder, 'door'), {
      'http://insecure.example/pay': { text: 'Insecure checkout' },
      'https://shop.example/echo': { text: 'Card echo: 4242 4242 4242 4242' },
    })
    const browser = new HerBrowser({
      address: { door: join(folder, 'door') },
      workspace: () => { throw new Error('No files here.') },
      logins,
      personalVault,
    })

    try {
      await browser.open('s1', 'http://insecure.example/pay')
      await expect(browser.fillCard('s1')).rejects.toThrow('HTTPS')
      await expect(browser.fillProfile('s1')).rejects.toThrow('HTTPS')

      await browser.open('s1', 'https://shop.example/echo')
      const view = await browser.look('s1', false)
      expect(view.text).toContain('Card echo: ••••')
      expect(view.text).not.toContain('4242 4242 4242 4242')
    } finally {
      browser.close()
      await standin.close()
    }
  })
})

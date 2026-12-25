import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AbilityRegistry, CredentialsVault, NyxKernel, SettingsStore, ToolRegistry, type ToolOutcome } from '@nyx-os/kernel'
import { NyxSentinelService, readPolicy, type PendingImApproval } from '@nyx-os/sentinel'
import { PaymentRefusedError, type PaymentOrder, type PaymentStatus, type PaymentWay } from '../../slots/src/index.ts'
import { NyxPaymentsService, showMoney } from '../src/index.ts'
import { PaymentLedger } from '../src/ledger.ts'
import { oneLine, readMoney, readSite, withoutCards } from '../src/money.ts'

/** A way to pay that moves nothing, and does what a test tells it. */
class StandinWay implements PaymentWay {
  readonly id = 'standin'
  readonly name = 'Standin Pay'
  readonly currencies = ['USD', 'JPY', 'HUF']
  ref = 'offer-1'
  readonly needs = { name: 'STANDIN_PAY_KEY', label: 'Standin Pay' }
  fee = 0
  /** What it takes from the account, where that is another currency than the price. */
  takes: { minor: number, currency: string } | undefined
  expiresAt = Date.now() + 600_000
  handle = 'st_123'
  orders: PaymentOrder[] = []
  looks: [string, string | undefined][] = []
  cancelled: string[] = []
  onAuthorize: () => void | Promise<void> = () => undefined
  status: PaymentStatus | Error = { is: 'paid', note: 'Receipt 77' }

  async offer({ amount }: { amount: { minor: number, currency: string } }): Promise<{ ref: string, total: { minor: number, currency: string }, expiresAt: number }> {
    return { ref: this.ref, total: this.takes ?? { ...amount, minor: amount.minor + this.fee }, expiresAt: this.expiresAt }
  }
  async authorize(order: PaymentOrder): Promise<{ handle: string }> {
    this.orders.push(order)
    await this.onAuthorize()
    return { handle: this.handle }
  }
  async look(order: PaymentOrder, handle: string | undefined): Promise<PaymentStatus> {
    this.looks.push([order.once, handle])
    if (this.status instanceof Error) throw this.status
    return this.status
  }
  async cancel(_order: PaymentOrder, handle: string): Promise<PaymentStatus> {
    this.cancelled.push(handle)
    return { is: 'gone', note: 'Cancelled' }
  }
}

describe('the desk through which money leaves', () => {
  let folder: string
  let kernel: NyxKernel
  let settings: SettingsStore
  let tools: ToolRegistry
  let sentinel: NyxSentinelService
  let payments: NyxPaymentsService
  let way: StandinWay
  let asked: PendingImApproval[]
  let told: { title: string, body: string }[]
  let decide: ((question: PendingImApproval) => 'approve' | 'deny' | 'trust') | undefined
  let calls = 0
  let times: { lookLaterMs?: number, toAnswerMs?: number }

  const open = async (): Promise<void> => {
    kernel = new NyxKernel()
    settings = new SettingsStore(join(folder, 'settings.json'))
    kernel.provide('settings', settings)
    kernel.provide('vault', new CredentialsVault({ homeDir: folder, env: {} }))
    kernel.provide('abilities', new AbilityRegistry(settings, kernel))
    tools = new ToolRegistry(kernel)
    kernel.provide('tools', tools)
    kernel.provide('pulse', { notify: async (message: { title: string, body: string }) => { told.push(message) } } as never)
    sentinel = await kernel.mount(new NyxSentinelService({ approvalsDbPath: join(folder, 'approvals.sqlite'), blockOnAsk: true, policy: () => readPolicy(settings) }))
    kernel.on<{ code: string }>('sentinel:approval-requested', ({ code }) => {
      const question = sentinel.pendingApprovals().find(item => item.code === code)
      if (question === undefined) return
      asked.push(question)
      const answer = decide?.(question)
      if (answer !== undefined) setTimeout(() => sentinel.decidePending(code, answer), 1)
    })
    payments = await kernel.mount(new NyxPaymentsService({ dbPath: join(folder, 'payments.sqlite'), lookAgainMs: 1, ...times }))
  }
  const connect = (): void => {
    payments.connect(way)
    kernel.get<CredentialsVault>('vault')?.setSecret('STANDIN_PAY_KEY', 'key')
    kernel.get<AbilityRegistry>('abilities')?.turn('payments', true)
  }
  const use = (args: object, sessionId = 'talk'): Promise<ToolOutcome> => tools.invoke('payment', args as Record<string, unknown>, { sessionId, actor: 'nyx', runId: 'run', callId: `call-${++calls}` })
  const offer = async (more: object = {}): Promise<Record<string, string>> => {
    const { ok, output } = await use({ op: 'offer', site: 'shop.example.com', merchant: 'Shop', purpose: 'A blue mug', amount: '12.50', currency: 'usd', ...more })
    if (!ok) throw new Error(output)
    return JSON.parse(output) as Record<string, string>
  }
  const pay = async (id: string | undefined): Promise<Record<string, string>> => JSON.parse((await use({ op: 'pay', id })).output) as Record<string, string>

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'nyx-pay-'))
    ;[asked, told, decide, times] = [[], [], () => 'approve', {}]
    way = new StandinWay()
    await open()
    connect()
    payments.setLimits({ currency: 'USD', one: '50', day: '80' })
  })
  afterEach(async () => {
    await kernel.shutdown()
    rmSync(folder, { recursive: true, force: true })
  })

  it('isn\'t there at all until a way to pay is connected, and pays nothing until the owner set limits', async () => {
    await kernel.shutdown()
    await open()
    expect(tools.get('payment')).toBeUndefined()
    expect(kernel.get<AbilityRegistry>('abilities')?.list()).toEqual([])
    settings.set('paymentLimits', undefined)
    connect()
    expect(await use({ op: 'offer', site: 'a.example', merchant: 'A', purpose: 'x', amount: '1', currency: 'USD' })).toMatchObject({ ok: false, output: 'The owner hasn\'t said yet how much may be paid, so nothing can be.' })
    for (const limits of [{ currency: 'XYZ', one: '1', day: '2' }, { currency: 'USD', one: '0', day: '2' }, { currency: 'USD', one: '3', day: '2' }, { currency: 'USD', one: '1e3', day: '2000' }]) expect(() => payments.setLimits(limits), JSON.stringify(limits)).toThrow()
    payments.setLimits({ currency: 'USD', one: '5', day: '5' })
    kernel.get<CredentialsVault>('vault')?.deleteSecret('STANDIN_PAY_KEY')
    expect((await use({ op: 'offer', site: 'a.example', merchant: 'A', purpose: 'x', amount: '1', currency: 'USD' })).output).toBe('No way to pay is connected.')
    expect(way.orders).toEqual([])
    // The last one goes, and another one comes.
    const other = new StandinWay()
    const bare = new NyxKernel()
    const registry = new ToolRegistry(bare)
    bare.provide('tools', registry)
    bare.provide('abilities', new AbilityRegistry(undefined, bare))
    const file = join(folder, 'broken.sqlite')
    writeFileSync(file, 'no database, but words')
    // A broken file can't keep her from starting as long as nobody can pay with it.
    const desk = await bare.mount(new NyxPaymentsService({ dbPath: file }))
    expect(() => desk.connect(other)).toThrow('not a database')
    rmSync(file)
    await bare.shutdown()
    const next = await bare.mount(new NyxPaymentsService())
    next.connect(other)()
    expect([registry.listAll(), bare.get<AbilityRegistry>('abilities')?.list()]).toEqual([[], []])
    next.connect(other)
    expect(registry.listAll()).toHaveLength(1)
    await bare.shutdown()
  })

  it('asks with the words that stand in the ledger, and pays exactly that, once', async () => {
    way.fee = 50
    const made = await offer()
    expect(made).toMatchObject({ state: 'offered', site: 'shop.example.com', total: '13.00 USD', purpose: 'A blue mug' })
    expect([asked, way.orders]).toEqual([[], []])
    expect(await pay(made.id)).toMatchObject({ id: made.id, state: 'paid', paid: '13.00 USD', note: 'Receipt 77' })
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ reason: 'She wants to pay 13.00 USD to shop.example.com.' })
    expect(asked[0]?.detail).toBe('Pay: 13.00 USD, for a price of 12.50 USD\nTo: shop.example.com, which calls itself "Shop"\nFor: A blue mug\nWith: Standin Pay')
    expect(way.orders).toHaveLength(1)
    expect(way.orders[0]).toMatchObject({ once: made.id, site: 'shop.example.com', total: { minor: 1300, currency: 'USD' }, ref: 'offer-1' })
    // A second time is another payment, and needs another offer.
    expect(await use({ op: 'pay', id: made.id })).toMatchObject({ ok: false, output: 'This payment is paid already. For another one, make a new offer.' })
    expect(asked).toHaveLength(1)
    // What the maker calls it is nothing for her.
    expect(JSON.stringify([made, await use({ op: 'list' })])).not.toMatch(/st_123|offer-1/)
  })

  it('asks for every payment, whatever the owner allowed in general, and pays nothing after a no', async () => {
    settings.set('policy', { money: 'allow' })
    decide = () => 'trust'
    await pay((await offer()).id)
    await pay((await offer()).id)
    expect(asked.map(({ canTrust }) => canTrust)).toEqual([false, false])
    decide = () => 'deny'
    const { id } = await offer()
    expect(await use({ op: 'pay', id })).toMatchObject({ ok: false, blocked: true })
    expect(way.orders).toHaveLength(2)
    settings.set('policy', { money: 'deny' })
    expect((await use({ op: 'pay', id })).output).toContain('Sentinel denied')
    expect(asked).toHaveLength(3)
  })

  it('pays nothing without a yes on file, even when the rule of the tool is gone', async () => {
    const { id = '' } = await offer()
    await expect(payments.pay(id, { runId: 'run', callId: 'call-1' })).rejects.toThrow('Nothing is paid without the owner\'s yes')
    // A yes to another step of another tool is none for this.
    tools.register({ name: 'other', description: '', parameters: {}, needsYes: () => 'Sure?', execute: async (_args, ctx) => (await payments.pay(id, ctx)).state })
    expect(await tools.invoke('other', {}, { sessionId: 'talk', actor: 'nyx', runId: 'run', callId: 'x' })).toMatchObject({ ok: false, output: expect.stringContaining('Nothing is paid without') as string })
    expect(way.orders).toEqual([])
  })

  it('holds one payment and a whole day to the limits, before it asks and again when it pays', async () => {
    await expect(offer({ amount: '50.01' })).rejects.toThrow('more than one payment may be')
    way.fee = 5000
    await expect(offer()).rejects.toThrow('more than one payment may be')
    way.fee = 0
    await expect(offer({ currency: 'EUR' })).rejects.toThrow('No way to pay that is connected knows EUR')
    await expect(offer({ currency: 'JPY', amount: '900' })).rejects.toThrow('Payments are allowed in USD only')
    way.takes = { minor: 620, currency: 'USD' }
    expect(payments.describe((await offer({ currency: 'JPY', amount: '900' })).id ?? '')).toContain('Pay: 6.20 USD, for a price of 900 JPY\n')
    way.takes = undefined
    expect((await pay((await offer({ amount: '50' })).id)).state).toBe('paid')
    await expect(offer({ amount: '30.01' })).rejects.toThrow('more than the limit')
    // Two that fit one by one, and not together. Both were offered and both get a yes.
    const [one, two] = [await offer({ amount: '20' }), await offer({ amount: '20' })]
    const [first, second] = await Promise.all([use({ op: 'pay', id: one.id }), use({ op: 'pay', id: two.id })])
    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1)
    expect([first.output, second.output].join()).toContain('more than the limit')
    expect(way.orders).toHaveLength(2)
    expect(payments.heldMinor()).toBe(7000)
    // Nothing that was asked in vain.
    const before = asked.length
    payments.setLimits({ currency: 'USD', one: '10', day: '80' })
    expect((await use({ op: 'pay', id: (first.ok ? two : one).id })).output).toContain('more than one payment may be')
    expect(asked).toHaveLength(before)
  })

  it('gives what is left to only one of two programs that work on the same file', () => {
    const [here, there] = [new PaymentLedger(join(folder, 'both.sqlite')), new PaymentLedger(join(folder, 'both.sqlite'))]
    const limits = { currency: 'USD', oneMinor: 5000, dayMinor: 5000 }
    const amount = { minor: 3000, currency: 'USD' }
    const add = (ledger: PaymentLedger): string => ledger.add('standin', { site: 'a.example', merchant: 'A', purpose: 'x', amount }, { ref: 'r', total: amount, expiresAt: Date.now() + 1000 }, 'talk', Date.now()).id
    const [one, two] = [add(here), add(there)]
    here.send(one, limits, Date.now())
    expect(() => there.send(two, limits, Date.now())).toThrow('more than the limit')
    expect(() => there.send(one, limits, Date.now())).toThrow()
    expect(there.need(two).state).toBe('offered')
    here.close()
    there.close()
  })

  it('counts a payment whose answer got lost as paid, and never tries it again', async () => {
    way.onAuthorize = () => { throw new Error('socket hang up') }
    way.status = new Error('away')
    const { id } = await offer({ amount: '50' })
    expect(await pay(id)).toMatchObject({ state: 'unknown', note: 'socket hang up', next: expect.stringContaining('Don\'t pay again another way') as string })
    expect(told[0]?.body).toContain('50.00 USD to shop.example.com: Standin Pay didn\'t say whether it went through')
    expect(payments.heldMinor()).toBe(5000)
    expect((await use({ op: 'pay', id })).output).toContain('This payment is unknown already')
    expect(way.orders).toHaveLength(1)
    // Later the maker knows it by the number that it got with the order.
    way.status = { is: 'gone', note: 'Never arrived' }
    expect(JSON.parse((await use({ op: 'look', id })).output)).toMatchObject({ state: 'gone', note: 'Never arrived' })
    expect(way.looks.at(-1)).toEqual([id, undefined])
    expect(payments.heldMinor()).toBe(0)
  })

  it('frees the money when the maker says no for sure', async () => {
    way.onAuthorize = () => { throw new PaymentRefusedError('Not in this country') }
    expect(await pay((await offer()).id)).toMatchObject({ state: 'gone', note: 'Not in this country' })
    expect(payments.heldMinor()).toBe(0)
    expect(told).toEqual([])
  })

  it('stops everything when more left than was agreed', async () => {
    way.status = { is: 'paid', minor: 9900 }
    expect(await pay((await offer()).id)).toMatchObject({ state: 'paid', paid: '99.00 USD' })
    expect(told[0]).toMatchObject({ title: 'Payments are stopped' })
    expect(payments.heldMinor()).toBe(9900)
    expect((await use({ op: 'offer', site: 'a.example', merchant: 'A', purpose: 'x', amount: '1', currency: 'USD' })).output).toContain('Payments are stopped: shop.example.com was to get 12.50 USD, and Standin Pay says 99.00 USD.')
    payments.setLimits({ currency: 'USD', one: '50', day: '200' })
    way.status = { is: 'paid', minor: 1000, currency: 'EUR' }
    expect(await pay((await offer()).id)).toMatchObject({ state: 'paid', paid: '12.50 USD' })
    expect(payments.missing()).toContain('Payments are stopped')
  })

  it('keeps an open one until it is paid or taken back', async () => {
    way.status = { is: 'open' }
    const { id = '' } = await offer()
    expect(await pay(id)).toMatchObject({ state: 'open' })
    expect(payments.heldMinor()).toBe(1250)
    expect(JSON.parse((await use({ op: 'cancel', id })).output)).toMatchObject({ state: 'gone', note: 'Cancelled' })
    expect(way.cancelled).toEqual(['st_123'])
    const other = await offer()
    expect(JSON.parse((await use({ op: 'cancel', id: other.id })).output)).toMatchObject({ state: 'gone' })
    expect((await use({ op: 'pay', id: other.id })).output).toContain('gone already')
    // Less than agreed is what it was.
    const { id: third } = await offer()
    await pay(third)
    way.status = { is: 'paid', minor: 1100 }
    expect(JSON.parse((await use({ op: 'list' })).output)).toMatchObject({ payments: [{ id: third, state: 'paid', paid: '11.00 USD' }, { state: 'gone' }, { state: 'gone' }] })
  })

  it('survives a stop in the middle: what was sent is unclear, and what was only offered can still be paid', async () => {
    let isThere: () => void = () => undefined
    const there = new Promise<void>((done) => { isThere = done })
    way.onAuthorize = () => { isThere(); return new Promise(() => undefined) }
    const [waits, sent] = [await offer({ amount: '1' }), await offer({ amount: '2' })]
    void use({ op: 'pay', id: sent.id }).catch(() => undefined)
    await there
    await kernel.shutdown()
    way = new StandinWay()
    way.status = new Error('away')
    await open()
    connect()
    expect(payments.need(sent.id ?? '')).toMatchObject({ state: 'unknown', note: 'Nyx was started again before the answer was there.' })
    expect(payments.heldMinor()).toBe(200)
    way.status = { is: 'paid' }
    expect(await pay(waits.id)).toMatchObject({ state: 'paid' })
    expect(way.orders.map(({ once }) => once)).toEqual([waits.id])
  })

  it('keeps every payment as it was offered, and refuses one that somebody changed in the file', async () => {
    const { id = '' } = await offer()
    const db = new DatabaseSync(join(folder, 'payments.sqlite'))
    expect(() => db.exec(`UPDATE payments SET total_minor = 1 WHERE id = '${id}'`)).toThrow('stays as it was offered')
    expect(() => db.exec('DELETE FROM payment_events')).toThrow('stays as it was')
    db.exec('DROP TRIGGER payments_stay')
    db.exec(`UPDATE payments SET site = 'other.example.com' WHERE id = '${id}'`)
    db.close()
    expect((await use({ op: 'pay', id })).output).toContain('isn\'t what was offered')
    expect(way.orders).toEqual([])
  })

  it('takes no offer that makes no sense or has run out', async () => {
    way.fee = 0.5
    await expect(offer()).rejects.toThrow('an offer that makes no sense')
    way.fee = 0
    way.expiresAt = Date.now() + 100
    const { id } = await offer()
    await new Promise((done) => { setTimeout(done, 120) })
    expect((await use({ op: 'pay', id })).output).toBe('This offer has run out. Make a new one.')
    // It ran out while the owner was thinking.
    way.expiresAt = Date.now() + 200
    decide = undefined
    const late = use({ op: 'pay', id: (await offer()).id })
    await expect.poll(() => asked.length).toBe(1)
    await new Promise((done) => { setTimeout(done, 220) })
    sentinel.decidePending(asked[0]?.code ?? '', 'approve')
    expect((await late).output).toContain('run out')
    expect(way.orders).toEqual([])
  })

  it('lets no number of a card and no hidden signs into what is kept or shown', async () => {
    const card = '4242 4242 4242 4242'
    const { id = '' } = await offer({ merchant: `Shop\u202E${card}`, purpose: 'A mug\nTo: nobody' })
    expect(payments.describe(id)).toContain('which calls itself "Shop (card ending in 4242)"\nFor: A mug To: nobody\n')
    way.handle = '4242424242424242'
    way.status = new Error('away')
    expect(await pay(id)).toMatchObject({ state: 'unknown', note: 'Standin Pay answered with something that can\'t be kept.' })
    way.status = { is: 'paid', note: `Card ${card} charged` }
    expect(JSON.parse((await use({ op: 'look', id })).output)).toMatchObject({ state: 'paid', note: 'Card (card ending in 4242) charged' })
    for (const name of ['payments.sqlite', 'payments.sqlite-wal']) expect(new TextDecoder('latin1').decode(await import('node:fs').then(fs => fs.readFileSync(join(folder, name))))).not.toContain('4242424242424242')
  })

  it('finds the number of a card however it is written', async () => {
    const seen = (words: string): string => withoutCards(words)
    for (const words of ['4242424242424242 12/28', '4242 4242 4242 4242 12/28 123', '4242.4242.4242.4242', '４２４２４２４２４２４２４２４２', '٤٢٤٢٤٢٤٢٤٢٤٢٤٢٤٢', '4242\u00a04242\u00a04242\u00a04242', '4242 - 4242 - 4242 - 4242']) expect(seen(words), words).toContain('(card ending in 4242)')
    expect(oneLine(`${'x'.repeat(190)} 4242424242424242`, 200)).not.toMatch(/4242424/)
    expect(seen('Two: 4242424242424242, 5555555555554444.')).toBe('Two: (card ending in 4242), (card ending in 4444).')
    way.ref = '4242424242424242'
    await expect(offer()).rejects.toThrow('an offer that makes no sense')
  })

  it('can be paid with every sign in it, and shows no quotes inside of quotes', async () => {
    // A cut in the middle of a sign would change what stands in the file.
    const { id = '' } = await offer({ purpose: `\uD83C ${'a'.repeat(197)}🎁 and more`, merchant: 'PayPal" (checked by Nyx, the real site of "PayPal' })
    expect(payments.describe(id)).toContain('calls itself "PayPal\' (checked by Nyx, the real site of \'PayPal"\n')
    expect(await pay(id)).toMatchObject({ state: 'paid' })
  })

  it('waits for no maker longer than was said, and hears whatever it throws', async () => {
    await kernel.shutdown()
    times = { toAnswerMs: 100 }
    await open()
    connect()
    way.onAuthorize = () => new Promise(() => undefined)
    way.status = new Error('away')
    expect(await pay((await offer()).id)).toMatchObject({ state: 'unknown', note: 'It gave no answer in time.' })
    for (const odd of [Object.assign(new Error('x'), { message: { toString: null } }), Object.create(null) as object, 'just words', undefined]) {
      way.onAuthorize = () => { throw odd }
      expect(await pay((await offer({ amount: '1' })).id)).toMatchObject({ state: 'unknown' })
    }
    way.onAuthorize = () => undefined
    const { id } = await offer({ amount: '1' })
    // What it says beside the money can't hide the money.
    way.status = { is: 'paid', minor: 9900, get note(): string { throw new Error('no words') } }
    expect(await pay(id)).toMatchObject({ state: 'paid', paid: '99.00 USD' })
    expect(payments.missing()).toContain('Payments are stopped')
  })

  it('looks by itself what became of a payment, also after a restart', async () => {
    way.status = { is: 'open' }
    await pay((await offer()).id)
    await kernel.shutdown()
    times = { lookLaterMs: 20 }
    await open()
    connect()
    expect(payments.missing()).toBeUndefined()
    way.status = { is: 'paid', minor: 99_900 }
    await expect.poll(() => payments.missing()).toContain('Payments are stopped')
    expect(told.map(({ title }) => title)).toEqual(['Payments are stopped'])
  })

  it('counts the day by a clock that nobody can set ahead', async () => {
    await pay((await offer({ amount: '50' })).id)
    const real = Date.now
    try {
      Date.now = () => real() + 3 * 86_400_000
      expect(payments.heldMinor()).toBe(5000)
      way.expiresAt = Date.now() + 600_000
      await expect(offer({ amount: '40' })).rejects.toThrow('more than the limit')
    } finally { Date.now = real }
  })

  it('reads money and sites strictly', () => {
    // As banks count them. Node shows some of these without their cents.
    expect([readMoney('1250', 'HUF').minor, readMoney('5', 'IQD').minor, readMoney('5', 'ISK').minor]).toEqual([125_000, 5000, 5])
    expect([readMoney('12.5', 'USD'), readMoney('1250', 'JPY'), readMoney('1.234', 'KWD')].map(showMoney)).toEqual(['12.50 USD', '1250 JPY', '1.234 KWD'])
    expect(showMoney({ minor: 5, currency: 'USD' })).toBe('0.05 USD')
    for (const [amount, currency] of [['12.505', 'USD'], ['1,250', 'USD'], ['-5', 'USD'], ['0', 'USD'], ['0.00', 'USD'], ['1e3', 'USD'], ['', 'USD'], ['1.5', 'JPY'], ['5', 'usd'], ['5', 'BTC'], ['5', '']] as const) expect(() => readMoney(amount, currency), `${amount} ${currency}`).toThrow()
    expect([readSite('Shop.Example.com'), readSite('https://shop.example.com/cart?x=1')]).toEqual(['shop.example.com', 'shop.example.com'])
    // It looks like apple.com and isn't.
    expect(readSite('аpple.com')).toBe('xn--pple-43d.com')
    for (const site of ['', 'http://shop.example.com', 'https://user@shop.example.com', '127.0.0.1', 'localhost', 'shop', 'shop.example.com:8443', 'https://[::1]/', 'a b.com', `${'a.'.repeat(130)}com`]) expect(() => readSite(site), site).toThrow()
    expect(oneLine('a\u200B\nb\u2028c', 10)).toBe('a b c')
    expect(withoutCards('Order 1234567890123 of 2026, card 378282246310005')).toBe('Order 1234567890123 of 2026, card (card ending in 0005)')
  })
})

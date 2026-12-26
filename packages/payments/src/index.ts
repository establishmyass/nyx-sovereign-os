/**
 * @nyx-os/payments — The desk through which money leaves: an offer first, then the owner's yes to exactly that, then one
 * attempt. It has no way to pay of its own. Until one is connected, she has no tool for it and the app shows nothing.
 * @module @nyx-os/payments
 */

import { setTimeout as wait } from 'node:timers/promises'
import { BaseNyxService, Slot, answered, offerAbility, readSlotOrder, type CredentialsVault, type Disposer, type NyxToolCallContext, type SettingsStore, type ToolRegistry } from '@nyx-os/kernel'
import type { NyxPulseService } from '@nyx-os/pulse'
import type { NyxSentinelService } from '@nyx-os/sentinel'
import { PAYMENTS_SLOT, PaymentRefusedError, type PaymentStatus, type PaymentWay } from '@nyx-os/slots'
import { PaymentLedger, printOf, type Payment, type PaymentLimits } from './ledger.ts'
import { isMoney, oneLine, readMoney, readSite, showMoney, withoutCards, whole, wordsOf } from './money.ts'
import { createPaymentTools } from './tools.ts'

export type { Payment, PaymentLimits, PaymentState } from './ledger.ts'
export { showMoney } from './money.ts'

const LIMITS = 'paymentLimits'
/** Why nothing is paid any more, until the owner sets the limits again. */
const STOPPED = 'paymentsStopped'
const TO_ANSWER_MS = 60_000
const LONGEST_OFFER_MS = 24 * 3_600_000
const LOOKS = 3
const [MINUTE, HOUR, DAY] = [60_000, 3_600_000, 86_400_000] as const
/** How long to leave a payment alone, by how old it is. After a month only the owner can find out more. */
const quietFor = (age: number): number => age < HOUR ? MINUTE : age < DAY ? 15 * MINUTE : age < 30 * DAY ? 6 * HOUR : Number.POSITIVE_INFINITY
const NO_LIMITS = 'The owner hasn\'t said yet how much may be paid, so nothing can be.'

export interface NyxPaymentsOptions {
  readonly dbPath?: string
  /** Between two looks at a payment that is on its way. */
  readonly lookAgainMs?: number
  /** How often it looks whether a payment without an end has one now. */
  readonly lookLaterMs?: number
  /** How long a way to pay may take for an answer. */
  readonly toAnswerMs?: number
}

/** What a maker calls something by. It is kept, so it can't be the number of a card. */
const isPlain = (name: unknown): name is string => typeof name === 'string' && name !== '' && name.length <= 500 && whole(name) === name && withoutCards(name) === name
/** What it says beside, which must never stand in the way of what it says about the money. */
const noteOf = (status: PaymentStatus): string => { try { return wordsOf(status.note) } catch { return '' } }

export interface WantedPayment {
  readonly site: string
  readonly merchant: string
  readonly purpose: string
  readonly amount: string
  readonly currency: string
}

export class NyxPaymentsService extends BaseNyxService {
  private readonly options: NyxPaymentsOptions
  private readonly slot: Slot<PaymentWay>
  /** Her tool and the owner's switch, as long as there is a way to pay. */
  private offered: Disposer[] = []
  private ledger: PaymentLedger | undefined
  private timer: NodeJS.Timeout | undefined
  private readonly lookedAt = new Map<string, number>()
  /** A clock that nobody can set, and what the other one said when this began. When that one jumps ahead, the day isn't over. */
  private readonly began = { wall: Date.now(), steady: performance.now() }

  constructor(options: NyxPaymentsOptions = {}) {
    super('payments')
    this.options = options
    this.slot = new Slot<PaymentWay>({
      id: PAYMENTS_SLOT, secret: name => this.kernelRef?.get<CredentialsVault>('vault')?.resolve(name), order: () => readSlotOrder(this.settings, PAYMENTS_SLOT),
    })
  }

  private get settings(): SettingsStore | undefined { return this.kernelRef?.get<SettingsStore>('settings') }
  private get on(): PaymentLedger {
    if (this.kernelRef === undefined) throw new Error('Nothing can be paid, because Nyx is not running.')
    // A file that nobody needs yet can't keep her from starting.
    this.ledger ??= new PaymentLedger(this.options.dbPath ?? ':memory:')
    return this.ledger
  }

  override stop(): void {
    this.takeAway()
    super.stop()
    this.ledger?.close()
    this.ledger = undefined
  }
  private takeAway(): void {
    clearInterval(this.timer)
    while (this.offered.length > 0) this.offered.pop()?.()
  }

  /** Connect a way to pay. With the first one, she gets the tool, and the owner the switch for it. */
  connect(way: PaymentWay): Disposer {
    const kernel = this.kernelRef
    if (kernel === undefined) throw new Error('Nyx is not running.')
    const isFirst = this.slot.makers.length === 0
    const takeOut = this.slot.fill(way)
    if (isFirst) {
      // Nobody heard the answer. It may have been a yes, so it counts as spent and isn't tried again.
      for (const { id, state } of this.on.open()) if (state === 'sent') this.on.become(id, 'unknown', Date.now(), { note: 'Nyx was started again before the answer was there.' })
      this.timer = setInterval(() => { void this.lookLater() }, this.options.lookLaterMs ?? MINUTE)
      this.timer.unref()
      this.offered.push(offerAbility(kernel, {
        id: 'payments', order: 94, name: 'Payments', startsOff: true, about: 'Pays for something once, after you said yes to the shop, the sum and what it is for.',
        tools: /^payment$/, words: /\b(?:pay|buy|purchase|order)\b|付款|支付|购买/i, slots: [this.slot],
      }))
      const tools = kernel.get<ToolRegistry>('tools')
      if (tools !== undefined) this.offered.push(...createPaymentTools(this).map(tool => tools.register(tool)))
    }
    return () => { takeOut(); if (this.slot.makers.length === 0) this.takeAway() }
  }

  /** Since when payments count for the day, going by the steady clock. */
  private get since(): number { return Date.now() - DAY - Math.max(0, Date.now() - this.began.wall - (performance.now() - this.began.steady)) }

  // What the owner allows.

  get limits(): PaymentLimits | undefined {
    const saved = this.settings?.get(LIMITS) as Partial<PaymentLimits> | undefined
    const { currency = '', oneMinor = 0, dayMinor = 0 } = saved ?? {}
    return isMoney({ minor: oneMinor, currency }) && isMoney({ minor: dayMinor, currency }) ? { currency, oneMinor, dayMinor } : undefined
  }

  /** Only the owner calls this. It also lets payments go on after they were stopped. */
  setLimits({ currency, one, day }: { readonly currency: string, readonly one: string, readonly day: string }): PaymentLimits {
    const [{ minor: oneMinor }, { minor: dayMinor }] = [readMoney(one, currency), readMoney(day, currency)]
    if (dayMinor < oneMinor) throw new Error('A whole day can\'t have less than one payment.')
    this.settings?.set(LIMITS, { currency, oneMinor, dayMinor })
    this.settings?.set(STOPPED, '')
    return { currency, oneMinor, dayMinor }
  }

  /** Why nothing can be paid now, or why this very payment can't. */
  missing(id?: string): string | undefined {
    const stopped = this.settings?.get(STOPPED)
    if (typeof stopped === 'string' && stopped !== '') return `Payments are stopped: ${stopped} The owner looks at it and sets the limits again to go on.`
    const { limits } = this
    if (limits === undefined) return NO_LIMITS
    if (this.slot.ready.length === 0) return 'No way to pay is connected.'
    if (id === undefined) return undefined
    const payment = this.on.get(id)
    if (payment === undefined) return `There is no payment "${id}". Make an offer first.`
    if (payment.state !== 'offered') return `This payment is ${payment.state} already. For another one, make a new offer.`
    if (payment.expiresAt <= Date.now()) return 'This offer has run out. Make a new one.'
    try { this.on.checkRoom(payment.order.total, limits, Date.now(), this.since) } catch (error) { return error instanceof Error ? error.message : String(error) }
    return undefined
  }

  // One payment, from the offer to its end.

  /** Ask a way to pay what it would do. Nothing is paid, and nothing is held. */
  async offer(wanted: WantedPayment, sessionId: string): Promise<Payment> {
    const { limits } = this
    const why = this.missing()
    if (why !== undefined || limits === undefined) throw new Error(why ?? NO_LIMITS)
    const amount = readMoney(wanted.amount, wanted.currency)
    const purchase = { site: readSite(wanted.site), merchant: oneLine(wanted.merchant, 80).replaceAll('"', '\''), purpose: oneLine(wanted.purpose, 200), amount }
    if (purchase.merchant === '' || purchase.purpose === '') throw new Error('Say who gets the money and what it is for. The owner reads both.')
    // A price in another currency can only be held against the limits once somebody says what it comes to.
    if (amount.currency === limits.currency) this.on.checkRoom(amount, limits, Date.now(), this.since)
    const way = this.slot.ready.find(({ currencies }) => currencies.includes(amount.currency))
    if (way === undefined) throw new Error(`No way to pay that is connected knows ${amount.currency}.`)
    const { ref, total, expiresAt } = await this.ask(signal => way.offer(purchase, signal))
    if (!isPlain(ref) || !isMoney(total) || !Number.isFinite(expiresAt)) throw new Error(`${way.name} made an offer that makes no sense.`)
    const now = Date.now()
    const payment = this.on.add(way.id, purchase, { ref, total, expiresAt: Math.floor(Math.min(expiresAt, now + LONGEST_OFFER_MS)) }, sessionId, now)
    this.on.checkRoom(total, limits, now, this.since)
    return payment
  }

  /** The words for the owner. Everything in them stands in the ledger, and none of it comes from the call that asks. */
  describe(id: string): string | undefined {
    const payment = this.ledger?.get(id)
    if (payment === undefined) return undefined
    const { site, merchant, purpose, amount, total } = payment.order
    const isMore = amount.currency !== total.currency || amount.minor !== total.minor
    return `Pay: ${showMoney(total)}${isMore ? `, for a price of ${showMoney(amount)}` : ''}\nTo: ${site}, which calls itself "${merchant}"\nFor: ${purpose}\nWith: ${this.nameOf(payment.way)}`
  }

  /**
   * Pay an offer that the owner said yes to, in this very step. There is one attempt. When its answer gets lost, the
   * payment counts as paid until the maker says something else.
   */
  async pay(id: string, step: Pick<NyxToolCallContext, 'runId' | 'callId'>): Promise<Payment> {
    const { limits } = this
    const why = this.missing(id)
    if (why !== undefined || limits === undefined) throw new Error(why ?? NO_LIMITS)
    // The question belongs to the shield. This only makes sure that it was asked, whatever a rule somewhere says.
    if (this.kernelRef?.get<NyxSentinelService>('sentinel')?.hasYes(step, 'payment') !== true) throw new Error('Nothing is paid without the owner\'s yes to this very payment.')
    const { order, way: wayId, expiresAt } = this.on.need(id)
    if (printOf(wayId, order, expiresAt) !== order.approved) throw new Error('This payment isn\'t what was offered, so nothing is paid.')
    const way = this.wayOf(wayId)
    this.on.send(id, limits, Date.now(), this.since)
    try {
      const { handle } = await this.ask(signal => way.authorize(order, signal))
      if (isPlain(handle)) this.on.become(id, 'open', Date.now(), { handle })
      else this.on.become(id, 'unknown', Date.now(), { note: `${way.name} answered with something that can't be kept.` })
    } catch (error) {
      const words = wordsOf(error)
      if (error instanceof PaymentRefusedError) return this.on.become(id, 'gone', Date.now(), { note: words })
      this.on.become(id, 'unknown', Date.now(), { note: words })
    }
    for (let i = 0; i < LOOKS && this.on.need(id).state !== 'paid'; i += 1) {
      if (i > 0) await wait(this.options.lookAgainMs ?? 2000)
      if (this.ledger === undefined) throw new Error('Nyx is stopping. The payment is on file.')
      if ((await this.look(id)).state === 'gone') break
    }
    const payment = this.on.need(id)
    if (payment.state === 'unknown') this.tell('A payment is unclear', `${showMoney(order.total)} to ${order.site}: ${way.name} didn't say whether it went through. It counts as paid until that is clear, and Nyx doesn't try it again.`)
    return payment
  }

  /** Look what became of a payment. */
  async look(id: string): Promise<Payment> {
    const payment = this.on.need(id)
    if (payment.state !== 'open' && payment.state !== 'unknown') return payment
    this.lookedAt.set(id, Date.now())
    try {
      return this.hear(this.on.need(id), await this.ask(signal => this.wayOf(payment.way).look(payment.order, payment.handle || undefined, signal)))
    } catch { return this.on.need(id) }
  }

  /** Those that wait the longest for a look come first. */
  private waiting(): Payment[] { return this.on.open().filter(({ state }) => state !== 'sent').toSorted((a, b) => (this.lookedAt.get(a.id) ?? 0) - (this.lookedAt.get(b.id) ?? 0)) }

  private isLooking = false
  /** Nobody has to ask what became of a payment. More than was agreed is noticed, also when it comes late. */
  private async lookLater(): Promise<void> {
    if (this.isLooking) return
    this.isLooking = true
    try {
      const now = Date.now()
      for (const { id } of this.waiting().filter(payment => now - (this.lookedAt.get(payment.id) ?? 0) >= Math.min(quietFor(now - payment.at), this.options.lookLaterMs ?? Number.POSITIVE_INFINITY) && now - payment.at < 30 * DAY).slice(0, 5)) {
        if (this.kernelRef === undefined) return
        const { state } = await this.look(id)
        if (state === 'paid' || state === 'gone') this.lookedAt.delete(id)
      }
    } finally { this.isLooking = false }
  }

  /** Ask a maker, and wait no longer than was said, whether it listens to that or not. */
  private ask<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = AbortSignal.timeout(this.options.toAnswerMs ?? TO_ANSWER_MS)
    return answered(Promise.resolve().then(() => work(signal)), signal)
  }

  async cancel(id: string): Promise<Payment> {
    const payment = this.on.need(id)
    if (payment.state === 'offered') return this.on.become(id, 'gone', Date.now(), { note: 'Taken back before it was paid.' })
    if (payment.state !== 'open') return this.look(id)
    const said = await this.ask(signal => this.wayOf(payment.way).cancel(payment.order, payment.handle, signal))
    return this.hear(this.on.need(id), said)
  }

  /** The latest payments, and a fresh look at those whose end isn't known. */
  async list(): Promise<Payment[]> {
    for (const { id } of this.waiting().slice(0, 5)) await this.look(id)
    return this.on.list()
  }
  need(id: string): Payment { return this.on.need(id) }
  heldMinor(): number { return this.on.heldMinor(Date.now(), this.since) }
  nameOf(wayId: string): string { return this.slot.makers.find(({ id }) => id === wayId)?.name ?? wayId }

  private wayOf(id: string): PaymentWay {
    const way = this.slot.ready.find(maker => maker.id === id)
    if (way === undefined) throw new Error('This way to pay isn\'t connected any more.')
    return way
  }

  /** Write down what the maker says. More than the owner agreed to stops everything. */
  private hear(payment: Payment, status: PaymentStatus): Payment {
    const { is, minor, currency } = status
    const { id, order: { total, site } } = payment
    // It ended while the answer was on its way.
    if (payment.state === 'paid' || payment.state === 'gone') return payment
    const now = Date.now()
    const words = noteOf(status)
    if (is === 'paid') {
      const paid = { minor: minor ?? total.minor, currency: currency ?? total.currency }
      if (!isMoney(paid) || paid.currency !== total.currency || paid.minor > total.minor) {
        this.settings?.set(STOPPED, `${site} was to get ${showMoney(total)}, and ${this.nameOf(payment.way)} says ${isMoney(paid) ? showMoney(paid) : 'something that makes no sense'}.`)
        this.tell('Payments are stopped', `${site} was to get ${showMoney(total)} at most, and it says otherwise. Look at it at ${this.nameOf(payment.way)}. Nothing more is paid until you set the limits again.`)
        return this.on.become(id, 'paid', now, { paidMinor: isMoney(paid) && paid.currency === total.currency ? paid.minor : total.minor, note: words })
      }
      return this.on.become(id, 'paid', now, { paidMinor: paid.minor, note: words })
    }
    if (is === 'gone') return this.on.become(id, 'gone', now, { note: words })
    // Nothing new.
    if (is === payment.state || (is !== 'open' && is !== 'unknown')) return payment
    return this.on.become(id, is, now, { note: words })
  }

  private tell(title: string, body: string): void {
    void this.kernelRef?.get<NyxPulseService>('pulse')?.notify({ title, body, urgency: 'critical', source: 'payments', tags: ['money'] }).catch(() => undefined)
  }
}

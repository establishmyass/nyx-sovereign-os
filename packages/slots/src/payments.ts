/**
 * The slot for ways to pay, such as a service that makes cards for one purchase, or a wallet that the owner tops up.
 *
 * A maker does only the paying. Who may pay whom, how much, and whether the owner said yes to it is decided before it is
 * asked, by the desk in `@nyx-os/payments`. The desk also writes down every step, so a maker keeps no records for her.
 *
 * Three things never pass through here: the number of a card, the key of a wallet, and a payment that repeats by itself.
 * @module @nyx-os/slots/payments
 */

import type { SlotMaker } from '@nyx-os/kernel'

export const PAYMENTS_SLOT = 'payments'

/** An amount in the smallest unit of its currency, such as cents. So nothing is ever rounded. */
export interface Money {
  readonly minor: number
  /** Three capital letters, such as `USD`. */
  readonly currency: string
}

export interface Purchase {
  /** The site that gets the money, by its host alone, such as `shop.example.com`. */
  readonly site: string
  /** What the site calls itself. */
  readonly merchant: string
  /** What it is for, in a few words. The owner reads this before they say yes. */
  readonly purpose: string
  readonly amount: Money
}

/** What this way of paying would do. Nothing is paid yet, and nothing is held. */
export interface PaymentOffer {
  /** How the maker finds it again. */
  readonly ref: string
  /** Everything that leaves the owner's account at most, with all fees. */
  readonly total: Money
  readonly expiresAt: number
}

export interface PaymentOrder extends Purchase {
  readonly ref: string
  readonly total: Money
  /** The same for every attempt at this one payment. A maker that sees it twice must not pay twice. */
  readonly once: string
  /** What the owner said yes to, as a print over all of the above. */
  readonly approved: string
}

/**
 * Where a payment stands:
 * - `open`: it is allowed, and the money hasn't moved yet.
 * - `paid`: the money has moved. `minor` is how much it really was.
 * - `gone`: it was refused or cancelled, and no money can move any more.
 * - `unknown`: the maker can't say. It counts as money that may be gone, and nobody tries again by themselves.
 */
export interface PaymentStatus {
  readonly is: 'open' | 'paid' | 'gone' | 'unknown'
  readonly minor?: number
  readonly currency?: string
  /** A number or a sentence that the owner can find again at the maker. */
  readonly note?: string
}

export interface PaymentWay extends SlotMaker {
  readonly currencies: readonly string[]
  offer(purchase: Purchase, signal: AbortSignal): Promise<PaymentOffer>
  /**
   * Pay exactly this, once. What comes back names the payment at the maker, and holds nothing that somebody could pay
   * with. Throw `PaymentRefusedError` only when it is certain that no money moves. Any other error counts as unknown.
   */
  authorize(order: PaymentOrder, signal: AbortSignal): Promise<{ readonly handle: string }>
  /** Look what became of it. Without a handle, by what was given as `once`, for a payment whose answer got lost. */
  look(order: PaymentOrder, handle: string | undefined, signal: AbortSignal): Promise<PaymentStatus>
  /** Take it back while it is open. */
  cancel(order: PaymentOrder, handle: string, signal: AbortSignal): Promise<PaymentStatus>
}

/** The maker said no, and it is certain that no money moves. */
export class PaymentRefusedError extends Error {
  override readonly name = 'PaymentRefusedError'
}

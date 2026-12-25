/**
 * Her tool for payments. She makes an offer and asks for it to be paid. The yes is the owner's, each time.
 * @module @nyx-os/payments/tools
 */

import { defineTool, type NyxTool } from '@nyx-os/kernel'
import type { NyxPaymentsService } from './index.ts'
import type { Payment } from './ledger.ts'
import { showMoney } from './money.ts'

const words = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const NEXT: Readonly<Record<string, string>> = {
  offered: 'Nothing is paid yet. With op: pay the owner sees this offer and says yes or no.',
  open: 'It is allowed, and the money hasn\'t moved yet. Look again with op: look.',
  unknown: 'Nobody knows yet whether it went through. Don\'t pay again another way. Tell the owner, and look again later with op: look.',
}

export function createPaymentTools(payments: NyxPaymentsService): NyxTool[] {
  /** Without the maker's own name for it, which is nobody's business but the desk's. */
  const show = ({ id, state, order: { site, merchant, purpose, total }, paidMinor, note, at }: Payment): object => ({
    id, state, site, merchant, purpose, total: showMoney(total),
    ...(state === 'paid' ? { paid: showMoney({ minor: paidMinor, currency: total.currency }) } : {}),
    ...(note === '' ? {} : { note }), at: new Date(at).toISOString(),
    ...(NEXT[state] === undefined ? {} : { next: NEXT[state] }),
  })
  return [
    defineTool({
      name: 'payment',
      description: 'Pay for something once, for the owner. First op: offer, which says what it costs in all and pays nothing. Then op: pay with its id: the owner sees the shop, the sum and the purpose, and says yes or no, so don\'t ask in words first. For subscriptions and anything that repeats there is no way.',
      parameters: {
        op: { type: 'string', required: true, enum: ['offer', 'pay', 'look', 'cancel', 'list'] },
        site: { type: 'string', description: 'For offer: the site that gets the money, such as shop.example.com.' },
        merchant: { type: 'string', description: 'For offer: what the shop is called.' },
        purpose: { type: 'string', description: 'For offer: what the owner gets for it, in a few words.' },
        amount: { type: 'string', description: 'For offer: digits, such as 12.50.' },
        currency: { type: 'string', description: 'For offer: three letters, such as USD.' },
        id: { type: 'string', description: 'For pay, look and cancel: from the offer.' },
      },
      touches: ['money'],
      missing: args => args?.op === 'pay' ? payments.missing(words(args.id)) : args?.op === undefined || args.op === 'offer' ? payments.missing() : undefined,
      // Only the payment itself belongs to the owner's rule for money. An offer costs nothing.
      groupOf: args => args.op === 'pay' ? { group: 'money', site: payments.need(words(args.id)).order.site, isOnce: true } : undefined,
      needsYes: args => args.op === 'pay' ? `She wants to pay ${showMoney(payments.need(words(args.id)).order.total)} to ${payments.need(words(args.id)).order.site}.` : undefined,
      describe: args => args.op === 'pay' ? payments.describe(words(args.id)) : undefined,
      execute: async (args, ctx) => {
        const id = words(args.id)
        switch (args.op) {
          case 'offer': return show(await payments.offer({ site: words(args.site), merchant: words(args.merchant), purpose: words(args.purpose), amount: words(args.amount), currency: words(args.currency).toUpperCase() }, ctx.sessionId))
          case 'pay': return show(await payments.pay(id, ctx))
          case 'look': return show(await payments.look(id))
          case 'cancel': return show(await payments.cancel(id))
          default: return { payments: (await payments.list()).map(show) }
        }
      },
    }),
  ]
}

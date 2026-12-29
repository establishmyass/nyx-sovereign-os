/** Encrypted personal vault: payment cards and contact/shipping/identity profiles that Nyx can autofill. */

import { call } from './api.js'
import { ask, chooseFrom, h, say, toast } from './dom.js'
import { t } from './i18n.js'
import { group, nothing, row, secretField } from './parts.js'

/** @typedef {{ id: string, label: string, brand: string, last4: string, expMonth: string, expYear: string, holder: string, billingZip?: string, note?: string, hasCvc: boolean, savedAt: number }} Card */
/** @typedef {{ id: string, label: string, fullName: string, email: string, citySummary: string, hasSensitiveId: boolean, savedAt: number }} Profile */

/** @param {string} id @param {string} label @param {any} input @param {string} [about] */
const field = (id, label, input, about) => h('div', {}, h('label', { for: id }, label), input, about === undefined ? '' : h('small', {}, about))

/** @param {string} id @param {string} label @param {Record<string, unknown>} props @param {string} [about] */
const inputField = (id, label, props, about) => field(id, label, h('input', { id, autocomplete: 'off', spellcheck: 'false', ...props }), about)

/** @param {() => boolean} isClosed */
export function vaultPage(isClosed) {
  const body = h('div.stack', {}, nothing('Looking…'))

  /** @param {Card} [card] */
  const editCard = async (card) => {
    const done = await ask({
      title: card === undefined ? 'Add a card' : `Edit ${card.label}`,
      about: 'Stored encrypted with AES-256-GCM (HKDF-SHA512 per write). Nyx blind-fills cards only on HTTPS checkout pages and never shows the full number or CVC to AI models.',
      fields: [
        inputField('card-label', 'Card name', { type: 'text', name: 'label', required: true, maxlength: 80, placeholder: 'Personal Visa', value: card?.label ?? '' }),
        inputField('card-holder', 'Name on card', { type: 'text', name: 'holder', required: true, maxlength: 120, value: card?.holder ?? '' }),
        field('card-number', card === undefined ? 'Card number' : `New card number (leave empty to keep •••• ${card.last4})`, secretField({ id: 'card-number', name: 'number', required: card === undefined, inputmode: 'numeric', maxlength: 25 }).el),
        inputField('card-month', 'Expiry month (MM)', { type: 'text', name: 'expMonth', required: true, inputmode: 'numeric', maxlength: 2, placeholder: '08', value: card?.expMonth ?? '' }),
        inputField('card-year', 'Expiry year (YYYY)', { type: 'text', name: 'expYear', required: true, inputmode: 'numeric', maxlength: 4, placeholder: '2029', value: card?.expYear ?? '' }),
        field('card-cvc', card?.hasCvc ? 'New CVC / CVV (leave empty to keep saved)' : 'Security code (CVC / CVV)', secretField({ id: 'card-cvc', name: 'cvc', inputmode: 'numeric', maxlength: 4 }).el),
        card?.hasCvc ? h('label.check', {}, h('input', { type: 'checkbox', name: 'clearCvc' }), h('span', {}, 'Remove saved security code')) : '',
        inputField('card-zip', 'Billing ZIP / postal code (optional)', { type: 'text', name: 'billingZip', maxlength: 24, value: card?.billingZip ?? '' }),
        inputField('card-note', 'Note (optional)', { type: 'text', name: 'note', maxlength: 200, placeholder: 'For cloud & software subscriptions', value: card?.note ?? '' }),
      ],
      action: 'Save',
      submit: async (form) => {
        const number = String(form.get('number') ?? '').trim()
        const cvc = String(form.get('cvc') ?? '').trim()
        show(await call('/api/vault/card/save', {
          ...(card === undefined ? {} : { id: card.id }),
          label: form.get('label'),
          holder: form.get('holder'),
          ...(number !== '' ? { number } : {}),
          expMonth: form.get('expMonth'),
          expYear: form.get('expYear'),
          ...(cvc !== '' ? { cvc } : {}),
          ...(form.has('clearCvc') ? { clearCvc: true } : {}),
          billingZip: form.get('billingZip'),
          note: form.get('note'),
        }))
      },
    })
    if (done) toast('Saved')
  }

  /** @param {Card} card */
  const removeCard = card => ask({
    title: `Remove ${card.label}?`,
    about: 'Nyx deletes this encrypted card from the vault. Your card itself is unaffected.',
    action: 'Remove', danger: true,
    submit: async () => { show(await call('/api/vault/card/remove', { id: card.id })) },
  })

  /** @param {Card} card */
  const openCard = card => chooseFrom({ title: card.label, options: [
    ['edit', 'Change', () => editCard(card)],
    ['trash', 'Remove', () => removeCard(card), { danger: true }],
  ] })

  /** @param {Profile} [summary] */
  const editProfile = async (summary) => {
    /** @type {any} */
    let current = {}
    if (summary !== undefined) {
      try {
        current = (await call(`/api/vault/profile/read?id=${encodeURIComponent(summary.id)}`)).profile ?? {}
      } catch (error) { say(error); return }
    }
    const done = await ask({
      title: summary === undefined ? 'Add a contact profile' : `Edit ${summary.label}`,
      about: 'Stored encrypted in the vault. Nyx can use these details for forms, shipping, billing, bookings, and emails.',
      fields: [
        inputField('prof-label', 'Profile name', { type: 'text', name: 'label', required: true, maxlength: 80, placeholder: 'Personal', value: current.label ?? '' }),
        inputField('prof-name', 'Full name', { type: 'text', name: 'fullName', maxlength: 140, value: current.fullName ?? '' }),
        inputField('prof-email', 'Email', { type: 'email', name: 'email', maxlength: 200, value: current.email ?? '' }),
        inputField('prof-phone', 'Phone', { type: 'tel', name: 'phone', maxlength: 40, value: current.phone ?? '' }),
        inputField('prof-company', 'Company (optional)', { type: 'text', name: 'company', maxlength: 140, value: current.company ?? '' }),
        inputField('prof-title', 'Job title (optional)', { type: 'text', name: 'jobTitle', maxlength: 100, value: current.jobTitle ?? '' }),
        inputField('prof-addr1', 'Address line 1', { type: 'text', name: 'address1', maxlength: 200, value: current.address1 ?? '' }),
        inputField('prof-addr2', 'Address line 2 (optional)', { type: 'text', name: 'address2', maxlength: 140, value: current.address2 ?? '' }),
        inputField('prof-city', 'City', { type: 'text', name: 'city', maxlength: 100, value: current.city ?? '' }),
        inputField('prof-state', 'State / province', { type: 'text', name: 'state', maxlength: 80, value: current.state ?? '' }),
        inputField('prof-zip', 'Postal / ZIP code', { type: 'text', name: 'postalCode', maxlength: 30, value: current.postalCode ?? '' }),
        inputField('prof-country', 'Country', { type: 'text', name: 'country', maxlength: 80, value: current.country ?? '' }),
        inputField('prof-dob', 'Date of birth (optional)', { type: 'text', name: 'dateOfBirth', maxlength: 30, placeholder: 'YYYY-MM-DD', value: current.dateOfBirth ?? '' }),
        inputField('prof-tax', 'Tax ID / VAT / EIN (optional)', { type: 'text', name: 'taxId', maxlength: 80, value: current.taxId ?? '' }),
        field('prof-notes', 'Delivery or billing notes (optional)', h('textarea', { id: 'prof-notes', name: 'notes', rows: 2, maxlength: 400, value: current.notes ?? '' })),
      ],
      action: 'Save',
      submit: async (form) => {
        show(await call('/api/vault/profile/save', {
          ...(summary === undefined ? {} : { id: summary.id }),
          ...Object.fromEntries(form),
        }))
      },
    })
    if (done) toast('Saved')
  }

  /** @param {Profile} profile */
  const removeProfile = profile => ask({
    title: `Remove ${profile.label}?`,
    about: 'Nyx deletes this encrypted contact profile from the vault.',
    action: 'Remove', danger: true,
    submit: async () => { show(await call('/api/vault/profile/remove', { id: profile.id })) },
  })

  /** @param {Profile} profile */
  const openProfile = profile => chooseFrom({ title: profile.label, options: [
    ['edit', 'Change', () => editProfile(profile)],
    ['trash', 'Remove', () => removeProfile(profile), { danger: true }],
  ] })

  /** @param {{ cards: Card[], profiles: Profile[] }} data */
  function show({ cards, profiles }) {
    if (isClosed()) return
    body.replaceChildren(
      group('Payment cards', [
        cards.length === 0 ? nothing('No saved cards yet. Add one so Nyx can blind-fill checkout pages for you.') : cards.map(card => row({
          title: h('span', { dir: 'auto' }, card.label),
          sub: [
            h('small', { dir: 'auto' }, `${card.brand} •••• ${card.last4} · ${card.expMonth}/${card.expYear.slice(-2)}`),
            card.holder ? h('small', { dir: 'auto' }, card.holder) : '',
            card.hasCvc ? h('span.pills', {}, h('span.pill', {}, 'With CVC')) : '',
          ],
          onclick: () => openCard(card),
        })),
        row({ title: 'Add a card', lead: 'plus', onclick: () => editCard() }),
      ], { note: 'Card numbers and security codes are encrypted with AES-256-GCM (per-write HKDF-SHA512) and never shown to AI models. Nyx fills them directly into HTTPS payment forms without auto-submitting.' }),
      group('Contacts and addresses', [
        profiles.length === 0 ? nothing('No saved contact profiles yet. Add your personal or company info for fast form filling.') : profiles.map(profile => row({
          title: h('span', { dir: 'auto' }, profile.label),
          sub: [
            h('small', { dir: 'auto' }, [profile.fullName, profile.email, profile.citySummary].filter(Boolean).join(' · ') || t('Empty profile')),
          ],
          onclick: () => openProfile(profile),
        })),
        row({ title: 'Add a contact profile', lead: 'plus', onclick: () => editProfile() }),
      ], { note: 'Encrypted in the same vault. Available to Nyx and all Bots for checkout forms, shipping addresses, invoices, and emails.' }),
    )
  }

  void call('/api/vault').then(show).catch((error) => {
    if (!isClosed()) body.replaceChildren(nothing('This needs a connection.'))
    say(error)
  })
  return [body]
}

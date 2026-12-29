/**
 * Owner's structured personal vault: payment cards and contact/shipping/identity profiles.
 *
 * All sensitive payloads (full card numbers, CVCs, full address/contact/tax ID data) are stored
 * exclusively inside `CredentialsVault` (AES-256-GCM + per-write HKDF-SHA512). Only lightweight,
 * non-sensitive display summaries are kept in `SettingsStore` so Nyx knows which cards and profiles
 * exist without ever exposing card numbers or CVCs to LLM prompts.
 *
 * Zero external runtime dependencies.
 * @module @nyx-os/kernel/personal-vault
 */

import { randomBytes } from 'node:crypto'
import type { SettingsStore } from './settings.ts'
import type { CredentialsVault } from './vault.ts'

export class PersonalVaultError extends Error {}

export interface SavedCard {
  readonly id: string
  readonly label: string
  readonly brand: string
  readonly last4: string
  readonly expMonth: string
  readonly expYear: string
  readonly holder: string
  readonly billingZip?: string
  readonly note?: string
  readonly hasCvc: boolean
  readonly savedAt: number
}

export interface CardInput {
  readonly id?: string
  readonly label: string
  readonly holder: string
  /** Digits only (spaces/dashes allowed on input). Empty on edit keeps the existing encrypted card number. */
  readonly number?: string
  readonly expMonth: string
  readonly expYear: string
  /** 3–4 digit security code. Empty on edit keeps the existing encrypted CVC; pass `clearCvc: true` to remove it. */
  readonly cvc?: string
  readonly clearCvc?: boolean
  readonly billingZip?: string
  readonly note?: string
}

export interface CardSecrets {
  readonly number: string
  readonly cvc: string
}

export interface SavedProfile {
  readonly id: string
  readonly label: string
  readonly fullName: string
  readonly email: string
  readonly citySummary: string
  readonly hasSensitiveId: boolean
  readonly savedAt: number
}

export interface ProfileData {
  readonly fullName: string
  readonly firstName: string
  readonly lastName: string
  readonly email: string
  readonly phone: string
  readonly company: string
  readonly jobTitle: string
  readonly address1: string
  readonly address2: string
  readonly city: string
  readonly state: string
  readonly postalCode: string
  readonly country: string
  readonly dateOfBirth: string
  readonly taxId: string
  readonly notes: string
}

export interface ProfileInput extends Partial<ProfileData> {
  readonly id?: string
  readonly label: string
}

const CARDS_SETTING = 'vaultCards'
const PROFILES_SETTING = 'vaultProfiles'

const cardNumberKey = (id: string): string => `CARD_${id.toUpperCase()}_NUMBER`
const cardCvcKey = (id: string): string => `CARD_${id.toUpperCase()}_CVC`
const profileDataKey = (id: string): string => `PROFILE_${id.toUpperCase()}_DATA`

const clean = (value: string | undefined, max: number): string => (value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
const cleanMultiline = (value: string | undefined, max: number): string => (value ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max)
const digitsOnly = (value: string | undefined): string => (value ?? '').replace(/\D+/g, '')

export function detectCardBrand(digits: string): string {
  if (digits.startsWith('4')) return 'Visa'
  if (/^(?:5[1-5]|222[1-9]|22[3-9]\d|2[3-6]\d{2}|27[01]\d|2720)/.test(digits)) return 'Mastercard'
  if (/^3[47]/.test(digits)) return 'Amex'
  if (/^(?:6011|65|64[4-9])/.test(digits)) return 'Discover'
  if (digits.startsWith('62')) return 'UnionPay'
  if (/^35(?:2[89]|[3-8]\d)/.test(digits)) return 'JCB'
  if (/^3(?:0[0-5]|[68])/.test(digits)) return 'Diners'
  return 'Card'
}

function normalizeExpMonth(raw: string): string {
  const digits = digitsOnly(raw)
  const num = Number(digits)
  if (!Number.isInteger(num) || num < 1 || num > 12) {
    throw new PersonalVaultError('Enter an expiry month between 01 and 12.')
  }
  return String(num).padStart(2, '0')
}

function normalizeExpYear(raw: string): string {
  const digits = digitsOnly(raw)
  const full = digits.length === 2 ? `20${digits}` : digits
  const num = Number(full)
  if (full.length !== 4 || !Number.isInteger(num) || num < 2024 || num > 2099) {
    throw new PersonalVaultError('Enter a valid expiry year (for example 2029 or 29).')
  }
  return full
}

function splitName(fullName: string): { firstName: string; lastName: string } {
  const parts = fullName.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return { firstName: '', lastName: '' }
  if (parts.length === 1) return { firstName: parts[0] ?? '', lastName: '' }
  return { firstName: parts[0] ?? '', lastName: parts.slice(1).join(' ') }
}

function formatGrouped(digits: string, sep: string): string[] {
  const out = new Set<string>([digits])
  if (digits.length === 15) {
    out.add(`${digits.slice(0, 4)}${sep}${digits.slice(4, 10)}${sep}${digits.slice(10)}`)
  }
  const by4 = digits.match(/.{1,4}/g)?.join(sep)
  if (by4) out.add(by4)
  return [...out]
}

export class PersonalVault {
  private readonly vault: () => CredentialsVault
  private readonly settings: () => SettingsStore

  constructor(vault: () => CredentialsVault, settings: () => SettingsStore) {
    this.vault = vault
    this.settings = settings
  }

  // ── Payment Cards ──

  listCards(): SavedCard[] {
    const saved = this.settings().get(CARDS_SETTING)
    return Array.isArray(saved) ? saved as SavedCard[] : []
  }

  findCard(query?: string): SavedCard | undefined {
    const cards = this.listCards()
    if (cards.length === 0) return undefined
    const q = (query ?? '').trim().toLowerCase()
    if (q === '') return cards[0]
    const digits = digitsOnly(q)
    return cards.find(card => card.id.toLowerCase() === q)
      ?? (digits.length === 4 ? cards.find(card => card.last4 === digits) : undefined)
      ?? cards.find(card => card.label.toLowerCase() === q)
      ?? cards.find(card => `${card.label} ${card.brand} ${card.last4}`.toLowerCase().includes(q))
  }

  saveCard(input: CardInput): SavedCard {
    const all = this.listCards()
    const old = input.id !== undefined ? all.find(item => item.id === input.id) : undefined
    if (input.id !== undefined && old === undefined) {
      throw new PersonalVaultError('That saved card no longer exists.')
    }
    const label = clean(input.label, 80)
    if (label === '') throw new PersonalVaultError('Give the card a name, such as "Personal Visa".')
    const holder = clean(input.holder, 120)
    if (holder === '') throw new PersonalVaultError('Enter the name on the card.')
    const expMonth = normalizeExpMonth(input.expMonth)
    const expYear = normalizeExpYear(input.expYear)
    const rawDigits = digitsOnly(input.number)
    if (old === undefined && (rawDigits.length < 12 || rawDigits.length > 19)) {
      throw new PersonalVaultError('Enter a valid card number (12 to 19 digits).')
    }
    if (rawDigits.length > 0 && (rawDigits.length < 12 || rawDigits.length > 19)) {
      throw new PersonalVaultError('Enter a valid card number (12 to 19 digits).')
    }
    const rawCvc = digitsOnly(input.cvc)
    if (rawCvc.length > 0 && (rawCvc.length < 3 || rawCvc.length > 4)) {
      throw new PersonalVaultError('Enter a 3- or 4-digit security code (CVC/CVV).')
    }
    const id = old?.id ?? randomBytes(5).toString('hex')
    if (rawDigits.length > 0) this.vault().setSecret(cardNumberKey(id), rawDigits)
    if (rawCvc.length > 0) this.vault().setSecret(cardCvcKey(id), rawCvc)
    else if (input.clearCvc === true) this.vault().deleteSecret(cardCvcKey(id))

    const billingZip = clean(input.billingZip, 24)
    const note = clean(input.note, 200)
    const last4 = rawDigits.length > 0 ? rawDigits.slice(-4) : (old?.last4 ?? '')
    const brand = rawDigits.length > 0 ? detectCardBrand(rawDigits) : (old?.brand ?? 'Card')
    const card: SavedCard = {
      id,
      label,
      brand,
      last4,
      expMonth,
      expYear,
      holder,
      ...(billingZip !== '' ? { billingZip } : {}),
      ...(note !== '' ? { note } : {}),
      hasCvc: this.vault().has(cardCvcKey(id)),
      savedAt: Date.now(),
    }
    this.settings().set(CARDS_SETTING, [...all.filter(item => item.id !== id), card])
    return card
  }

  removeCard(id: string): void {
    const all = this.listCards()
    if (!all.some(card => card.id === id)) return
    this.settings().set(CARDS_SETTING, all.filter(card => card.id !== id))
    this.vault().deleteSecret(cardNumberKey(id))
    this.vault().deleteSecret(cardCvcKey(id))
  }

  /** Decrypt card PAN & CVC exclusively for blind browser injection. Never pass to LLM prompts. */
  cardSecrets(id: string): CardSecrets {
    if (!this.listCards().some(card => card.id === id)) return { number: '', cvc: '' }
    return {
      number: this.vault().resolve(cardNumberKey(id)) ?? '',
      cvc: this.vault().resolve(cardCvcKey(id)) ?? '',
    }
  }

  /** Scrub every saved full card number (raw, spaced, or hyphenated) and any extra card secrets from text. */
  maskCardSecrets(text: string, extra: readonly string[] = []): string {
    if (text === '') return text
    const candidates = new Set<string>()
    for (const card of this.listCards()) {
      const num = this.vault().resolve(cardNumberKey(card.id)) ?? ''
      if (num.length >= 12) {
        for (const variant of [...formatGrouped(num, ' '), ...formatGrouped(num, '-')]) {
          candidates.add(variant)
        }
      }
    }
    for (const value of extra) {
      if (value.length >= 3) candidates.add(value)
    }
    let out = text
    for (const secret of [...candidates].sort((a, b) => b.length - a.length)) {
      if (out.includes(secret)) out = out.replaceAll(secret, '••••')
    }
    return out
  }

  // ── Contact / Shipping / Identity Profiles ──

  listProfiles(): SavedProfile[] {
    const saved = this.settings().get(PROFILES_SETTING)
    return Array.isArray(saved) ? saved as SavedProfile[] : []
  }

  findProfile(query?: string): SavedProfile | undefined {
    const profiles = this.listProfiles()
    if (profiles.length === 0) return undefined
    const q = (query ?? '').trim().toLowerCase()
    if (q === '') return profiles[0]
    return profiles.find(profile => profile.id.toLowerCase() === q)
      ?? profiles.find(profile => profile.label.toLowerCase() === q)
      ?? profiles.find(profile => `${profile.label} ${profile.fullName} ${profile.email} ${profile.citySummary}`.toLowerCase().includes(q))
  }

  readProfile(id: string): ProfileData | undefined {
    if (!this.listProfiles().some(item => item.id === id)) return undefined
    const raw = this.vault().resolve(profileDataKey(id))
    if (raw === undefined) return undefined
    try {
      return JSON.parse(raw) as ProfileData
    } catch {
      return undefined
    }
  }

  saveProfile(input: ProfileInput): SavedProfile {
    const all = this.listProfiles()
    const old = input.id !== undefined ? all.find(item => item.id === input.id) : undefined
    if (input.id !== undefined && old === undefined) {
      throw new PersonalVaultError('That saved profile no longer exists.')
    }
    const label = clean(input.label, 80)
    if (label === '') throw new PersonalVaultError('Give the profile a name, such as "Personal" or "Company".')

    const existing = old !== undefined ? this.readProfile(old.id) : undefined
    const rawFull = clean(input.fullName, 140)
    const rawFirst = clean(input.firstName, 80)
    const rawLast = clean(input.lastName, 80)
    const fullName = rawFull || [rawFirst, rawLast].filter(Boolean).join(' ') || existing?.fullName || ''
    const split = splitName(fullName)
    const data: ProfileData = {
      fullName,
      firstName: rawFirst || split.firstName,
      lastName: rawLast || split.lastName,
      email: clean(input.email, 200),
      phone: clean(input.phone, 40),
      company: clean(input.company, 140),
      jobTitle: clean(input.jobTitle, 100),
      address1: clean(input.address1, 200),
      address2: clean(input.address2, 140),
      city: clean(input.city, 100),
      state: clean(input.state, 80),
      postalCode: clean(input.postalCode, 30),
      country: clean(input.country, 80),
      dateOfBirth: clean(input.dateOfBirth, 30),
      taxId: clean(input.taxId, 80),
      notes: cleanMultiline(input.notes, 400),
    }

    const id = old?.id ?? randomBytes(5).toString('hex')
    this.vault().setSecret(profileDataKey(id), JSON.stringify(data))

    const citySummary = [data.city, data.state, data.country].filter(Boolean).join(', ')
    const summary: SavedProfile = {
      id,
      label,
      fullName: data.fullName,
      email: data.email,
      citySummary,
      hasSensitiveId: data.taxId !== '' || data.dateOfBirth !== '',
      savedAt: Date.now(),
    }
    this.settings().set(PROFILES_SETTING, [...all.filter(item => item.id !== id), summary])
    return summary
  }

  removeProfile(id: string): void {
    const all = this.listProfiles()
    if (!all.some(profile => profile.id === id)) return
    this.settings().set(PROFILES_SETTING, all.filter(profile => profile.id !== id))
    this.vault().deleteSecret(profileDataKey(id))
  }
}

/**
 * Bot-facing personal vault lookup tool (`vault_info`).
 *
 * Lets Nyx and helper Bots list saved logins, payment cards (brand + last4 only), and
 * contact/shipping/identity profiles, and read contact/address fields for emails, forms,
 * invoices, and bookings — while NEVER exposing passwords, TOTP keys, full card numbers, or CVCs.
 *
 * @module @nyx-os/agent/weapons/vault-tool
 */

import type { HerBrowser } from '@nyx-os/browser'
import { defineTool, helperOfChat, type NyxTool, type PersonalVault } from '@nyx-os/kernel'

export function createVaultInfoTool(
  personalVault: () => PersonalVault,
  browserFor: (id: string) => HerBrowser,
): NyxTool {
  return defineTool({
    name: 'vault_info',
    description: [
      'Inspect the owner’s encrypted personal vault: list saved website logins (site & username only), saved payment cards (label, brand, last 4 digits, expiry — NEVER card numbers or CVCs), and saved contact/shipping/company profiles, or read a contact/address profile for emails, forms, bookings, or invoices.',
      'For filling passwords or payment cards into web pages, use the `browser` tool (`sign_in`, `fill_card`, `fill_profile`).',
    ].join(' '),
    parameters: {
      op: {
        type: 'string',
        required: true,
        enum: ['list', 'profile'],
        description: '`list`: list all saved logins, cards, and contact profiles. `profile`: read a contact/shipping/company profile’s fields.',
      },
      profile: {
        type: 'string',
        description: 'For `profile`: profile id or label (e.g. "Personal", "Company"). Optional when one profile is saved.',
      },
      includeSensitive: {
        type: 'boolean',
        description: 'For `profile`: include dateOfBirth and taxId when explicitly needed for a form or invoice. Defaults to false.',
      },
    },
    execute: (args, ctx) => {
      const vault = personalVault()
      const op = typeof args.op === 'string' ? args.op : 'list'
      const botId = ctx.helperId ?? helperOfChat(ctx.sessionId) ?? ''
      if (op === 'list') {
        const logins = browserFor(botId).logins.list().map(item => ({
          id: item.id,
          site: item.site,
          user: item.user,
          hasCode: item.hasCode,
        }))
        const cards = vault.listCards().map(card => ({
          id: card.id,
          label: card.label,
          brand: card.brand,
          last4: card.last4,
          exp: `${card.expMonth}/${card.expYear}`,
          holder: card.holder,
          ...(card.billingZip ? { billingZip: card.billingZip } : {}),
          ...(card.note ? { note: card.note } : {}),
        }))
        const profiles = vault.listProfiles().map(item => ({
          id: item.id,
          label: item.label,
          fullName: item.fullName,
          email: item.email,
          citySummary: item.citySummary,
          hasSensitiveId: item.hasSensitiveId,
        }))
        return { logins, cards, profiles }
      }

      if (op === 'profile') {
        const query = typeof args.profile === 'string' ? args.profile : undefined
        const found = vault.findProfile(query)
        if (found === undefined) {
          return { error: 'No matching saved profile found. The owner can add contact and address profiles under Settings, Cards and profiles.' }
        }
        const data = vault.readProfile(found.id)
        if (data === undefined) {
          return { error: `Saved profile "${found.label}" could not be read.` }
        }
        const includeSensitive = args.includeSensitive === true
        return {
          id: found.id,
          label: found.label,
          fullName: data.fullName,
          firstName: data.firstName,
          lastName: data.lastName,
          email: data.email,
          phone: data.phone,
          company: data.company,
          jobTitle: data.jobTitle,
          address1: data.address1,
          address2: data.address2,
          city: data.city,
          state: data.state,
          postalCode: data.postalCode,
          country: data.country,
          ...(includeSensitive && data.dateOfBirth ? { dateOfBirth: data.dateOfBirth } : {}),
          ...(includeSensitive && data.taxId ? { taxId: data.taxId } : {}),
          ...(data.notes ? { notes: data.notes } : {}),
        }
      }

      return { error: `Unsupported op "${op}". Use "list" or "profile".` }
    },
  })
}

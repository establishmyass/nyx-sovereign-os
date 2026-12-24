/**
 * Where the owner reaches Nyx from outside: a domain that they choose in the app or during the setup, or the
 * address from the environment.
 * @module @nyx-os/kernel/address
 */

import type { SettingsStore } from './settings.ts'

/** The name of the setting with the owner's domain. */
export const DOMAIN_SETTING = 'domain'

/** The domain in what the owner typed or pasted, such as `https://Nyx.Example.com/`. */
export function parseDomain(typed: string): string | undefined {
  const host = typed.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '')
  if (host.length > 253) return undefined
  const labels = host.split('.')
  const isDomain = labels.length >= 2 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) && /[a-z]/.test(labels.at(-1) ?? '')
  return isDomain ? host : undefined
}

/** The domain that the owner chose, if any. */
export function chosenDomain(settings: SettingsStore | undefined): string | undefined {
  const saved = settings?.get(DOMAIN_SETTING)
  return typeof saved === 'string' ? parseDomain(saved) : undefined
}

/** The address that opens Nyx from outside, without a slash at the end. The owner's domain goes first. */
export function publicAddress(settings: SettingsStore | undefined, configured: string | undefined): string | undefined {
  const domain = chosenDomain(settings)
  return domain === undefined ? configured?.trim().replace(/\/+$/, '') || undefined : `https://${domain}`
}

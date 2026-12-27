/**
 * The daily limit for the AI model. There is none until the owner sets one.
 * @module @nyx-os/cli/daily-limit
 */

import type { CredentialsVault, SettingsStore } from '@nyx-os/kernel'

/** What the server's setup wrote into every .env until December 26, 2026, without asking anybody. */
const WRITTEN_BY_THE_SETUP = '10'

/** Dollars a day, or 0 for no limit. A number that the owner wrote into .env themselves still counts. */
export function readDailyLimit(settings: SettingsStore, vault: CredentialsVault): number {
  const inEnv = vault.resolve('SOVEREIGN_DAILY_BUDGET_USD')?.trim()
  const usd = Number(settings.get('dailyLimitUsd') ?? (inEnv === WRITTEN_BY_THE_SETUP ? 0 : inEnv) ?? 0)
  return Number.isFinite(usd) && usd > 0 ? usd : 0
}

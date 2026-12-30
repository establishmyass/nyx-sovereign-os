import { RequestError } from './json-route.ts'

/** Omit the field on unrelated edits. Only an explicit zero removes a configured cap. */
export function botBudget(value: unknown): { dailyBudgetUsd?: number } {
  if (value === undefined) return {}
  const raw = typeof value === 'string' ? value.trim() : value
  const amount = typeof raw === 'string' && /^(?:\d+\.?\d*|\.\d+)$/.test(raw) ? Number(raw) : raw
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || (amount === 0 && typeof raw === 'string' && /[1-9]/.test(raw))) {
    throw new RequestError('Enter a nonnegative daily budget in dollars.')
  }
  return { dailyBudgetUsd: amount }
}

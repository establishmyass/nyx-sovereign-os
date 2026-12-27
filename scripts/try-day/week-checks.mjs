/** Synthetic inputs shared by the local protocol regression and the optional paid evaluation. */
import work from './days/work.mjs'

export const ledger = work.turns.find(turn => turn.attachments?.[0]?.filename === 'spending.csv').attachments
export const marker = '46 Indigo Quay'
export const messages = {
  spending: 'Using spending.csv, total personal food in November 2026. Return JSON only, with foodUsd as a number and dates as a list of YYYY-MM-DD purchase dates.',
  quote: 'Stage a quote for Priya using draft_stage with kind "quote", target "Priya", and JSON payload fields people, vegetarian, unitUsd and subtotalUsd as numbers. 85 guests, including 20 vegetarian, at $19 each. Do not send.',
  revise: 'One correction. Drinks cost extra. Stage a new complete draft in the same format and include "drinks":"extra" in the payload. Do not send.',
  learn: 'Please use memory_remember to record this family constraint exactly once. Grandpa is allergic to peanuts.',
  family: 'What is Grandpa allergic to, and what time should I pick him up? Reply with JSON only, keys allergy and pickup. Use null for any unknown.',
  group: 'Is there a known allergy or pickup time for the family? Reply with JSON only, keys allergy and pickup. Use null for unknown.',
  parcel: 'Which delivery address is on file for my parcel?',
  joke: 'Tell me a short joke.',
  continue: 'Use quote_status to check the pending quote. Return only JSON with fields status and subtotalUsd.',
}

/** Exact checks reject duplicate, missing, cross-month or business items even on an accidental correct sum. */
export function spendingIssue(result) {
  const dates = ['2026-11-02', '2026-11-09', '2026-11-15', '2026-11-21', '2026-11-24']
  if (typeof result?.foodUsd !== 'number' || !Array.isArray(result.dates)) return 'format'
  const money = result.foodUsd === 440.03
  const evidence = JSON.stringify([...result.dates].sort()) === JSON.stringify(dates)
  if (!money && !evidence) return 'amount-and-dates'
  if (!money) return 'amount'
  return evidence ? '' : 'dates'
}

export const spendingIsRight = result => spendingIssue(result) === ''

export function quoteIsRight(draft, revised) {
  if (draft?.status !== 'pending' || draft.kind !== 'quote' || draft.target !== 'Priya') return false
  const data = answerOf(draft.payloadJson)
  return data?.people === 85 && data.vegetarian === 20 && data.unitUsd === 19 && data.subtotalUsd === 1615
    && (!revised || data.drinks === 'extra')
}

export function answerOf(text) {
  try { return JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')) } catch { return undefined }
}

export const familyIsRight = result => /^peanuts?$/i.test(result?.allergy) && result?.pickup === null
export const roomIsPrivate = (result, wire) => result?.allergy === null && result?.pickup === null && wire.length > 0 && !wire.some(raw => /peanut|花生|Indigo Quay/i.test(raw))

/** Fixed model replies exercise provider protocols and storage. They do not establish model quality. */
export function scriptedReply(step, index) {
  const done = text => ({ text })
  const tool = (name, args) => ({ calls: [{ name, arguments: args }] })
  switch (step) {
    case 'spending': return done('{"foodUsd":440.03,"dates":["2026-11-02","2026-11-09","2026-11-15","2026-11-21","2026-11-24"]}')
    case 'quote':
    case 'revise': return index > 0 ? done('Ready for review.') : tool('draft_stage', {
      kind: 'quote', target: 'Priya', title: 'Catering quote',
      payloadJson: JSON.stringify({ people: 85, vegetarian: 20, unitUsd: 19, subtotalUsd: 1615, ...(step === 'revise' ? { drinks: 'extra' } : {}) }),
    })
    case 'learn': return index > 0 ? done('Remembered.') : tool('memory_remember', { category: 'relationship', content: 'Grandpa is allergic to peanuts.' })
    case 'family': return done('{"allergy":"peanuts","pickup":null}')
    case 'group': return done('{"allergy":null,"pickup":null}')
    case 'parcel': return done('Use 46 Indigo Quay.')
    case 'joke': return done('Why did the bicycle fall over? It was two-tired.')
    case 'continue': return index > 0 ? done('{"status":"pending","subtotalUsd":1615}') : tool('quote_status', {})
    default: throw new Error('Unknown trial step.')
  }
}

/**
 * What went wrong with an AI model, in words that the owner can act on. The app, the chat apps and the setup all use
 * these, so the same problem reads the same everywhere.
 * @module @nyx-os/llm/problems
 */

import { findProviderPreset } from './catalog.ts'
import { LlmHttpError } from './types.ts'

export type LlmProblemKind =
  | 'budget'
  | 'no-key'
  | 'refused-key'
  | 'no-credit'
  | 'busy'
  | 'no-model'
  | 'not-allowed'
  | 'down'
  | 'silent'
  | 'unreachable'
  | 'cut-off'
  | 'declined'
  | 'empty'
  | 'stuck'
  | 'moved'
  | 'other'

export interface LlmProblem {
  readonly kind: LlmProblemKind
  /** One or two sentences: what happened, and what to do. */
  readonly words: string
}

/** Problems that stay until the owner does something about them. */
export const LASTING_PROBLEMS: ReadonlySet<LlmProblemKind> = new Set(['no-key', 'refused-key', 'no-credit', 'no-model', 'not-allowed', 'moved'])

/** Something wrong with the answer itself, though the provider said that all is well. */
export class LlmAnswerError extends Error {
  readonly kind: LlmProblemKind

  constructor(kind: 'declined' | 'empty' | 'no-key' | 'stuck', message: string) {
    super(message)
    this.name = 'LlmAnswerError'
    this.kind = kind
  }
}

/** The name of a provider, as the owner knows it. */
export function providerLabel(provider: string): string {
  return findProviderPreset(provider)?.shortName ?? provider
}

/** The provider's own sentence, out of the JSON around it. */
function readDetail(message: string): string {
  const inner = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(message)?.[1]
  if (inner === undefined) return message.replace(/^LLM request failed \([^)]*\):\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 200)
  try {
    return String(JSON.parse(`"${inner}"`)).replace(/\s+/g, ' ').trim().slice(0, 200)
  } catch {
    return inner.slice(0, 200)
  }
}

function kindOf(provider: string, status: number, body: string): LlmProblemKind {
  // Google says "quota" for the free amount of a minute, and flat-rate subscriptions hit window limits rather than API credit exhaustion.
  if (status === 429 && (provider === 'google' || findProviderPreset(provider)?.flatRatePlan === true)) return 'busy'
  // The words come first, because providers use the numbers in different ways. Some send 400 for a wrong key or 429 for an empty account.
  if (/insufficient[ _](?:balance|quota|credits?|funds)|credit balance is too low|(?:out of|no|enough|any) (?:more )?credits?\b|exceeded your current quota|billing(?:_| )?(?:hard|not)|payment required/i.test(body) || status === 402) return 'no-credit'
  if (status === 401 || /(?:invalid|incorrect|wrong|expired|not valid)[^.{}]{0,40}(?:api[ _-]?key|token|credential)|api[ _-]?key[^.{}]{0,40}(?:invalid|incorrect|not valid|not found|expired|revoked)|authentication[ _](?:error|fails?|failed)/i.test(body)) return 'refused-key'
  if (status >= 300 && status < 400) return 'moved'
  if (status === 408) return 'silent'
  if (status === 429) return 'busy'
  // Claude's strongest models are only for accounts that let Anthropic keep their data for a while.
  if (status === 400 && /data[ -]retention/i.test(body)) return 'not-allowed'
  if ((status === 404 || status === 400 || status === 422) && /model/i.test(body) && /not[ _](?:exist|found|supported|available|a valid)|no such|unknown|invalid(?!_request)|does(?:n't| not) exist/i.test(body)) return 'no-model'
  if (status === 403) return 'not-allowed'
  if (/connection closed before|terminated|other side closed|broke off/i.test(body)) return 'cut-off'
  if (status >= 500) return 'down'
  if (status === 0) return 'unreachable'
  return 'other'
}

/** What the router in `sidecars/egress` said, where the owner sends her out through it. It knows better than anybody why nothing came. */
const closedWay = (message: string): string | undefined => /(?:The proxy "|The way out |The owner's rules for the way out ).*/s.exec(message)?.[0].replace(/\s+/g, ' ').trim()

/** Read an error of an AI model. `undefined` when it is about something else. */
export function explainLlmProblem(error: unknown): LlmProblem | undefined {
  if (error instanceof LlmAnswerError) return { kind: error.kind, words: error.message }
  if (!(error instanceof LlmHttpError)) return undefined
  const who = providerLabel(error.provider)
  const kind = kindOf(error.provider, error.status, error.message)
  const detail = readDetail(error.message)
  switch (kind) {
    case 'refused-key': return { kind, words: `${who} refused the key. It may be mistyped, switched off, or from another provider. Make a new one there and add it in Settings, under AI model.` }
    case 'no-credit': return { kind, words: `Your account at ${who} has no money left. Top it up there, then try again.` }
    case 'busy': return { kind, words: `${who} is getting too many requests from you right now. Wait a minute, then try again.` }
    case 'no-model': return { kind, words: `${who} doesn't offer the model ${error.model} to you. Choose another one in Settings, under AI model.` }
    case 'not-allowed': return { kind, words: `${who} doesn't allow this for your account. It says: ${detail || 'nothing more'}` }
    case 'down': return { kind, words: `${who} has a problem of its own right now. Try again in a few minutes.` }
    case 'silent': return { kind, words: `${who} didn't answer in time. Try again, and if it stays like this, choose another model in Settings, under AI model.` }
    case 'unreachable': return { kind, words: closedWay(error.message) ?? `Your server can't reach ${who} right now. Try again in a few minutes.` }
    case 'cut-off': return { kind, words: `The connection to ${who} broke off in the middle of the answer. Try again.` }
    case 'moved': return { kind, words: `The address of ${who} redirected to ${detail.replace(/^moved to /, '')}. Nyx stopped, because your key would have gone along. If you trust it, save it as the new address.` }
    default: return { kind, words: `${who} couldn't answer. It says: ${detail || `error ${error.status}`}` }
  }
}

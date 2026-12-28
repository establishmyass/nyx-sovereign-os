/** Content-free model transport accounting. Explicit scopes are exact origins, never URL prefixes. */
import { NyxError, type SettingsStore } from '@nyx-os/kernel'
import type { LlmStreamRequest } from './types.ts'

const KEY = 'inferencePrivacy.v1'
export interface InferencePolicy {
  readonly restricted: boolean
  readonly origins: readonly string[]
  readonly noAttachments: boolean
  readonly noToolResults: boolean
}
export interface InferenceAttempt {
  readonly origin: string
  readonly kinds: readonly string[]
  readonly blocked: boolean
}
const initial: InferencePolicy = { restricted: false, origins: [], noAttachments: false, noToolResults: false }
export function parseInferencePolicy(value: unknown): InferencePolicy {
  const invalid = () => new Error('Choose exact HTTP(S) origins without paths, credentials or wildcards.')
  const v = value as Partial<InferencePolicy> | null
  if (!v || typeof v.restricted !== 'boolean' || typeof v.noAttachments !== 'boolean' || typeof v.noToolResults !== 'boolean'
    || !Array.isArray(v.origins) || v.origins.length > 32) throw invalid()
  const origins = v.origins.map((item: unknown) => {
    if (typeof item !== 'string' || item.length > 300 || !/^https?:\/\/[^/\\?#@*\s]+\/?$/i.test(item)) throw invalid()
    const url = URL.parse(item)
    if (!url || url.username || url.password || url.hostname.includes('*') || url.origin === 'null') throw invalid()
    return url.origin
  })
  return { restricted: v.restricted, origins: [...new Set(origins)].sort(), noAttachments: v.noAttachments, noToolResults: v.noToolResults }
}
export function readInferencePolicy(store?: SettingsStore): InferencePolicy {
  const saved = store?.get(KEY)
  if (saved === undefined && !store?.hasDamagedCopy) return initial
  try { return parseInferencePolicy(saved) } catch { return { ...initial, restricted: true } }
}
export function saveInferencePolicy(store: SettingsStore, value: unknown): void {
  store.set(KEY, parseInferencePolicy(value))
}
export function inferenceAttempt(policy: InferencePolicy, destination: string, req: LlmStreamRequest): InferenceAttempt {
  const url = URL.parse(destination)
  const origin = url && /^https?:$/.test(url.protocol) ? url.origin : ''
  const kinds = new Set(['text'])
  // An auxiliary request can present tool results and extracted file text as one user message.
  // Metadata is additive. Omitting it cannot remove a restriction on the messages themselves.
  // A connector can return malformed attachments. Never persist arbitrary strings as type labels.
  const fileKind = (kind: string): string => kind === 'image' || kind === 'audio' ? kind : 'document'
  for (const kind of req.sourceKinds ?? []) kinds.add(kind === 'tool' ? kind : fileKind(kind))
  if (req.systemPrompt?.includes('[Attached Document: ')) kinds.add('document')
  for (const message of req.messages) {
    if (message.role === 'tool') kinds.add('tool')
    for (const file of message.attachments ?? []) kinds.add(fileKind(file.kind))
    // A text-only adapter may inline a document before it reaches the gateway.
    if (message.content.includes('[Attached Document: ')) kinds.add('document')
  }
  const blocked = req.mayDispatch?.() === false || (policy.restricted && (!origin || !policy.origins.includes(origin))) ||
    (policy.noAttachments && ['document', 'image', 'audio'].some(kind => kinds.has(kind))) ||
    (policy.noToolResults && kinds.has('tool'))
  return { origin, kinds: [...kinds].sort(), blocked }
}
export class InferenceBlocked extends NyxError {
  /** A rejected retry can still have a preceding, potentially billable request. */
  constructor(readonly beforeTransport = false) { super('Request blocked by model privacy settings. Review allowed destinations and content in Settings.', 'MODEL_PRIVACY_BLOCKED') }
}

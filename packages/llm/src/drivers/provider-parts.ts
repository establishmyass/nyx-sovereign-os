/**
 * Keeps what a provider sealed in an answer, and puts it back where it stood. Claude, OpenAI and Gemini each refuse the
 * next step of a turn, or think all over again, when their own parts are missing or have moved.
 * @module @nyx-os/llm/drivers/provider-parts
 */

import { findProviderPreset } from '../catalog.ts'
import { cutOff } from './request.ts'
import { splitRoute, type AnswerPart, type LlmMessage, type LlmStreamEvent, type LlmToolCall, type ResolvedEndpoint } from '../types.ts'

type Own = Readonly<Record<string, unknown>>

/** A piece of an answer on its way back: words, a call, or a block of the provider's own. */
export interface Piece {
  readonly text?: string
  readonly call?: LlmToolCall
  readonly own?: Own
}

const routeOf = ({ provider, model }: Pick<ResolvedEndpoint, 'provider' | 'model'>): string => `${provider}/${model}`
/** Some providers have several names. Under each of them it is the same model, and it wants its own parts back. */
function plainRoute(route: string): string {
  const { provider, model } = splitRoute(route)
  return routeOf({ provider: findProviderPreset(provider)?.id ?? provider, model })
}

/** Notes the order of an answer while it comes in. */
export class AnswerOrder {
  private readonly order: AnswerPart[] = []
  private readonly calls: LlmToolCall[] = []

  words(words: string, own?: Own): void {
    const last = this.order.at(-1)
    if (own === undefined && last?.text !== undefined && last.own === undefined) this.order[this.order.length - 1] = { text: last.text + words.length }
    else if (words !== '' || own !== undefined) this.order.push({ text: words.length, ...(own === undefined ? {} : { own }) })
  }

  call(call: LlmToolCall, own?: Own): void {
    this.calls.push(call)
    this.order.push({ call: call.id, ...(own === undefined ? {} : { own }) })
  }

  block(own: Own): void {
    this.order.push({ own })
  }

  /** Calls become actionable only once the entire provider message has ended successfully. */
  * events(endpoint: ResolvedEndpoint): Generator<LlmStreamEvent, void> {
    const ids = new Set<string>()
    for (const { id, name, arguments: args } of this.calls) {
      if (typeof id !== 'string' || !id || typeof name !== 'string' || !name || ids.has(id)) throw cutOff(endpoint)
      if (args === null || typeof args !== 'object' || Array.isArray(args)) throw cutOff(endpoint)
      ids.add(id)
    }
    for (const call of this.calls) yield { type: 'tool-call', call }
    if (this.order.some(part => part.own !== undefined)) yield { type: 'provider-parts', parts: { route: routeOf(endpoint), order: this.order } }
  }
}

/** An earlier answer in its order. */
export function piecesOf({ content, toolCalls = [], providerParts }: LlmMessage): Piece[] {
  const pieces: Piece[] = []
  const calls = new Map(toolCalls.map(call => [call.id, call]))
  let read = 0
  for (const { text, call: id, own } of providerParts?.order ?? []) {
    const call = id === undefined ? undefined : calls.get(id)
    if (text !== undefined) pieces.push({ text: content.slice(read, read + text), ...(own === undefined ? {} : { own }) })
    else if (call !== undefined) pieces.push({ call, ...(own === undefined ? {} : { own }) })
    else if (id === undefined && own !== undefined) pieces.push({ own })
    read += text ?? 0
    if (id !== undefined) calls.delete(id)
  }
  // Everything, when nothing was sealed. Otherwise what was added to the answer later.
  if (read < content.length) pieces.push({ text: content.slice(read) })
  for (const call of calls.values()) pieces.push({ call })
  return pieces
}

/** Where the turn in progress begins: after the owner's last message. What was sealed before that has done its work. */
export const startOfTurn = (messages: readonly LlmMessage[]): number => messages.findLastIndex(({ role }) => role === 'user') + 1

/** Leave out what another model sealed, and what belongs to an earlier turn. */
export function withOwnParts(messages: readonly LlmMessage[], endpoint: ResolvedEndpoint): LlmMessage[] {
  const start = startOfTurn(messages)
  const here = plainRoute(routeOf(endpoint))
  return messages.map((message, index) => {
    if (message.providerParts === undefined || (index >= start && plainRoute(message.providerParts.route) === here)) return message
    const { providerParts: _sealed, ...rest } = message
    return rest
  })
}

/**
 * The third phase of a turn: read the model's answer while it comes in and pass it on to whoever reads along. When the
 * model is stuck, the answer ends there, which also ends the request and its cost.
 * @module @nyx-os/agent/turn/stream
 */

import { readArguments, type LlmStreamRequest, type LlmToolCall, type ProviderParts } from '@nyx-os/llm'
import { AnswerWatch, quotePiece, type Stuck } from './guards.ts'
import type { Answer, Turn, TurnContext } from './turn.ts'

/** What she reads instead of a result, so that she writes the call again and knows why. */
const ranAway = (piece: string): string => `Its arguments turned into ${quotePiece(piece)}, repeated without end, so it was stopped.`

export async function streamAnswer(ctx: TurnContext, turn: Turn, request: LlmStreamRequest): Promise<Answer> {
  const { run, req } = turn
  const watch = new AnswerWatch()
  const calls: LlmToolCall[] = []
  /** What has come of each call. Some providers send whole calls only at the end of the answer. */
  const begun = new Map<string, { readonly name: string, readonly input: string }>()
  let text = ''
  let thinking = ''
  let stopReason = ''
  let providerParts: ProviderParts | undefined
  let stuck: Stuck | undefined
  try {
    for await (const event of ctx.parts.llm.stream(request)) {
      if (event.type === 'text-delta') {
        text += event.delta
        ctx.publish(run, req, event)
        stuck = watch.words(event.delta)
      } else if (event.type === 'thinking-delta') {
        thinking += event.delta
        ctx.publish(run, req, event)
        stuck = watch.thought(event.delta)
      } else if (event.type === 'tool-input-delta') {
        begun.set(event.id, { name: event.name, input: (begun.get(event.id)?.input ?? '') + event.delta })
        stuck = watch.call(event.id, event.name, event.delta)
      } else if (event.type === 'tool-call') {
        calls.push(event.call)
      } else if (event.type === 'provider-parts') {
        providerParts = event.parts
      } else if (event.type === 'usage') {
        turn.meter.inputTokens += event.usage.inputTokens
        turn.meter.outputTokens += event.usage.outputTokens
        turn.meter.cacheReadTokens += event.usage.cacheReadTokens
        turn.meter.lastCacheTokens = event.usage.cacheReadTokens + (event.usage.cacheWriteTokens ?? 0)
      } else if (event.type === 'done') {
        turn.routeUsed = event.routeUsed
        stopReason = event.stopReason
      }
      if (stuck !== undefined) break
    }
  } catch (error) {
    keepWhatWasRead(ctx, turn, text, thinking)
    throw error
  }
  // A provider that was told to stop may end quietly, as if the answer were complete.
  if (turn.signal.aborted) {
    keepWhatWasRead(ctx, turn, text, thinking)
    turn.signal.throwIfAborted()
  }
  if (stuck?.at === 'call') {
    // The calls before it are as good as in any other answer.
    for (const [id, { name, input }] of begun) if (id !== stuck.id && !calls.some(call => call.id === id)) calls.push({ id, name, ...readArguments(input) })
    calls.push({ id: stuck.id, name: stuck.tool, arguments: {}, argumentsError: ranAway(stuck.piece) })
  }
  return { text, thinking, calls, stopReason, ...(providerParts === undefined ? {} : { providerParts }), ...(stuck === undefined ? {} : { wasStuck: stuck.at }) }
}

/** Keep what the owner has already read. After a shutdown the step starts again, so nothing is kept twice. */
function keepWhatWasRead(ctx: TurnContext, turn: Turn, text: string, thinking: string): void {
  if (text.trim() === '' || (ctx.parts.isStopping && turn.run.durable)) return
  ctx.parts.sentinel?.noteHerWords(turn.session.id, text)
  ctx.keep(turn.run, { role: 'assistant', content: text, contextRefs: turn.reading.sent, sourceKinds: turn.reading.sentKinds, ...(thinking === '' ? {} : { thinking }), routeUsed: turn.routeUsed })
}

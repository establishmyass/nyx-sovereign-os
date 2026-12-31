/**
 * The third phase of a turn: read the model's answer while it comes in and pass it on to whoever reads along. When the
 * model is stuck, the answer ends there, which also ends the request and its cost.
 * @module @nyx-os/agent/turn/stream
 */

import { readArguments, type LlmStreamRequest, type LlmStreamEvent, type LlmToolCall, type ProviderParts } from '@nyx-os/llm'
import { AnswerWatch, quotePiece, type Stuck } from './guards.ts'
import type { Answer, Turn, TurnContext } from './turn.ts'

/** What she reads instead of a result, so that she writes the call again and knows why. */
const ranAway = (piece: string): string => `Its arguments turned into ${quotePiece(piece)}, repeated without end, so it was stopped.`

export async function streamAnswer(ctx: TurnContext, turn: Turn, request: LlmStreamRequest, received?: () => void): Promise<Answer> {
  const { run, req } = turn
  let text = ''
  let thinking = ''
  try {
    // A draft rejected by the planner is never shown as the owner's answer.
    // Short chat streams immediately. Tool activity stays live during long work.
    const held=turn.mission?.coordinated === true && !run.beside.size
    const answer = await collectAnswer(ctx.parts.llm.stream(request), turn.signal, event => {
      received?.()
      if (event.type === 'text-delta' || event.type === 'thinking-delta') {
        if (event.type === 'text-delta') text += event.delta
        else thinking += event.delta
        if (!held || event.type !== 'text-delta') ctx.publish(run, req, event)
      } else if (event.type === 'usage') {
        turn.meter.inputTokens += event.usage.inputTokens
        turn.meter.outputTokens += event.usage.outputTokens
        turn.meter.cacheReadTokens += event.usage.cacheReadTokens
        turn.meter.lastCacheTokens = event.usage.cacheReadTokens + (event.usage.cacheWriteTokens ?? 0)
      } else if (event.type === 'done') turn.routeUsed = event.routeUsed
    })
    return held ? {...answer,held:true} : answer
  } catch (error) {
    keepWhatWasRead(ctx, turn, text, thinking)
    throw error
  }
}

export async function collectAnswer(stream: AsyncIterable<LlmStreamEvent>, signal: AbortSignal, observe: (event: LlmStreamEvent) => void): Promise<Answer> {
  const watch = new AnswerWatch()
  const calls: LlmToolCall[] = []
  /** What has come of each call. Some providers send whole calls only at the end of the answer. */
  const begun = new Map<string, { readonly name: string, readonly input: string }>()
  let text = ''
  let thinking = ''
  let stopReason = ''
  let ended = false
  let providerParts: ProviderParts | undefined
  let stuck: Stuck | undefined
  for await (const event of stream) {
    signal.throwIfAborted()
    observe(event)
    if (event.type === 'text-delta') {
      text += event.delta
      stuck = watch.words(event.delta)
    } else if (event.type === 'thinking-delta') {
      thinking += event.delta
      stuck = watch.thought(event.delta)
    } else if (event.type === 'tool-input-delta') {
      begun.set(event.id, { name: event.name, input: (begun.get(event.id)?.input ?? '') + event.delta })
      stuck = watch.call(event.id, event.name, event.delta)
    } else if (event.type === 'tool-call') {
      calls.push(event.call)
    } else if (event.type === 'provider-parts') {
      providerParts = event.parts
    } else if (event.type === 'done') {
      ended = true
      stopReason = event.stopReason
    }
    if (stuck !== undefined) break
  }
  signal.throwIfAborted()
  if (calls.length > 0 && !stuck) {
    // Validate the whole batch before any adapter dispatches a side effect.
    const ids = new Set(calls.map(call => call.id))
    if (!ended || ids.has('') || ids.size !== calls.length
      || /^(length|max_tokens|model_context_window_exceeded|content_filter|safety|refusal)$/i.test(stopReason))
      throw new Error('Incomplete or ambiguous tool batch. No actions dispatched.')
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

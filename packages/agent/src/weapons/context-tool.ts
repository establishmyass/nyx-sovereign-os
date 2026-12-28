/**
 * Her tool for keeping her own head clear: she puts a finished part of a conversation aside, with a note in its place.
 * @module @nyx-os/agent/weapons/context-tool
 */

import { defineTool, type NyxTool } from '@nyx-os/kernel'
import { choosePart, endsOf, showPart, sourceKindsOf } from '../context.ts'
import type { AgentParts } from '../parts.ts'
import { sourcesOf } from '../turn/remembered.ts'
import { readStanding } from '../turn/conversation.ts'

/** The number of a message, also when it is written as #12. */
export function readNumber(value: unknown): number | undefined {
  const number = Number(String(value ?? '').replace(/^\s*#/, '').trim() || NaN)
  return Number.isSafeInteger(number) && number > 0 ? number : undefined
}

export function createContextTool(parts: AgentParts): NyxTool {
  return defineTool({
    name: 'context_fold',
    description: 'Put a large finished part of this conversation aside when your context fills up. Your own note takes its place, and each message can still be opened by its number.',
    parameters: {
      from: { type: 'integer', required: true, description: 'Its first message, such as 12 for #12.' },
      to: { type: 'integer', required: true, description: 'Its last message. The one that you are answering stays.' },
      note: { type: 'string', required: true, description: 'What you need from it later: what was decided, done and is open, and names, numbers, addresses and paths as they stand, each line with the number that it comes from.' },
    },
    execute: ({ from, to, note }, { sessionId, helperId, callId }) => {
      const { llm, store } = parts
      const session = store.getSession(sessionId)
      const range = [readNumber(from), readNumber(to)] as const
      const text = String(note ?? '').trim()
      if (session === undefined || range[0] === undefined || range[1] === undefined) throw new Error('Give the numbers of the first and the last message, such as 12 and 80.')
      if (text === '') throw new Error('Without a note you wouldn\'t know any more what was there.')
      const rows = readStanding(parts, sessionId, undefined, undefined, helperId)
      const { part, freed } = choosePart(rows.slice(0, rows.findLastIndex(({ role }) => role === 'assistant')), [range[0], range[1]], text, llm.profile(parts.routeFor(session.role, session.routeOverride).route))
      const ends = endsOf(part)
      // The model wrote this note. Its call can carry a temporary lesson hidden from future history.
      const call = callId ? store.getMessage(Number(callId.split(':')[0])) : undefined
      const evidence = call?.sessionId === sessionId ? [...rows, call] : rows
      store.notes.put(sessionId, { from: ends[0], upTo: ends[1], parts: [ends], text, contextRefs: sourcesOf(evidence), sourceKinds: sourceKindsOf(evidence) })
      return { folded: showPart(ends), freed: `about ${freed} tokens`, note: 'From your next step on, your note stands there.' }
    },
  })
}

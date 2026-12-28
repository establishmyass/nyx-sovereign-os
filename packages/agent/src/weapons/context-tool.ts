/**
 * Her tool for keeping her own head clear: she puts a finished part of a conversation aside, with a note in its place.
 * @module @nyx-os/agent/weapons/context-tool
 */

import { defineTool, type NyxTool } from '@nyx-os/kernel'
import { choosePart, countTokens, endsOf, showPart, sourceKindsOf } from '../context.ts'
import type { AgentParts } from '../parts.ts'
import { sourcesOf } from '../turn/remembered.ts'
import { readStanding } from '../turn/conversation.ts'

const MAX_PRUNE_IDS = 20

/** The number of a message, also when it is written as #12. */
export function readNumber(value: unknown): number | undefined {
  const number = Number(String(value ?? '').replace(/^\s*#/, '').trim() || NaN)
  return Number.isSafeInteger(number) && number > 0 ? number : undefined
}

export function createContextTool(parts: AgentParts): NyxTool {
  return defineTool({
    name: 'context_fold',
    description: 'Put a finished range aside (fold) or shorten bulky older tool outputs by messageIds (op="prune"). Originals stay archived.',
    parameters: {
      op: { type: 'string', enum: ['fold', 'prune'], description: '"fold" (default) or "prune".' },
      from: { type: 'integer', description: 'First message for fold (e.g. 12).' },
      to: { type: 'integer', description: 'Last message for fold.' },
      messageIds: { type: 'array', items: { type: 'integer' }, description: 'Tool result numbers for prune.' },
      note: { type: 'string', required: true, description: 'Short note with decisions, open items, facts and message numbers.' },
    },
    execute: ({ op, from, to, messageIds, note }, { sessionId, helperId, callId }) => {
      const { llm, store } = parts
      const session = store.getSession(sessionId)
      const text = String(note ?? '').trim()
      if (session === undefined) throw new Error('This conversation no longer exists.')
      if (text === '') throw new Error('Without a note you wouldn\'t know any more what was there.')
      const rows = readStanding(parts, sessionId, undefined, undefined, helperId)
      const profile = llm.profile(parts.routeFor(session.role, session.routeOverride).route)
      // The model wrote this note. Its call can carry a temporary lesson hidden from future history.
      const call = callId ? store.getMessage(Number(callId.split(':')[0])) : undefined
      const evidence = call?.sessionId === sessionId ? [...rows, call] : rows
      const mode = op === 'prune' || (op === undefined && Array.isArray(messageIds) && from === undefined && to === undefined) ? 'prune' : 'fold'

      if (mode === 'prune') {
        const ids = [...new Set((Array.isArray(messageIds) ? messageIds : []).map(readNumber).filter((id): id is number => id !== undefined))].slice(0, MAX_PRUNE_IDS)
        if (ids.length === 0) throw new Error('Give at least one tool output message number in messageIds, such as [12, 18].')
        const idSet = new Set(ids)
        const latestAssistant = rows.findLastIndex(({ role }) => role === 'assistant')
        const earlier = latestAssistant === -1 ? [] : rows.slice(0, latestAssistant)
        const targets = earlier.filter(row => row.role === 'tool' && row.note === undefined && idSet.has(row.id))
        if (targets.length === 0) throw new Error('No earlier tool outputs matched those message numbers. Only completed tool results from earlier steps can be pruned.')
        let freed = 0
        for (const row of targets) {
          const { attachments: _dropped, ...plain } = row
          const shortened = { ...plain, content: `[Pruned tool output #${row.id}: ${text} — open #${row.id} with session_recall for full output.]` }
          freed += Math.max(0, countTokens(row, profile) - countTokens(shortened, profile))
        }
        if (freed <= 0) throw new Error('Those tool outputs are already shorter than your summary; leave them as they are.')
        const contextRefs = sourcesOf(evidence)
        const sourceKinds = sourceKindsOf(evidence)
        store.notes.prune(sessionId, targets.map(row => ({ id: row.id, summary: text, contextRefs, sourceKinds })))
        return {
          pruned: targets.map(row => `#${row.id}`),
          freed: `about ${freed} tokens`,
          note: 'From your next step on, your short summaries stand in place of those tool outputs. Full outputs remain archived and can be reopened by message number.',
        }
      }

      const range = [readNumber(from), readNumber(to)] as const
      if (range[0] === undefined || range[1] === undefined) throw new Error('Give the numbers of the first and the last message, such as 12 and 80.')
      const { part, freed } = choosePart(rows.slice(0, rows.findLastIndex(({ role }) => role === 'assistant')), [range[0], range[1]], text, profile)
      const ends = endsOf(part)
      store.notes.put(sessionId, { from: ends[0], upTo: ends[1], parts: [ends], text, contextRefs: sourcesOf(evidence), sourceKinds: sourceKindsOf(evidence) })
      return { folded: showPart(ends), freed: `about ${freed} tokens`, note: 'From your next step on, your note stands there.' }
    },
  })
}

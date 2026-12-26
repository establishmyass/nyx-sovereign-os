/**
 * The second phase of a turn: what the model reads for the next step. The conversation, or her notes on its older
 * part, the tools that fit, and whether this step has to be the last one.
 * @module @nyx-os/agent/turn/request
 */

import { toolToJsonSchema, type NyxTool, type NyxToolSchema } from '@nyx-os/kernel'
import type { LlmMessage, LlmStreamRequest } from '@nyx-os/llm'
import { NOTES_PROMPT, chooseCut, historyLimit, isTooLong, presentNotes, renderForNotes, roughNotes, squeezeTurn, trimOldTurns, type ConversationNotes } from '../context.ts'
import { assertWithinBudget } from '../helpers.ts'
import { ownerTime } from '../owner-time.ts'
import type { AgentParts, Route } from '../parts.ts'
import { ATTACHED_FILE } from '../received-files.ts'
import { repairToolTranscript, type StoredMessageRecord } from '../session-store.ts'
import { selectTools } from '../tool-router.ts'
import type { Turn } from './turn.ts'

const SAY_WHERE_IT_STANDS = 'No tool runs any more in this turn. Answer the owner in words now: what you did, what you found and what is left to do.'
const WITHOUT_WORDS = 'Your last answer held no words, so the owner has read nothing yet.'
const NO_STEPS_LEFT = `You have used all your steps for this turn. ${SAY_WHERE_IT_STANDS}`
const NO_TIME_LEFT = `You have worked on this for as long as one answer may take. ${SAY_WHERE_IT_STANDS}`
const goesNowhere = (tool: string): string => `You called ${tool} again and again, and nothing changed. ${SAY_WHERE_IT_STANDS} Say also what is in the way.`

export async function buildRequest(parts: AgentParts, turn: Turn): Promise<LlmStreamRequest> {
  turn.signal.throwIfAborted()
  if (turn.helper !== undefined) assertWithinBudget(parts.teammates.get(turn.helper.id))
  turn.steps += 1
  turn.lastStepNote = whyLast(turn)
  const { route, fallbackRoute } = turn.route
  const { notes, rows } = await readConversation(parts, turn)
  const tools = toolsFor(parts, turn)
  turn.shownTools = new Set(tools.map(({ name }) => name))
  const seeing = hasPicture(rows) ? findSeeingRoute(parts, turn.route) : route
  const effort = seeing === route ? turn.route.effort : parts.router?.effortOf('picture')
  return {
    // Only the first request of a turn with pictures needs a model that sees them. The others follow by themselves.
    route: seeing,
    ...(fallbackRoute === undefined ? {} : { fallbackRoute }),
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
    messages: withLastStepNote(turn, repairToolTranscript([
      ...(notes === undefined ? [] : [{ role: 'user' as const, content: presentNotes(notes.text) }]),
      ...toLlmMessages(rows, turn.timeZone),
    ])),
    systemPrompt: turn.systemPrompt,
    ...(tools.length > 0 ? { tools } : {}),
    purpose: turn.role === 'heartbeat-daemon' ? 'auxiliary' : 'interactive',
    sessionId: turn.session.id,
    signal: turn.signal,
  }
}

function whyLast({ repeated, run, steps, maxSteps }: Turn): string | undefined {
  if (repeated.stuckOn !== undefined) return goesNowhere(repeated.stuckOn)
  if (run.clock.workedMs >= run.workLimitMs) return NO_TIME_LEFT
  return steps >= maxSteps && maxSteps > 1 ? NO_STEPS_LEFT : undefined
}

/** It stands at the very end. Above a long conversation she misses it, and everything below it would be read again for the full price. */
function withLastStepNote({ lastStepNote, lostAnswers }: Turn, messages: readonly LlmMessage[]): LlmMessage[] {
  const last = messages.at(-1)
  if (lastStepNote === undefined || last === undefined) return [...messages]
  return [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n[${lostAnswers > 0 ? `${WITHOUT_WORDS} ` : ''}${lastStepNote}]` }]
}

/** Read again before each step, because she may have found or made a tool, or added a plugin. */
function toolsFor({ tools, received, foundTools, abilities, options }: AgentParts, turn: Turn): NyxToolSchema[] {
  const { session, allowedTools, toolsThere } = turn
  const all = tools?.list() ?? []
  // What her last step brought, such as a plugin, she wants to use now.
  if (toolsThere !== undefined) foundTools.add(session.id, all.map(({ name }) => name).filter(name => !toolsThere.has(name)).slice(0, 16))
  turn.toolsThere = new Set(all.map(({ name }) => name))
  // Most chats have no file, so there it would only cost attention.
  const hasFile = (received?.list(session.id).length ?? 0) > 0
  const usable = all.filter(({ name }) => (allowedTools === undefined || allowedTools.has(name)) && (name !== ATTACHED_FILE || hasFile))
  if (hasFile) foundTools.add(session.id, [ATTACHED_FILE])
  const shown = options.toolLoadingMode === 'all' ? usable : selectTools(usable, foundTools.in(session.id), allowedTools !== undefined, name => abilities.ofTool(name) !== undefined)
  return shown.slice(0, 128).map(tool => toolToJsonSchema(tool as NyxTool<never, unknown>))
}

const hasPicture = (rows: readonly StoredMessageRecord[]): boolean => rows.some(row => row.attachments?.some(item => item.kind === 'image') === true)

/** A model that sees pictures: the usual one if it does, otherwise the next best that the owner has a key for. */
function findSeeingRoute({ llm, router }: AgentParts, { route, fallbackRoute }: Route): string {
  if (llm.seesPictures(route)) return route
  const vision = router?.resolveRolePlan('vision-gui')
  return [fallbackRoute, vision?.primaryRoute, vision?.fallbackRoute].find((item): item is string => item !== undefined && llm.seesPictures(item)) ?? route
}

/**
 * The conversation as the model gets it. When it has become too long, she takes notes on the oldest part first.
 * They go through the same model as the conversation, so a private one never reaches another provider.
 */
async function readConversation({ llm, store }: AgentParts, { session, route: { route }, timeZone, signal }: Turn): Promise<{ notes: ConversationNotes | undefined, rows: StoredMessageRecord[] }> {
  const limit = historyLimit(llm.contextWindow(route))
  const notes = store.readNotes(session.id)
  const all = store.listMessagesAfter(session.id, notes?.upTo ?? 0)
  const rows = trimOldTurns(all)
  if (!isTooLong(rows, limit)) return { notes, rows }
  const cut = chooseCut(rows, limit)
  if (cut === undefined) return { notes, rows: squeezeTurn(rows, limit) }
  const old = all.slice(0, cut)
  const rest = squeezeTurn(rows.slice(cut), limit)
  const upTo = old.at(-1)?.id ?? 0
  try {
    const { text } = await llm.complete({
      route,
      systemPrompt: NOTES_PROMPT,
      messages: [{ role: 'user', content: renderForNotes(notes, old, at => ownerTime(at, timeZone ?? 'UTC')) }],
      maxTokens: 6000,
      purpose: 'auxiliary',
      sessionId: session.id,
      signal,
    })
    if (text.trim() === '') throw new Error('The notes are empty.')
    const next = { upTo, text: text.trim() }
    store.saveNotes(session.id, next)
    return { notes: next, rows: rest }
  } catch (error) {
    if (signal.aborted) throw error
    // Better rough notes than none. They aren't kept, so the next step tries again.
    return { notes: { upTo, text: roughNotes(notes, old) }, rows: rest }
  }
}

/** With a time zone, each of the owner's messages starts with the time it was sent. The start of a conversation stays the same that way, which the models read again for a tenth of the price. */
function toLlmMessages(rows: readonly StoredMessageRecord[], timeZone: string | undefined): LlmMessage[] {
  return rows.map(row => ({
    role: row.role,
    content: [
      timeZone !== undefined && row.role === 'user' ? `[${ownerTime(row.createdAt, timeZone)}]\n${row.content}` : row.content,
      row.context === undefined ? '' : `[What you know already, in case it helps. The owner didn't write this.]\n${row.context}`,
    ].filter(Boolean).join('\n\n') || row.content,
    ...(row.attachments !== undefined && row.attachments.length > 0 ? { attachments: row.attachments } : {}),
    ...(row.toolCalls.length > 0 ? { toolCalls: row.toolCalls } : {}),
    ...(row.toolCallId === undefined ? {} : { toolCallId: row.toolCallId }),
    ...(row.toolName === undefined ? {} : { toolName: row.toolName }),
    ...(row.thinking.length > 0 ? { thinking: row.thinking } : {}),
    ...(row.providerParts === undefined ? {} : { providerParts: row.providerParts }),
  }))
}

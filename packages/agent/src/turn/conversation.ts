/**
 * What she reads of the conversation in the next step: every message as it was written, and her notes in the place of
 * what was put aside. When it gets too long, room is made here, in one big step, so that the beginning of the request
 * stays the same until the next time.
 * @module @nyx-os/agent/turn/conversation
 */

import type { LlmStreamRequest, ModelProfile } from '@nyx-os/llm'
import { MAIN_BOT, type MemoryReference, type TrialClaim } from '@nyx-os/memory'
import { MemoryView, sourcesOf } from './remembered.ts'
import type { ContextNote, PrunedMessage } from '../context-notes.ts'
import { KEPT_SHARE, cap, chooseCaps, chooseOldNotes, chooseParts, chooseShort, endsOf, notesPrompt, renderForNotes, renderOldNotes, roomFor, roughNotes, shorten, showPart, sourceKindsOf, splitPart, sumTokens, trimOldTurns, weave, type ContextRow } from '../context.ts'
import { ownerTime } from '../owner-time.ts'
import type { AgentParts } from '../parts.ts'
import type { StoredMessageRecord } from '../session-store.ts'
import { formatTurnMeter, type Turn } from './turn.ts'

/** Notes may take this share of the room. Then the oldest are folded together. */
const NOTES_SHARE = 0.25
/** A message that is too long alone is cut until everything takes this share. */
const CAPPED_SHARE = 0.7
/** She hears how full it is from here on, and again after so many more percent. */
const TELL_FROM = 70
const TELL_AGAIN = 10
/** What she is told to put aside brings it down to this share, and is at least so much. Small steps would cost more than they bring. */
const TOLD_GOAL = 0.25
const LEAST_TOLD = 0.2
/** Notes on more than this at once would leave out too much. */
const MOST_FOR_NOTES = 30_000
const MOST_WORDS = 900

/** What stays the same from step to step in one turn. */
export class Reading {
  /** The sources in the system prompt and in the last request, respectively. */
  trial: TrialClaim | undefined
  trialAnswer: number | undefined
  trialFailed = false
  fixed: MemoryReference[] = []
  sent: MemoryReference[] = []
  sentKinds: NonNullable<LlmStreamRequest['sourceKinds']> = []
  /** Notes that were made without the model, because it couldn't be reached. The next message tries again. */
  readonly rough: ContextNote[] = []
  /** Messages that are too long even alone, with how many characters of them she reads. */
  readonly capped = new Map<number, number>()
}

interface Reader {
  readonly parts: AgentParts
  readonly turn: Turn
  readonly profile: ModelProfile
  readonly room: number
}

function applyPruned(row: StoredMessageRecord, entry: PrunedMessage | undefined, view: MemoryView, opener: string | undefined): StoredMessageRecord {
  if (entry === undefined || row.role !== 'tool') return row
  if (entry.contextRefs === undefined || entry.sourceKinds === undefined || !view.valid(entry.contextRefs)) return row
  const sourceKinds = sourceKindsOf([row], [{ from: row.id, upTo: row.id, parts: [[row.id, row.id]], text: entry.summary, sourceKinds: entry.sourceKinds }])
  const { attachments: _dropped, ...plain } = row
  return {
    ...plain,
    content: `[Pruned tool output #${row.id}: ${entry.summary}${opener === undefined ? '' : ` — open #${row.id} with ${opener} for full output.`}]`,
    contextRefs: sourcesOf([row, { contextRefs: entry.contextRefs }]),
    sourceKinds,
  }
}

/** The conversation with its notes, and with what is too old to stand there in full in short. */
export function readStanding({ store, memory }: AgentParts, sessionId: string, opener: string | undefined, { rough, capped, trial } = new Reading(), bot: string = MAIN_BOT): ContextRow[] {
  const canOpen = opener !== undefined
  const view = new MemoryView(memory, bot, trial)
  const saved = store.notes.list(sessionId)
  const notes = saved.filter(note => view.note(note))
  const pruned = store.notes.pruned(sessionId)
  // A stale note no longer stands for anything. Read the original messages it covered.
  const visible = saved.length === notes.length ? store.listStanding(sessionId)
    : store.listMessagesAfter(sessionId, 0).filter(({ id }) => !notes.some(note => note.from <= id && id <= note.upTo))
  const last = visible.findLast(row => row.role === 'user')?.id
  // A note of her own takes the place of a rough one.
  const others = rough.filter(note => view.note(note)).filter(({ from, upTo }) => !notes.some(note => note.from <= upTo && from <= note.upTo))
  const rows = visible.filter(({ id }) => !others.some(({ from, upTo }) => from <= id && id <= upTo))
    .filter(row => view.mayRead(row))
    .map(row => applyPruned(view.question(row, row.id === last), pruned.get(row.id), view, opener))
  const woven = weave(rows, [...notes, ...others], opener).map(row => cap(row, capped.get(row.id), canOpen))
  // Each text is cut once, from the whole, so that it stays the same from one turn to the next.
  return trimOldTurns(shorten(woven, store.notes.shortUpTo(sessionId), canOpen), canOpen)
}

export const standingFor = (parts: AgentParts, { session, opener, reading, reader }: Turn): ContextRow[] =>
  readStanding(parts, session.id, opener, reading, reader)

const look = ({ parts, turn }: Reader): ContextRow[] => standingFor(parts, turn)

/** @param around how many tokens the request holds beside the conversation */
export async function readConversation(parts: AgentParts, turn: Turn, around: number, initial = standingFor(parts, turn), dispatch = turn.route): Promise<ContextRow[]> {
  const { llm } = parts
  const { route, fallbackRoute } = dispatch
  const profile = llm.profile(route)
  // The model that steps in gets the same request.
  const room = Math.min(roomFor(profile, around), fallbackRoute === undefined ? Infinity : roomFor({ window: llm.profile(fallbackRoute).window, history: Infinity }, around))
  const reader = { parts, turn, profile, room }
  let rows = initial
  if (sumTokens(rows, profile) > room) rows = await makeRoom(reader)
  if (turn.meter !== undefined) {
    turn.meter.lastContextTokens = sumTokens(rows, profile)
    turn.meter.lastContextRoom = room
  }
  tellHowFull(reader, rows)
  return rows
}

/** Everything that is done here changes the beginning of the request, so it is done at once and thoroughly. */
async function makeRoom(reader: Reader): Promise<ContextRow[]> {
  const { parts: { store }, turn: { session, reading }, profile, room } = reader
  const goal = room * KEPT_SHARE
  // Long results and arguments first. That takes no word of either side, and no model.
  store.notes.setShortUpTo(session.id, chooseShort(look(reader), goal, profile))
  let rows = look(reader)
  if (sumTokens(rows, profile) > goal) {
    const most = Math.min(MOST_FOR_NOTES, profile.window / 2)
    await Promise.all(chooseParts(rows, goal, profile).flatMap(part => splitPart(part, most, profile)).map(async part => takeNotes(reader, rows, part)))
    rows = look(reader)
  }
  const old = chooseOldNotes(rows, room * NOTES_SHARE, profile)
  if (old.length > 1) {
    await foldNotes(reader, old)
    rows = look(reader)
  }
  if (sumTokens(rows, profile) > room) {
    for (const [id, chars] of chooseCaps(rows, room * CAPPED_SHARE, profile)) reading.capped.set(id, chars)
    rows = look(reader)
  }
  return rows
}

async function takeNotes(reader: Reader, rows: readonly ContextRow[], part: readonly ContextRow[]): Promise<void> {
  const { parts: { store }, turn: { session, reading, timeZone, opener } } = reader
  const [from, upTo] = endsOf(part)
  const before = rows.findLast(({ id, note }) => note !== undefined && id < from)?.note
  const sourceKinds = sourceKindsOf(part, before ? [before] : [])
  const about = { from, upTo, parts: [[from, upTo] as const], contextRefs: sourcesOf(before === undefined ? part : [...part, before]) }
  const text = await ask(reader, notesPrompt(wordsFor(reader), { canOpen: opener !== undefined }), renderForNotes(part, before, at => ownerTime(at, timeZone ?? 'UTC')), sourceKinds)
  if (text !== undefined) store.notes.put(session.id, { ...about, text, sourceKinds })
  else {
    // A blocked request must not fall back to a transcript containing the assistant's copy of the source.
    const safe = sourceKinds.length ? part.filter(row => row.role === 'user' && !row.note) : part
    reading.rough.push({ ...about, text: roughNotes(safe), sourceKinds: [] })
  }
}

/** One note in the place of several. When that fails, they stay as they are. */
async function foldNotes(reader: Reader, old: readonly ContextNote[]): Promise<void> {
  const { parts: { store }, turn: { session, reading, opener } } = reader
  const sourceKinds = sourceKindsOf([], old)
  const text = await ask(reader, notesPrompt(wordsFor(reader), { isFromNotes: true, canOpen: opener !== undefined }), renderOldNotes(old), sourceKinds)
  const [first] = old
  const last = old.at(-1)
  if (text === undefined || first === undefined || last === undefined) return
  store.notes.put(session.id, { from: first.from, upTo: last.upTo, contextRefs: sourcesOf(old), sourceKinds, parts: old.flatMap(({ parts }) => parts), text })
  for (const note of old) if (reading.rough.includes(note)) reading.rough.splice(reading.rough.indexOf(note), 1)
}

const wordsFor = ({ room }: Reader): number => Math.max(120, Math.min(MOST_WORDS, Math.round(room / 20)))

/** The notes go through the same model as the conversation, so a private one never reaches another provider. */
async function ask({ parts: { llm }, turn: { session, signal, route: { route } } }: Reader, systemPrompt: string, content: string, sourceKinds: LlmStreamRequest['sourceKinds'] = []): Promise<string | undefined> {
  const request: LlmStreamRequest = { route, systemPrompt, sourceKinds, messages: [{ role: 'user', content }], maxTokens: 6000, purpose: 'auxiliary', sessionId: session.id, signal }
  try {
    return (await llm.complete(request)).text.trim() || undefined
  } catch (error) {
    if (signal.aborted) throw error
    return undefined
  }
}

/** One line at the very end of what she reads, and only when it helps: there is little room left, and a large part that could go. */
function tellHowFull({ parts, turn, profile, room }: Reader, rows: readonly ContextRow[]): void {
  const { store: { notes } } = parts
  const full = Math.round(sumTokens(rows, profile) / room * 100)
  const last = rows.at(-1)
  if (!turn.canFold || turn.lastStepNote !== undefined || last === undefined || full < TELL_FROM || full < notes.told(turn.session.id).percent + TELL_AGAIN) return
  const [part] = chooseParts(rows, room * TOLD_GOAL, profile).filter(item => sumTokens(item, profile) >= room * LEAST_TOLD)
  if (part === undefined) return
  const meterLine = turn.meter === undefined ? '' : `${formatTurnMeter(parts, turn)}\n`
  notes.tell(turn.session.id, last.id, full, `${meterLine}[Your context is ${full}% full, and ${Math.round(sumTokens(part, profile) / room * 100)}% is ${showPart(endsOf(part))}. If you are done with that, put it aside with context_fold and a note of your own.]`)
}

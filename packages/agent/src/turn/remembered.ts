/**
 * A recalled fact belongs to a particular version and audience. Keep the link, and resolve it again
 * for each reading, including after a restart. Only the owner sees the original answer unconditionally.
 * @module @nyx-os/agent/turn/remembered
 */

import { privateTo, showRule, type TrialClaim, type MemoryReference, type NyxMemoryService } from '@nyx-os/memory'
import type { ContextNote } from '../context-notes.ts'
import type { ContextRow } from '../context.ts'
import { cutWords } from '../library.ts'
import type { AgentParts } from '../parts.ts'
import type { StoredMessageRecord } from '../session-store.ts'

type Source = ReturnType<NyxMemoryService['resolveReference']>
type Linked = Pick<ContextRow, 'contextRefs' | 'note'>

/** A folded note may rely on earlier notes as well as the messages in its own range. */
export function sourcesOf(rows: readonly Linked[]): MemoryReference[] {
  const links = rows.flatMap(row => row.note?.contextRefs ?? row.contextRefs ?? [])
  return [...new Map(links.map(ref => [JSON.stringify(ref), ref])).values()]
}

/** Search tools return addresses or message numbers. Carry the same links forward when a result is read again. */
export function recallSources({ memory, store }: AgentParts, name: string, output: string): MemoryReference[] {
  if (memory === undefined || !/^(?:memory_|session_recall$)/.test(name)) return []
  const records = [...new Set(output.match(/\b(?:mem|lrn|rel|cmt)_[\w-]{1,64}\b/g))].flatMap(id => {
    if (id.startsWith('rel_') || id.startsWith('cmt_')) {
      const ref = memory.otherReference(id)
      return ref ? [ref] : []
    }
    const item = id.startsWith('lrn_') ? memory.learned.get(id) : memory.read(id)
    return item === undefined ? [] : [memory.reference(item)]
  })
  const hits = [...output.matchAll(/"messageId":\s*(\d+)/g)].flatMap(match => {
    const row = store.getMessage(Number(match[1]))
    return row === undefined || row.role === 'user' ? [] : [row]
  })
  return sourcesOf([...hits, { contextRefs: records }])
}

/** A cache for one synchronous reading only. A later step must check again. */
export class MemoryView {
  private readonly known = new Map<string, Source>()
  private readonly memory: NyxMemoryService | undefined
  private readonly bot: string | undefined

  private readonly trial: TrialClaim | undefined

  constructor(memory: NyxMemoryService | undefined, bot?: string, trial?: TrialClaim) {
    this.trial = trial
    this.memory = memory
    this.bot = bot
  }

  private read(ref: MemoryReference): Source {
    const key = JSON.stringify(ref)
    if (!this.known.has(key)) this.known.set(key, this.memory?.resolveReference(ref, this.bot))
    return this.known.get(key)
  }

  valid(links: readonly MemoryReference[]): boolean {
    // A trial's own steps may see each other. No other turn, search or folded summary can reuse them.
    const allowed = this.trial?.reference
    return links.every(ref => this.read(ref) !== undefined || (!!allowed && ref.kind === 'rule' && ref.id === allowed.id &&
      ref.version === allowed.version && ref.scope === allowed.scope && privateTo(this.bot) === ref.scope && !!this.trial?.advice()))
  }

  note(note: ContextNote): boolean {
    return note.contextRefs !== undefined && note.sourceKinds !== undefined && this.valid(note.contextRefs)
  }

  /** Never rewrite the owner's words. A scoped rule or a one-time offer goes with this question only. */
  question(row: StoredMessageRecord, current = true): StoredMessageRecord {
    if (row.role !== 'user') return row
    // Legacy edit notices copied arguments from the deleted turn without their memory references.
    if (row.context?.includes('and that stays done: ')) {
      const context = row.context.replace(/^(- Before the owner changed this message, you already used [^\n]+?, and that stays done): [^\n]*/gm, '$1.')
      row = { ...row, context }
    }
    if (!row.contextRefs?.length) return row
    const lines: string[] = []
    const contextRefs = row.contextRefs.filter(ref => {
      const item = this.read(ref)
      if (item === undefined) return false
      if ('content' in item) lines.push(`- ${cutWords(item.content.replace(/\s+/g, ' '), 500)}`)
      else if (!current) return false
      else if (item.kind === 'rule') lines.push(`- How they want it [${item.id}]: ${showRule(item)}`)
      else lines.push(`- After your answer to this message, ask them one thing: ${item.rule} They brought it up on several days (${item.quote}). Only ask it, and do nothing for it now.`)
      return true
    })
    const context = [...lines, row.context].filter(Boolean).join('\n')
    return { ...row, contextRefs, ...(context === '' ? {} : { context }) }
  }

  /** A reply, sealed thought, or tool call may have repeated a withdrawn fact. Keep it only in the owner's transcript. */
  mayRead(row: StoredMessageRecord): boolean {
    if (row.role === 'user') return true
    if (row.contextRefs === undefined) return !row.toolName?.startsWith('memory_') && !row.toolCalls.some(call => call.name === 'context_fold')
    return this.valid(row.contextRefs)
  }
}

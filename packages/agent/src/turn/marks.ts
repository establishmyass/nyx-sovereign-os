/**
 * Tells the shield again what a conversation holds, after a restart: which words are the owner's, and which came from
 * outside. It keeps its marks on disk, but the addresses that were seen stand only in the conversation.
 * @module @nyx-os/agent/turn/marks
 */

import { MemoryView } from './remembered.ts'
import type { AgentParts } from '../parts.ts'
import { DOCUMENT_START, filePart, ownPart } from './files.ts'

/** How the message of a plan begins. In old conversations the id of the plan follows, so the bracket isn't closed here. */
export const PLAN_START = '[Scheduled Task'
/** Where the skills begin in what stands beside a message. */
export const SKILLS_START = '## Skills that may fit this message'

export function recallMarks({ sentinel, store, tools, memory }: AgentParts, sessionId: string, isOwners: boolean): void {
  if (sentinel === undefined) return
  let asked: ReadonlyMap<string, Record<string, unknown>> = new Map()
  sentinel.recallSession(sessionId, store.listMessages(sessionId, 300).flatMap(({ role, toolCalls, toolCallId = '', toolName = '', content }) => {
    if (role === 'assistant') asked = new Map(toolCalls.map(call => [call.id, call.arguments]))
    // The shield knows a step by its own name, and here stands the one that she called.
    return role === 'tool' ? [{ toolName: tools?.stepOf(toolName, asked.get(toolCallId) ?? {}).name ?? toolName, output: content }] : []
  }))
  // What the owner said long ago still counts.
  const view = new MemoryView(memory)
  for (const row of store.listMessagesAfter(sessionId, 0)) {
    const { role, content, context } = view.question(row)
    if (role !== 'user') continue
    if (content.includes(DOCUMENT_START)) sentinel.noteOutside(sessionId, 'attached_document', filePart(content))
    // The addresses in a skill were never given in this chat.
    const known = context?.split(SKILLS_START)[0] ?? ''
    if (known.trim() !== '') sentinel.startMarked(sessionId, sessionId, known)
    // The words of a plan may have come from outside, and the mail that woke her did.
    if (!content.startsWith(PLAN_START)) {
      if (isOwners) sentinel.noteOwnerWords(sessionId, ownPart(content))
    } else if (content.includes('\n<<<\n')) {
      sentinel.noteOutside(sessionId, 'mail_search', content)
    } else {
      sentinel.startMarked(sessionId, sessionId, content)
    }
  }
}

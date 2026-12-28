/**
 * What became of the drafts of a chat. The owner decides them with a button, and the conversation itself says nothing of it.
 * @module @nyx-os/agent/turn/drafts
 */

import type { DraftNews } from '../mail-match.ts'
import type { AgentParts } from '../parts.ts'

const DRAFT_ID = /\bdrf_[0-9a-f]{8}\b/g

/** What the owner did since their last message with drafts that she knows from this chat. A title can come from a stranger's mail, so only the id stands here. */
export function newsOfDrafts({ store, mail }: AgentParts, sessionId: string, bot: string): string[] {
  const messages = store.listMessages(sessionId, 200)
  const since = messages.findLast(({ role }) => role === 'user')?.createdAt
  const known = new Set(messages.filter(({ role }) => role === 'tool').flatMap(({ content }) => content.match(DRAFT_ID) ?? []))
  if (since === undefined || known.size === 0) return []
  return (mail?.listDrafts?.(undefined, bot) ?? [])
    .filter(draft => draft.bot === bot)
    .filter(({ id, decidedAt = 0, decidedBy }) => known.has(id) && decidedAt >= since && decidedBy !== 'nyx')
    .map(draft => `- About the draft ${draft.id} (${draft.kind}): ${whatHappened(draft)}`)
}

function whatHappened({ status, payloadJson, editedPayloadJson }: DraftNews): string {
  if (status === 'rejected') return 'the owner turned it down.'
  if (status === 'executed') return `the owner said yes, and it is done.${editedPayloadJson !== '' && editedPayloadJson !== payloadJson ? ' They changed it first, and draft_list shows how.' : ''} What is still wrong in it needs a new one.`
  if (status === 'pending') return 'the owner said yes, but it didn\'t work, so it waits again. draft_list shows why.'
  return 'the owner said yes, and nobody knows whether it worked. draft_list shows more.'
}

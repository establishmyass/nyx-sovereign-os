/**
 * Resolve the bot working on a goal or plan from the runtime only. In a delegated chat
 * helperOfChat gives the recipient, not the original sender. An @mention in an owner
 * chat has no bot in the chat ID, so it needs the identity carried by the turn.
 * @module @nyx-os/kernel/work-owner
 */
import { helperOfChat } from './chats.ts'
import type { NyxToolCallContext } from './tools.ts'

export function workBot({ sessionId, helperId, actor = '' }: Pick<NyxToolCallContext, 'sessionId' | 'helperId'> & { readonly actor?: string }): string | undefined {
  const chat = helperOfChat(sessionId)
  const bot = helperId ?? chat
  if ((bot !== undefined && !bot.trim()) ||
      (chat !== undefined && bot !== chat) ||
      (chat === undefined && /^(?:app-with-|tm:)/.test(sessionId)) ||
      (actor.startsWith('teammate:') && (!bot || actor !== `teammate:${bot}`))) {
    throw new Error('This conversation does not match the bot working here.')
  }
  return bot
}

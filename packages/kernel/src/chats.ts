/**
 * What the id of a chat says about who writes there.
 * @module @nyx-os/kernel/chats
 */

/** Chats where the messages come from helpers, goals and calls from outside, and not from the owner. */
export const MACHINE_CHATS = /^(?:tm|grp|mission|goal|event):|:sub:/

/**
 * The helper that works in a chat: in the app, in work that was handed to it, and in what it gives to others for that.
 * The id of each such chat says so.
 */
export const helperOfChat = (sessionId: string): string | undefined =>
  /(?:^tm|:sub):([^:]+):[0-9a-f]{8}(?::sub:[0-9a-f]{8})*$/.exec(sessionId)?.[1] ?? /^app-with-(.+)--[^-]+$/.exec(sessionId)?.[1]

/** The work that a conversation is a part of: all turns of a goal, or the chat that a helper works for. */
export function workOf(sessionId: string): string {
  const own = sessionId.replace(/:sub:.*$/s, '')
  return /^goal:[^:]+/.exec(own)?.[0] ?? own
}

/** The owner, in the app or through one of their own accounts on a chat app. A plan runs in the owner's chat too, and isn't one of these. */
export const isOwnerActor = (actor: string): boolean => actor === 'owner' || actor.startsWith('web-') || /^(?:telegram|whatsapp|slack|discord|feishu|qq|sms):/.test(actor)

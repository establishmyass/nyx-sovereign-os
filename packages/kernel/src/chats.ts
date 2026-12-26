/**
 * What the id of a chat says about who writes there.
 * @module @nyx-os/kernel/chats
 */

/** Chats where the messages come from helpers, goals and calls from outside, and not from the owner. */
export const MACHINE_CHATS = /^(?:tm|grp|mission|goal|event):|:sub:/

/** The helper whose chat it is in the app. A chat with one of them says so in its id. */
export const helperOfChat = (sessionId: string): string | undefined => /^app-with-(.+)--[^-]+$/.exec(sessionId)?.[1]

/** The owner, in the app or through one of their own accounts on a chat app. A plan runs in the owner's chat too, and isn't one of these. */
export const isOwnerActor = (actor: string): boolean => actor === 'owner' || actor.startsWith('web-') || /^(?:telegram|whatsapp|slack|discord|feishu):/.test(actor)

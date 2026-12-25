/**
 * What the id of a chat says about who writes there.
 * @module @nyx-os/kernel/chats
 */

/** Chats where the messages come from helpers, goals and calls from outside, and not from the owner. */
export const MACHINE_CHATS = /^(?:tm|grp|mission|goal|event):|:sub:/

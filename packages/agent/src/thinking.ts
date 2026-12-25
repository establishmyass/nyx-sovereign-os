/**
 * How well a helper thinks. That is the only thing about it that comes from a list. What it is and what it does stands in
 * its job, in words.
 * @module @nyx-os/agent/thinking
 */

import type { ModelRoleId } from '@nyx-os/router'

export const THINKS = ['usual', 'strong', 'at home'] as const
export type Thinks = (typeof THINKS)[number]

/** The owner chooses the AI model for each of these under Settings, AI model. */
const WORK_OF: Readonly<Record<Thinks, ModelRoleId>> = { 'usual': 'companion', 'strong': 'architect', 'at home': 'private-local' }

export const readThinks = (value: unknown): Thinks | undefined => THINKS.find(item => item === value)
export const workFor = (thinks: Thinks): ModelRoleId => WORK_OF[thinks]
/** For the helpers from before, which had one of eight roles. They keep the model that they had. */
export const thinksOf = (work: ModelRoleId): Thinks => work === 'architect' || work === 'researcher' ? 'strong' : work === 'private-local' ? 'at home' : 'usual'

/**
 * The slot for AI models that run on the owner's own machines, such as a computer with a graphics card at home.
 * @module @nyx-os/slots/models
 */

import type { SlotMaker } from '@nyx-os/kernel'

export const MODELS_SLOT = 'model-hosts'

export interface ModelHost {
  /** The name of the machine, as the owner knows it. */
  readonly name: string
  /** Where it answers in the form of OpenAI, with `/v1`. */
  readonly baseUrl: string
  readonly models: readonly string[]
}

export interface ModelHosts extends SlotMaker {
  /** The machines that can answer right now, the best one first. */
  hosts(): readonly ModelHost[]
}

/**
 * What is wrong with something that came in, and which keys something uses.
 * @module @nyx-os/forge/checks
 */

import { NyxError } from '@nyx-os/kernel'

/** A key stands in the settings of a plugin only by its name. */
const SECRET_REF_TOKEN = /\{\{secret:([A-Za-z_][A-Za-z0-9_]*)\}\}/g

export class ForgeValidationError extends NyxError {
  constructor(message: string) {
    super(message, 'FORGE_VALIDATION_ERROR')
  }
}

/** The names of the keys that a plugin uses. */
export function secretsOf(spec: unknown): string[] {
  return [...new Set([...JSON.stringify(spec ?? null).matchAll(SECRET_REF_TOKEN)].map(match => match[1] ?? ''))]
}
